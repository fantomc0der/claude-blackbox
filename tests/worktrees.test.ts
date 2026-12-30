import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "../src/server/recorder";
import { rootKey, worktree, worktreeRoot } from "../src/shared/folders";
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

// A repository recorded at its root and in two of its worktrees, one by a subagent under another spelling of the
// drive and one by a main session in a folder inside the worktree; a repository recorded only in a worktree; and a
// folder whose path holds the same words without being a worktree.
const harbor = "C:\\work\\harbor", agentTree = "c:\\work\\harbor\\.claude\\worktrees\\agent-a1", featureTree = "C:\\work\\harbor\\.claude\\worktrees\\feature\\src";
const tide = "/work/tide", tideTree = "/work/tide/.claude/worktrees/agent-b2", notes = "/work/notes/.claude/x/worktrees/y";
async function library() {
  const root = await mkdtemp(join(tmpdir(), "blackbox-worktrees-"));
  const data = join(root, "claude"), project = join(data, "projects", "synthetic");
  await mkdir(project, { recursive: true });
  const write = (name: string, record: unknown) => writeFile(join(project, `${name}.jsonl`), JSON.stringify(record) + "\n");
  await write("root", request("root", harbor, 12, 1));
  await write("agent-one", request("one", agentTree, 13, 2));
  await write("feature", request("feature", featureTree, 14, 4));
  await write("agent-lone", request("lone", tideTree, 12, 8));
  await write("plain", request("plain", notes, 12, 16));
  const recorder = await Recorder.open(data, join(root, "state"));
  cleanup.push(async () => { await recorder.close(); await removeTestDirectory(root); });
  const workspaces = async () => (await recorder.queries.catalog()).workspaces.map(workspace => [workspace.id, workspace.name, workspace.paths, workspace.count, workspace.mainCount, workspace.usage.costUSD]).sort();
  const folders = async () => (await recorder.queries.catalog()).folders.sort((left, right) => left.path.localeCompare(right.path));
  const listed = (params: Record<string, string>) => recorder.queries.list(new URLSearchParams({ agents: "1", ...params }));
  const titles = (params: Record<string, string>) => listed(params).items.map(session => session.cwd).sort();
  return { recorder, workspaces, folders, listed, titles };
}

describe("the repository of a worktree", () => {
  test("is everything before .claude/worktrees/<name>, with either separator and from any depth inside the worktree", () => {
    expect(worktree("C:\\work\\orbit\\.claude\\worktrees\\agent-a1")).toEqual({ root: "C:\\work\\orbit", name: "agent-a1" });
    expect(worktree("c:/work/orbit/.claude/worktrees/feature/src/lib")).toEqual({ root: "c:/work/orbit", name: "feature" });
    expect(worktree("/work/orbit/.claude/worktrees/a")).toEqual({ root: "/work/orbit", name: "a" });
    expect(worktree("\\\\server\\share\\repo\\.claude\\worktrees\\x")).toEqual({ root: "\\\\server\\share\\repo", name: "x" });
    // The outermost repository takes a worktree nested in another.
    expect(worktreeRoot("/work/orbit/.claude/worktrees/a/.claude/worktrees/b")).toBe("/work/orbit");
    // A drive and the filesystem root keep their separator, and both spellings of a repository share one key.
    expect([worktreeRoot("C:\\.claude\\worktrees\\x"), worktreeRoot("/.claude/worktrees/x")]).toEqual(["C:\\", "/"]);
    expect([rootKey(harbor), rootKey(agentTree), rootKey(featureTree), rootKey("C:/WORK/harbor/.Claude/Worktrees/z")]).toEqual(Array(4).fill("c:\\work\\harbor"));
  });

  test("is not read into a path that only holds the same words", () => {
    for (const path of ["", "/work/orbit", "/work/orbit/.claude/worktrees", "/work/orbit/.claude/worktrees/", "C:\\work\\orbit\\.claude\\worktrees\\",
      "/work/.claude/x/worktrees/a", "/work/my.claude/worktrees/a", "/work/orbit/.claude/worktrees-old/a", ".claude/worktrees/a", "\\\\.claude\\worktrees\\a"]) {
      expect(worktree(path)).toBeNull();
      expect(rootKey(path)).toBe(path === "C:\\work\\orbit\\.claude\\worktrees\\" ? "c:\\work\\orbit\\.claude\\worktrees" : path.replace(/(?!^)\/+$/, ""));
    }
    // Case is part of a POSIX path, in the marker's segments as anywhere else.
    expect(worktree("/work/orbit/.Claude/worktrees/a")).toBeNull();
  });
});

describe("recordings made in worktrees", () => {
  test("are filed under their repository, with one count and one cost, whether or not the root was recorded in", async () => {
    const { workspaces, folders, listed, titles } = await library();
    expect(await workspaces()).toEqual([
      [notes, "y", [notes], 1, 1, 16],
      [tide, "tide", [tide], 1, 0, 8],
      ["c:\\work\\harbor", "harbor", [harbor], 3, 2, 7],
    ]);
    expect(await folders()).toEqual([
      { path: notes, count: 1, mainCount: 1, worktrees: 0 }, { path: tide, count: 1, mainCount: 0, worktrees: 1 }, { path: harbor, count: 3, mainCount: 2, worktrees: 2 },
    ]);
    // The list a workspace opens holds what its count says, with subagents and without.
    expect(titles({ workspace: "c:\\work\\harbor" })).toEqual([harbor, featureTree, agentTree].sort());
    expect(listed({ workspace: harbor, agents: "0" }).total).toBe(2);
    expect(listed({ workspace: tide }).total).toBe(1);
    // Every one of them names the repository as its workspace, and the usage breakdown lists the repository once.
    expect(new Set(listed({}).items.map(session => session.workspace))).toEqual(new Set(["harbor", "tide", "y"]));
    expect(listed({ workspace: harbor }).directories.map(directory => [directory.cwd, directory.sessions, directory.usage.costUSD])).toEqual([[harbor, 3, 7]]);
    expect(listed({ workspace: tide }).directories.map(directory => [directory.cwd, directory.sessions])).toEqual([[tide, 1]]);
  });

  test("a link that names a worktree opens its repository, and a source filter that names one takes its own recordings", async () => {
    const { listed, titles } = await library();
    for (const workspace of [agentTree, featureTree, "C:/work/harbor/.claude/worktrees/gone"]) expect(listed({ workspace }).total).toBe(3);
    expect(listed({ workspace: tideTree }).total).toBe(1);
    expect(titles({ cwd: harbor })).toEqual([harbor, featureTree, agentTree].sort());
    expect(titles({ cwd: featureTree })).toEqual([featureTree]);
    expect(titles({ workspace: harbor, cwd: "C:\\WORK\\harbor\\.claude\\worktrees\\agent-a1" })).toEqual([agentTree]);
    expect(listed({ cwd: "C:\\work\\harbor\\.claude\\worktrees\\feature" }).total).toBe(0);
  });

  test("a worktree follows its repository into a group, and a group that names a worktree keeps it", async () => {
    const { recorder, workspaces, folders, listed, titles } = await library();
    // A repository recorded only in its worktrees is a folder to group, and a worktree someone groups stays there.
    const chosen = recorder.queries.saveGroup({ id: "g-chosen", name: "Chosen", paths: [agentTree, tide] });
    expect(chosen.paths).toEqual([tide, agentTree]);
    expect(await workspaces()).toEqual([
      [notes, "y", [notes], 1, 1, 16],
      ["c:\\work\\harbor", "harbor", [harbor], 2, 2, 5],
      [chosen.id, "Chosen", [tide, agentTree], 2, 0, 10],
    ]);
    expect(await folders()).toEqual([
      { path: notes, count: 1, mainCount: 1, worktrees: 0 }, { path: tide, count: 1, mainCount: 0, worktrees: 1 },
      { path: harbor, count: 2, mainCount: 2, worktrees: 1 }, { path: agentTree, count: 1, mainCount: 0, worktrees: 0 },
    ]);
    expect(titles({ workspace: harbor })).toEqual([harbor, featureTree].sort());
    expect(titles({ workspace: chosen.id })).toEqual([tideTree, agentTree].sort());
    expect(listed({ workspace: chosen.id }).items.map(session => session.workspace)).toEqual(["Chosen", "Chosen"]);
    // The repository in another group takes the worktrees no group names, and leaves the one that is named.
    const whole = recorder.queries.saveGroup({ id: "g-whole", name: "Whole", paths: [harbor, notes] });
    expect(await workspaces()).toEqual([[chosen.id, "Chosen", [tide, agentTree], 2, 0, 10], [whole.id, "Whole", [notes, harbor], 3, 3, 21]].sort());
    expect(titles({ workspace: whole.id })).toEqual([notes, harbor, featureTree].sort());
    expect(titles({ workspace: whole.id, cwd: harbor })).toEqual([harbor, featureTree].sort());
    // Once nothing names the worktree, it follows its repository into the repository's group.
    recorder.queries.deleteGroup(chosen.id);
    expect((await workspaces()).find(workspace => workspace[0] === whole.id)).toEqual([whole.id, "Whole", [notes, harbor], 4, 3, 23]);
    expect(listed({ workspace: whole.id }).total).toBe(4);
    expect(recorder.queries.getSession(listed({ cwd: agentTree }).items[0].id)).toMatchObject({ workspace: "Whole", groupId: whole.id, cwd: agentTree });
    // A worktree with no recordings is not a folder to group, and neither is the repository of one.
    expect(() => recorder.queries.saveGroup({ name: "Other", paths: [tide, "C:\\work\\absent\\.claude\\worktrees\\a"] })).toThrow("Unknown source folder");
    expect(() => recorder.queries.saveGroup({ name: "Other", paths: [tide, "C:\\work\\absent"] })).toThrow("Unknown source folder");
  });
});
