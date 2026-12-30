import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "../src/server/recorder";
import { folderKey, sameFolder } from "../src/shared/folders";
import { removeTestDirectory } from "./helpers";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

/** A recorded request made in `cwd` at `hour`, which costs `costUSD`. */
function request(id: string, cwd: string, hour: number, costUSD: number) {
  return {
    type: "assistant", uuid: `uuid-${id}`, sessionId: `session-${id}`, requestId: `request-${id}`, cwd, costUSD,
    timestamp: `2026-09-20T${String(hour).padStart(2, "0")}:00:00Z`,
    message: { id: `msg-${id}`, role: "assistant", model: "claude-sonnet-4-5-20250929", content: `Response ${id}`, usage: { input_tokens: 1000, output_tokens: 200 } },
  };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "blackbox-folders-"));
  const data = join(root, "claude"), project = join(data, "projects", "synthetic");
  await mkdir(project, { recursive: true });
  let recorder: Recorder | undefined;
  cleanup.push(async () => { await recorder?.close(); await removeTestDirectory(root); });
  return {
    write: async (name: string, records: unknown[]) => {
      const file = join(project, `${name}.jsonl`);
      await writeFile(file, records.map(value => JSON.stringify(value)).join("\n") + "\n");
      return file;
    },
    open: async () => recorder = await Recorder.open(data, join(root, "state")),
  };
}

// One Windows folder as three clients spell it, and two POSIX folders that differ by case alone.
const upper = "C:\\work\\orbit", lower = "c:\\work\\orbit", slashed = "C:/Work/Orbit/";
async function library() {
  const setup = await fixture();
  const files = {
    upper: await setup.write("upper", [request("upper", upper, 12, 1)]),
    lower: await setup.write("lower", [request("lower", lower, 13, 2)]),
    agent: await setup.write("agent-slashed", [request("slashed", slashed, 11, 4)]),
    capital: await setup.write("capital", [request("capital", "/work/Orbit", 12, 8)]),
    small: await setup.write("small", [request("small", "/work/orbit", 12, 16)]),
  };
  return { ...setup, files, recorder: await setup.open() };
}

describe("the folder key", () => {
  test("folds the case, the separators, and the trailing separators of a Windows-shaped path", () => {
    for (const spelling of [upper, lower, slashed, "c:\\WORK\\ORBIT\\\\", "C:\\work/orbit"]) expect(folderKey(spelling)).toBe("c:\\work\\orbit");
    expect(folderKey("\\\\Server\\Share\\Repo\\")).toBe("\\\\server\\share\\repo");
    expect(folderKey("\\\\Server/Share")).toBe("\\\\server\\share");
    expect([folderKey("D:\\"), folderKey("D:/"), folderKey("d:")]).toEqual(["d:", "d:", "d:"]);
    // SQLite's lower() leaves these letters alone, which is why the key is never computed in SQL.
    expect(folderKey("C:\\Проект\\ÄÖ")).toBe("c:\\проект\\äö");
  });

  test("keeps the case of any other path and drops only its trailing separators", () => {
    expect(folderKey("/Work/Orbit")).toBe("/Work/Orbit");
    expect(folderKey("/work/orbit///")).toBe("/work/orbit");
    expect(sameFolder("/work/Orbit", "/work/orbit")).toBe(false);
    expect(sameFolder("/work/orbit/", "/work/orbit")).toBe(true);
    // A backslash is an ordinary character of a POSIX file name.
    expect(folderKey("/work/a\\B\\")).toBe("/work/a\\B\\");
    expect(folderKey("relative/Folder/")).toBe("relative/Folder");
    expect(folderKey("unknown")).toBe("unknown");
  });

  test("never turns a root into the empty key, which stands for no folder at all", () => {
    expect(folderKey("")).toBe("");
    expect([folderKey("/"), folderKey("//")]).toEqual(["/", "/"]);
    expect(folderKey("\\\\")).toBe("\\");
  });

  test("returns a key unchanged", () => {
    for (const path of [upper, slashed, "\\\\Server\\Share\\", "D:\\", "/Work/Orbit/", "/", "//", "\\\\", "", "İstanbul", "C:\\İstanbul\\", "unknown"]) {
      expect(folderKey(folderKey(path))).toBe(folderKey(path));
    }
    expect(sameFolder(upper, slashed)).toBe(true);
    expect(sameFolder(upper, "C:\\work\\orbit-2")).toBe(false);
  });
});

describe("folders in the index", () => {
  test("spellings of one Windows folder form one workspace with one count and one cost, and POSIX case stays apart", async () => {
    const { recorder } = await library();
    const catalog = await recorder.queries.catalog();
    // The folder is shown with the spelling of its most recently updated recording, everywhere it is listed.
    expect(catalog.workspaces.map(workspace => [workspace.id, workspace.name, workspace.paths, workspace.count, workspace.mainCount, workspace.usage.costUSD]).sort()).toEqual([
      ["/work/Orbit", "Orbit", ["/work/Orbit"], 1, 1, 8], ["/work/orbit", "orbit", ["/work/orbit"], 1, 1, 16], ["c:\\work\\orbit", "orbit", [lower], 3, 2, 7],
    ]);
    expect(catalog.folders.sort((left, right) => left.path.localeCompare(right.path))).toEqual([
      { path: "/work/orbit", count: 1, mainCount: 1, worktrees: 0 }, { path: "/work/Orbit", count: 1, mainCount: 1, worktrees: 0 }, { path: lower, count: 3, mainCount: 2, worktrees: 0 },
    ].sort((left, right) => left.path.localeCompare(right.path)));
    expect(catalog.sessions).toBe(5);
    // Each recording keeps the working directory Claude Code wrote, on its row and on its records.
    const sessions = recorder.queries.list(new URLSearchParams({ agents: "1", sort: "oldest" })).items;
    expect(sessions.filter(session => sameFolder(session.cwd, upper)).map(session => [session.cwd, session.workspace])).toEqual([[slashed, "orbit"], [upper, "orbit"], [lower, "orbit"]]);
    expect(recorder.db.query<{ cwd: string }, []>("SELECT DISTINCT cwd FROM events ORDER BY cwd").all().map(row => row.cwd)).toEqual(["/work/Orbit", "/work/orbit", slashed, upper, lower]);
    expect(recorder.db.query<{ folder: string }, []>("SELECT DISTINCT folder FROM sessions ORDER BY folder").all().map(row => row.folder)).toEqual(["/work/Orbit", "/work/orbit", "c:\\work\\orbit"]);
  });

  test("a workspace or cwd parameter written with any spelling selects the same recordings", async () => {
    const { recorder } = await library();
    const workspace = (await recorder.queries.catalog()).workspaces.find(entry => entry.id === "c:\\work\\orbit")!;
    const titles = (params: Record<string, string>) => recorder.queries.list(new URLSearchParams({ agents: "1", sort: "oldest", ...params })).items.map(session => session.cwd);
    for (const spelling of [workspace.id, upper, lower, slashed, "c:/WORK/orbit"]) {
      expect(titles({ workspace: spelling })).toEqual([slashed, upper, lower]);
      expect(titles({ cwd: spelling })).toEqual([slashed, upper, lower]);
      const page = recorder.queries.list(new URLSearchParams({ workspace: spelling }));
      // The sidebar's count and cost are the opened list's: main sessions listed, every recording's requests counted.
      expect([page.total, page.hiddenAgents, page.usage]).toEqual([2, 1, workspace.usage]);
      expect(page.directories.map(directory => [directory.cwd, directory.sessions, directory.usage])).toEqual([[lower, 3, workspace.usage]]);
    }
    expect(titles({ workspace: "/work/Orbit" })).toEqual(["/work/Orbit"]);
    expect(titles({ cwd: "/work/orbit/" })).toEqual(["/work/orbit"]);
    expect(titles({ workspace: "/WORK/orbit" })).toEqual([]);
    // Across the library, the usage breakdown has one row for each folder.
    expect(recorder.queries.list(new URLSearchParams()).directories.map(directory => [directory.cwd, directory.sessions, directory.usage.costUSD])).toEqual([["/work/orbit", 1, 16], ["/work/Orbit", 1, 8], [lower, 3, 7]]);
  });

  test("the spelling shown follows the latest recording while the workspace keeps its id", async () => {
    const { recorder, files } = await library();
    const shown = async () => { const catalog = await recorder.queries.catalog(); return [catalog.workspaces.find(entry => entry.id === "c:\\work\\orbit")!.paths, catalog.folders.filter(folder => sameFolder(folder.path, upper)).map(folder => folder.path)]; };
    expect(await shown()).toEqual([[lower], [lower]]);
    await appendFile(files.upper, JSON.stringify(request("upper-later", upper, 14, 1)) + "\n");
    await recorder.scan();
    expect(await shown()).toEqual([[upper], [upper]]);
    expect(recorder.queries.list(new URLSearchParams({ cwd: lower })).directories.map(directory => directory.cwd)).toEqual([upper]);
    // Recordings updated at the same time are told apart by id, so the choice never depends on the order of a scan.
    recorder.db.exec("UPDATE sessions SET updated='2026-09-20T15:00:00.000Z'");
    const first = recorder.db.query<{ cwd: string }, []>("SELECT cwd FROM sessions WHERE folder='c:\\work\\orbit' ORDER BY id LIMIT 1").get()!.cwd;
    expect(await shown()).toEqual([[first], [first]]);
  });

  test("a group holds a folder under every spelling, and two spellings can never sit in two groups", async () => {
    const { recorder } = await library();
    expect(() => recorder.queries.saveGroup({ name: "One folder twice", paths: [upper, lower, slashed] })).toThrow("at least two source folders");
    const group = recorder.queries.saveGroup({ name: "Orbit together", paths: ["C:\\WORK\\ORBIT\\", "/work/orbit", upper] });
    // The group lists each folder once, with the spelling the catalog shows it with.
    expect(group.paths).toEqual(["/work/orbit", lower]);
    expect(recorder.db.query<{ path: string; spelling: string }, []>("SELECT path, spelling FROM group_paths ORDER BY path").all()).toEqual([
      { path: "/work/orbit", spelling: "/work/orbit" }, { path: "c:\\work\\orbit", spelling: lower },
    ]);
    const catalog = await recorder.queries.catalog();
    expect(catalog.groups).toEqual([group]);
    expect(catalog.workspaces.map(workspace => [workspace.id, workspace.paths, workspace.count, workspace.mainCount, workspace.usage.costUSD])).toEqual([
      [group.id, group.paths, 4, 3, 23], ["/work/Orbit", ["/work/Orbit"], 1, 1, 8],
    ]);
    for (const spelling of [upper, lower, slashed]) {
      expect(recorder.queries.list(new URLSearchParams({ workspace: group.id, cwd: spelling, agents: "1" })).total).toBe(3);
      expect(() => recorder.queries.saveGroup({ name: "Other", paths: [spelling, "/work/Orbit"] })).toThrow("already belongs to another group");
    }
    expect(recorder.queries.list(new URLSearchParams({ workspace: group.id })).items.map(session => [session.workspace, session.groupId])).toEqual(Array(3).fill(["Orbit together", group.id]));
    // Saving the group again with other spellings changes nothing, and the POSIX folder that differs by case is free.
    expect(recorder.queries.saveGroup({ id: group.id, name: group.name, paths: [slashed, "/work/orbit/"] })).toEqual(group);
    expect(() => recorder.queries.saveGroup({ name: "Other", paths: ["/work/Orbit", "/work/missing"] })).toThrow("Unknown source folder");
    expect(() => recorder.queries.saveGroup({ name: "Other", paths: ["/work/Orbit", "/work/Orbit/"] })).toThrow("at least two source folders");
  });

  test("a recording two clients appended to offers its folder once in the replay, under either spelling", async () => {
    const setup = await fixture();
    await setup.write("resumed", [request("first", upper, 12, 1), request("second", lower, 13, 1), request("third", "/work/orbit", 14, 1), request("fourth", slashed, 15, 1)]);
    const recorder = await setup.open();
    const { id, cwd } = recorder.queries.list(new URLSearchParams()).items[0];
    expect(cwd).toBe(upper);
    const events = (filter: string) => recorder.queries.events(id, new URLSearchParams({ kind: "all", cwd: filter }));
    expect(events(upper).facets.directories).toEqual(["/work/orbit", slashed]);
    for (const spelling of [upper, lower, slashed, "c:/work/ORBIT"]) expect(events(spelling).items.map(event => event.cwd)).toEqual([upper, lower, slashed]);
    expect(events("/work/orbit").items.map(event => event.cwd)).toEqual(["/work/orbit"]);
    expect(events("/work/Orbit").total).toBe(0);
  });

  test("a group still lists a folder, by the spelling it took it with, once the folder's recordings are gone", async () => {
    const { recorder, files } = await library();
    const group = recorder.queries.saveGroup({ name: "Orbit together", paths: [upper, "/work/orbit"] });
    const ids = recorder.queries.list(new URLSearchParams({ cwd: upper, agents: "1" })).items.map(session => session.id);
    for (const file of [files.upper, files.lower, files.agent]) await rm(file);
    await recorder.scan();
    for (const id of ids) if (recorder.queries.getSession(id)) recorder.queries.remove(id);
    const catalog = await recorder.queries.catalog();
    expect(catalog.folders.map(folder => folder.path).sort()).toEqual(["/work/Orbit", "/work/orbit"]);
    expect(catalog.groups).toEqual([group]);
    expect(catalog.workspaces.find(workspace => workspace.id === group.id)).toMatchObject({ paths: ["/work/orbit", lower], count: 1, mainCount: 1 });
    // The folder still belongs to its group under every spelling, so the group saves with it and no other takes it.
    expect(recorder.queries.saveGroup({ id: group.id, name: "Renamed", paths: [slashed, "/work/orbit"] })).toEqual({ ...group, name: "Renamed" });
    expect(() => recorder.queries.saveGroup({ name: "Other", paths: [upper, "/work/Orbit"] })).toThrow("already belongs to another group");
  });
});
