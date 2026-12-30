import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "../src/server/recorder";
import { createHandler } from "../src/server/http";
import { removeTestDirectory } from "./helpers";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function record(text: string, extra: Record<string, unknown> = {}) {
  return { type: "user", cwd: "/synthetic/project", timestamp: "2026-09-20T12:00:00Z", sessionId: "session-a", message: { content: text }, ...extra };
}

function request(key: string) {
  return record(key, { type: "assistant", requestId: key, message: { id: key, content: key, model: "claude-opus-4-5", usage: { input_tokens: 1000, output_tokens: 200 } } });
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "blackbox-retention-"));
  const data = join(root, "claude");
  const project = join(data, "projects", "synthetic");
  await mkdir(project, { recursive: true });
  let recorder: Recorder | undefined;
  cleanup.push(async () => { await recorder?.close(); await removeTestDirectory(root); });
  const lines = (records: unknown[]) => records.map(entry => JSON.stringify(entry)).join("\n") + "\n";
  return {
    root, data, project, lines,
    write: async (name: string, records: unknown[], folder = project) => {
      const path = join(folder, `${name}.jsonl`);
      await mkdir(folder, { recursive: true });
      await writeFile(path, lines(records));
      return path;
    },
    open: async (options: { scan?: boolean } = {}) => recorder = await Recorder.open(data, join(root, "state"), options),
  };
}

const all = (recorder: Recorder) => recorder.queries.list(new URLSearchParams({ agents: "1" })).items;
const stored = (recorder: Recorder, id: string) => recorder.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE session_id=?").get(id)!.n;
// A re-read rewrites every event of a recording, so a marked column shows whether the stored records were left alone.
const mark = (recorder: Recorder, id: string) => recorder.db.query("UPDATE events SET cwd='/synthetic/kept' WHERE session_id=?").run(id);
const marked = (recorder: Recorder, id: string) => recorder.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE session_id=? AND cwd='/synthetic/kept'").get(id)!.n;

test("a recording whose file is gone stays listed, searchable, replayable, and counted, and is stamped once", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Trace the Halvard parser"), request("halvard-reply"), record("", { message: { content: [{ type: "tool_result", tool_use_id: "probe", content: "ok" }] } })]);
  await setup.write("session-b", [record("Another session", { sessionId: "session-b" })]);
  const recorder = await setup.open();
  const id = recorder.queries.list(new URLSearchParams({ q: "Halvard" })).items[0].id;
  recorder.queries.bookmark(id, true);
  const before = { session: recorder.queries.getSession(id)!, page: recorder.queries.list(new URLSearchParams()), catalog: await recorder.queries.catalog(),
    events: recorder.queries.events(id, new URLSearchParams("kind=all")).items.map(event => [event.sequence, event.type, event.text]) };
  expect(before.session.missingSince).toBe("");
  await rm(file);
  expect(await recorder.scan()).toEqual([id]);
  const kept = recorder.queries.getSession(id)!;
  expect(kept.missingSince).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(kept).toEqual({ ...before.session, missingSince: kept.missingSince });
  expect(recorder.queries.events(id, new URLSearchParams("kind=all")).items.map(event => [event.sequence, event.type, event.text])).toEqual(before.events);
  expect(recorder.queries.list(new URLSearchParams({ q: "Halvard" })).items.map(item => item.id)).toEqual([id]);
  const page = recorder.queries.list(new URLSearchParams());
  expect([page.total, page.usage]).toEqual([before.page.total, before.page.usage]);
  const catalog = await recorder.queries.catalog();
  expect(catalog).toMatchObject({ sessions: 2, bookmarked: 1, keptRecordings: 1, warnings: 0, keptConflicts: [], models: before.catalog.models });
  // The stamp is the first scan's, and a scan that finds nothing new reports no change.
  expect(await recorder.scan()).toEqual([]);
  expect(recorder.queries.getSession(id)!.missingSince).toBe(kept.missingSince);
});

test("a file restored at a kept recording's path clears the stamp without reading the kept records again", async () => {
  const setup = await fixture();
  const records = [record("Restore the Quillon index " + "q".repeat(300)), request("quillon-reply")];
  const file = await setup.write("session-a", records);
  const recorder = await setup.open();
  const id = all(recorder)[0].id;
  recorder.queries.bookmark(id, true);
  mark(recorder, id);
  const bytes = await readFile(file);
  await rm(file);
  await recorder.scan();
  expect(recorder.queries.getSession(id)!.missingSince).not.toBe("");
  // The same bytes return as a new file, with another modification time.
  await writeFile(file, bytes);
  await recorder.scan();
  expect(recorder.queries.getSession(id)).toMatchObject({ missingSince: "", bookmarked: true, eventCount: 2 });
  expect([all(recorder).length, marked(recorder, id)]).toEqual([1, 2]);
  // A longer file that still begins with the kept records adds only what follows them.
  await rm(file);
  await recorder.scan();
  await writeFile(file, Buffer.concat([bytes, Buffer.from(setup.lines([record("Continue after the restore")]))]));
  await recorder.scan();
  expect(recorder.queries.getSession(id)).toMatchObject({ missingSince: "", eventCount: 3 });
  expect([stored(recorder, id), marked(recorder, id)]).toEqual([3, 2]);
});

test("a different file at a kept recording's path never replaces the kept copy, and is indexed once the copy is removed", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Keep the Marrow ledger " + "m".repeat(300)), request("marrow-reply")]);
  const recorder = await setup.open();
  const id = all(recorder)[0].id;
  mark(recorder, id);
  await rm(file);
  await recorder.scan();
  const stamp = recorder.queries.getSession(id)!.missingSince;
  for (const replacement of ["", setup.lines([record("An unrelated Osprey session " + "o".repeat(300))])]) {
    await writeFile(file, replacement);
    await recorder.scan();
    // The stamp stays, so the recording can still be removed, and the file is reported apart from unreadable sources.
    expect(recorder.queries.getSession(id)).toMatchObject({ missingSince: stamp, eventCount: 2 });
    expect([all(recorder).length, marked(recorder, id)]).toEqual([1, 2]);
    expect(await recorder.queries.catalog()).toMatchObject({ keptConflicts: [id], unreadableSources: 0, warnings: 1 });
  }
  expect(recorder.queries.list(new URLSearchParams({ q: "Osprey" })).total).toBe(0);
  expect(recorder.queries.remove(id)).toEqual({ removed: [id], remaining: 0 });
  await recorder.scan();
  expect(all(recorder).map(item => [item.title.slice(0, 27), item.missingSince])).toEqual([["An unrelated Osprey session", ""]]);
  expect(await recorder.queries.catalog()).toMatchObject({ keptConflicts: [], warnings: 0, keptRecordings: 0 });
});

test("a kept recording stays a move candidate only for a file that holds all of it", async () => {
  const setup = await fixture();
  const original = [record("Follow the Tamsin branch " + "t".repeat(300)), request("tamsin-reply")];
  const file = await setup.write("session-a", original);
  const recorder = await setup.open();
  const id = all(recorder)[0].id;
  recorder.queries.bookmark(id, true);
  mark(recorder, id);
  await rm(file);
  await recorder.scan();
  // An unrelated file with the same name in another project folder gets its own row and leaves the kept one alone.
  const elsewhere = join(setup.data, "projects", "other");
  await setup.write("session-a", [record("A different Corvid session " + "c".repeat(300))], elsewhere);
  await recorder.scan();
  expect(all(recorder)).toHaveLength(2);
  expect(recorder.queries.getSession(id)).toMatchObject({ bookmarked: true, eventCount: 2, source: join("projects", "synthetic", "session-a.jsonl") });
  expect(recorder.queries.getSession(id)!.missingSince).not.toBe("");
  expect(marked(recorder, id)).toBe(2);
  // One that shares the first record but not the rest is another recording too.
  const forked = join(setup.data, "projects", "forked");
  await setup.write("session-a", [original[0], request("forked-reply-of-another-length")], forked);
  await recorder.scan();
  expect(all(recorder)).toHaveLength(3);
  expect(marked(recorder, id)).toBe(2);
  // The recording itself, continued in a third folder, takes its row back with what it appended.
  const resumed = join(setup.data, "projects", "resumed");
  await setup.write("session-a", [...original, record("Resumed elsewhere")], resumed);
  await recorder.scan();
  expect(all(recorder)).toHaveLength(3);
  expect(recorder.queries.getSession(id)).toMatchObject({ bookmarked: true, missingSince: "", eventCount: 3, source: join("projects", "resumed", "session-a.jsonl") });
  expect([stored(recorder, id), marked(recorder, id)]).toEqual([3, 2]);
});

test("a file deleted between being listed and being read is kept by the next scan and never reported as unreadable", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Deleted while the scan ran")]);
  const recorder = await setup.open();
  const id = all(recorder)[0].id;
  await appendFile(file, setup.lines([record("Appended before the delete")]));
  const fs = await import("node:fs/promises");
  const status = fs.stat;
  const racing = spyOn(fs, "stat").mockImplementation((async (path: string) => { if (String(path).endsWith("session-a.jsonl")) await rm(file, { force: true }); return status(path); }) as typeof fs.stat);
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try { await recorder.scan(); } finally { racing.mockRestore(); }
  expect(warned).not.toHaveBeenCalled();
  warned.mockRestore();
  expect(await recorder.queries.catalog()).toMatchObject({ unreadableSources: 0, warnings: 0, sessions: 1 });
  await recorder.scan();
  expect(recorder.queries.getSession(id)).toMatchObject({ eventCount: 1, title: "Deleted while the scan ran" });
  expect(recorder.queries.getSession(id)!.missingSince).not.toBe("");
});

test("a missing projects directory stamps nothing and loses nothing, and its return re-reads nothing", async () => {
  const setup = await fixture();
  await setup.write("session-a", [record("Survive the unplugged drive"), request("drive-reply")]);
  const recorder = await setup.open();
  const id = all(recorder)[0].id;
  recorder.queries.bookmark(id, true);
  mark(recorder, id);
  const projects = join(setup.data, "projects");
  await rename(projects, join(setup.data, "projects-away"));
  expect(await recorder.scan()).toEqual([]);
  expect(recorder.queries.getSession(id)).toMatchObject({ missingSince: "", bookmarked: true, eventCount: 2 });
  expect(await recorder.queries.catalog()).toMatchObject({ sessions: 1, keptRecordings: 0, warnings: 0 });
  await rename(join(setup.data, "projects-away"), projects);
  expect(await recorder.scan()).toEqual([]);
  expect(recorder.queries.getSession(id)).toMatchObject({ missingSince: "", bookmarked: true, eventCount: 2 });
  expect(marked(recorder, id)).toBe(2);
});

test("an interrupted scan stamps nothing", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Interrupted before the end")]);
  await setup.write("session-b", [record("Another session", { sessionId: "session-b" })]);
  await setup.write("session-c", [record("A third session", { sessionId: "session-c" })]);
  const recorder = await setup.open();
  await rm(file);
  const fs = await import("node:fs/promises");
  const status = fs.stat;
  // Closing as the first file is checked, whichever the directory lists first, stops the walk before the next, as a
  // shutdown during a long index does.
  let closing: Promise<void> | undefined;
  const stopping = spyOn(fs, "stat").mockImplementation(((path: string) => { if (String(path).endsWith(".jsonl")) closing ??= recorder.close(); return status(path); }) as typeof fs.stat);
  try { await recorder.scan(); } finally { stopping.mockRestore(); }
  await closing;
  const reopened = await setup.open({ scan: false });
  expect(all(reopened).map(item => item.missingSince)).toEqual(["", "", ""]);
  await reopened.scan();
  expect(all(reopened).map(item => item.missingSince !== "").sort()).toEqual([false, false, true]);
});

test("removing a kept session removes its kept subagent recordings, leaves the ones on disk, and leaves no row behind", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Remove the Fennick session"), request("fennick-reply")]);
  const agents = join(setup.project, "session-a", "subagents");
  const swept = await setup.write("agent-a1", [record("Swept agent task", { agentId: "a1" })], agents);
  await setup.write("agent-a2", [record("Agent task still on disk", { agentId: "a2" })], agents);
  const recorder = await setup.open();
  const parent = recorder.queries.list(new URLSearchParams()).items[0];
  const children = recorder.queries.subagents(parent.id);
  const [first, second] = [children.find(child => child.title.startsWith("Swept"))!, children.find(child => child.title.startsWith("Agent task"))!];
  for (const id of [parent.id, first.id, second.id]) recorder.queries.bookmark(id, true);
  // A recording whose file is on disk is never removed: the next scan would index it again.
  expect(() => recorder.queries.remove(parent.id)).toThrow("file is on disk");
  await rm(file);
  await rm(swept);
  await recorder.scan();
  expect(recorder.queries.subagents(parent.id).map(child => [child.id, child.missingSince !== ""])).toEqual(children.map(child => [child.id, child.id === first.id]));
  expect(recorder.queries.family(first.id).rootId).toBe(parent.id);
  const changes: string[][] = [];
  recorder.listeners.add(ids => changes.push(ids));
  expect(recorder.queries.remove(parent.id)).toEqual({ removed: [parent.id, first.id], remaining: 1 });
  expect(changes).toEqual([[parent.id, first.id]]);
  expect([recorder.queries.getSession(parent.id), recorder.queries.getSession(first.id)]).toEqual([null, null]);
  expect(recorder.queries.getSession(second.id)).toMatchObject({ missingSince: "", bookmarked: true });
  expect(recorder.queries.list(new URLSearchParams({ q: "Fennick", agents: "1" })).total).toBe(0);
  const count = (table: string) => recorder.db.query<{ n: number }, [string, string]>(`SELECT count(*) AS n FROM ${table} WHERE session_id IN (?,?)`).get(parent.id, first.id)!.n;
  expect(["events", "usage_records", "session_facets", "bookmarks"].map(count)).toEqual([0, 0, 0, 0]);
  expect(recorder.db.query<{ n: number }, []>("SELECT count(*) AS n FROM event_fts WHERE event_fts MATCH 'Fennick'").get()!.n).toBe(0);
  // It does not come back, and the subagent recording whose file exists is untouched.
  await recorder.scan();
  expect(all(recorder).map(item => item.id)).toEqual([second.id]);
  expect(() => recorder.queries.remove(parent.id)).toThrow("Session not found");
});

test("removing a kept recording erases its text from the index files, not only from the tables", async () => {
  const setup = await fixture();
  const secret = "Zephyrquill";
  const file = await setup.write("session-a", Array.from({ length: 40 }, (_, index) => index % 2 ? request(`${secret}-reply-${index}`) : record(`${secret} prompt ${index} ` + "s".repeat(200))));
  await setup.write("session-b", Array.from({ length: 40 }, (_, index) => record(`Another prompt ${index} ` + "o".repeat(200), { sessionId: "session-b" })));
  const recorder = await setup.open();
  const id = recorder.queries.list(new URLSearchParams({ q: secret })).items[0].id;
  await rm(file);
  await recorder.scan();
  const stored = async () => {
    let found = 0;
    for (const name of await readdir(join(setup.root, "state"))) found += (await readFile(join(setup.root, "state", name))).toString("latin1").toLowerCase().split(secret.toLowerCase()).length - 1;
    return found;
  };
  expect(await stored()).toBeGreaterThan(0);
  recorder.queries.remove(id);
  expect(await stored()).toBe(0);
  // The other recording is untouched and still found.
  expect(recorder.queries.list(new URLSearchParams({ q: "Another" })).total).toBe(1);
  await recorder.close();
  expect(await stored()).toBe(0);
});

test("a full-text index that cannot overwrite what it deletes still lets a kept recording be removed", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Removed on an older SQLite"), request("older-reply")]);
  const recorder = await setup.open();
  const id = all(recorder)[0].id;
  await rm(file);
  await recorder.scan();
  // What a SQLite before 3.42 answers to the option it does not know.
  const query = recorder.db.query.bind(recorder.db);
  const refusing = spyOn(recorder.db, "query").mockImplementation(((sql: string) => {
    if (sql.includes("secure-delete")) throw Object.assign(new Error("SQL logic error"), { name: "SQLiteError", code: "SQLITE_ERROR" });
    return query(sql);
  }) as typeof recorder.db.query);
  try { expect(recorder.queries.remove(id)).toEqual({ removed: [id], remaining: 0 }); } finally { refusing.mockRestore(); }
  expect(recorder.queries.getSession(id)).toBeNull();
  expect(recorder.queries.list(new URLSearchParams({ q: "Removed" })).total).toBe(0);
});

test("a kept subagent recording follows its session when Claude Code moves the session to another project folder", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Move with a swept subagent"), request("move-reply")]);
  const swept = await setup.write("agent-a1", [record("Swept agent task", { agentId: "a1" })], join(setup.project, "session-a", "subagents"));
  const recorder = await setup.open();
  const parent = recorder.queries.list(new URLSearchParams()).items[0];
  const [agent] = recorder.queries.subagents(parent.id);
  await rm(swept);
  await recorder.scan();
  const worktree = join(setup.data, "projects", "synthetic--claude-worktrees-feature");
  await mkdir(worktree);
  await rename(file, join(worktree, "session-a.jsonl"));
  await appendFile(join(worktree, "session-a.jsonl"), setup.lines([{ type: "relocated", sessionId: "session-a", relocatedCwd: "/synthetic/project/.claude/worktrees/feature" }]));
  await recorder.scan();
  expect(recorder.queries.getSession(parent.id)).toMatchObject({ missingSince: "", eventCount: 3, source: join("projects", "synthetic--claude-worktrees-feature", "session-a.jsonl") });
  expect(recorder.queries.subagents(parent.id).map(child => [child.id, child.source, child.missingSince !== ""])).toEqual([
    [agent.id, join("projects", "synthetic--claude-worktrees-feature", "session-a", "subagents", "agent-a1.jsonl"), true],
  ]);
  expect(recorder.queries.family(agent.id).rootId).toBe(parent.id);
});

test("a file that appears where a moved recording used to be is indexed as its own recording", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Moved to a worktree " + "w".repeat(300))]);
  const recorder = await setup.open();
  const id = all(recorder)[0].id;
  const worktree = join(setup.data, "projects", "synthetic--claude-worktrees-feature");
  await mkdir(worktree);
  await rename(file, join(worktree, "session-a.jsonl"));
  await recorder.scan();
  expect(all(recorder).map(item => item.id)).toEqual([id]);
  // The moved recording keeps the id its first path gave it, which the new file's path would derive again.
  await setup.write("session-a", [record("A copy at the original path " + "p".repeat(300))]);
  await recorder.scan();
  await recorder.scan();
  const items = all(recorder);
  expect(items).toHaveLength(2);
  expect(items.find(item => item.id === id)).toMatchObject({ title: expect.stringContaining("Moved to a worktree"), source: join("projects", "synthetic--claude-worktrees-feature", "session-a.jsonl") });
  expect(items.find(item => item.id !== id)).toMatchObject({ title: expect.stringContaining("A copy at the original path"), eventCount: 1 });
  expect((await recorder.queries.catalog()).warnings).toBe(0);
});

test("a kept recording is never marked for a re-read it cannot have, and keeps the estimates its last read stored", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Kept at the rates it was read with"), request("kept-rates")]);
  await setup.write("session-b", [record("Still on disk", { sessionId: "session-b" }), request("live-rates")]);
  const first = await setup.open();
  const kept = first.queries.list(new URLSearchParams({ q: "Kept" })).items[0];
  const live = first.queries.list(new URLSearchParams({ q: "Still" })).items[0];
  await rm(file);
  await first.scan();
  // Requests stamped with other rates mark their recording for re-reading when the index opens.
  first.db.exec("UPDATE usage_records SET rates='synthetic-stale'");
  first.db.exec("UPDATE sessions SET events=events+1 WHERE missing_since!=''");
  await first.close();
  const second = await setup.open({ scan: false });
  const mtime = (id: string) => second.db.query<{ mtime: number }, [string]>("SELECT mtime FROM sessions WHERE id=?").get(id)!.mtime;
  expect([mtime(kept.id) !== 0, mtime(live.id)]).toEqual([true, 0]);
  await second.scan();
  expect(second.queries.getSession(kept.id)).toMatchObject({ usage: kept.usage, messageCount: kept.messageCount });
  expect(second.queries.getSession(kept.id)!.missingSince).not.toBe("");
  expect(second.queries.getSession(live.id)).toMatchObject({ usage: live.usage, missingSince: "" });
  expect(stored(second, kept.id)).toBe(2);
});

test("a version 19 index keeps the recordings whose files vanished before it was upgraded", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Swept before the upgrade"), request("swept-reply")]);
  const marked = await setup.write("session-b", [record("Marked for re-reading, then swept", { sessionId: "session-b" })]);
  await setup.write("session-c", [record("Still on disk", { sessionId: "session-c" })]);
  const before = await setup.open();
  const ids = Object.fromEntries(before.queries.list(new URLSearchParams()).items.map(item => [item.sessionId, item.id]));
  before.queries.bookmark(ids["session-a"], true);
  before.db.exec("ALTER TABLE sessions DROP COLUMN missing_since; ALTER TABLE sessions DROP COLUMN degraded; PRAGMA user_version=19");
  before.db.query("UPDATE sessions SET mtime=0, identity='' WHERE id=?").run(ids["session-b"]);
  await before.close();
  await rm(file);
  await rm(marked);
  const after = await setup.open({ scan: false });
  expect(after.queries.list(new URLSearchParams()).items.map(item => [item.missingSince, item.degradedCount])).toEqual([["", 0], ["", 0], ["", 0]]);
  await after.scan();
  expect(after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(21);
  expect(after.queries.getSession(ids["session-a"])).toMatchObject({ bookmarked: true, eventCount: 2, title: "Swept before the upgrade" });
  expect(after.queries.getSession(ids["session-b"])).toMatchObject({ eventCount: 1, title: "Marked for re-reading, then swept" });
  expect(["session-a", "session-b", "session-c"].map(name => after.queries.getSession(ids[name])!.missingSince !== "")).toEqual([true, true, false]);
});

test("an index from before version 15 keeps the recordings whose files are gone and still fills them in place", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Swept before a long upgrade", { version: "2.1.349" }), request("swept-reply"), { type: "session-owner", sessionId: "session-a", via: "login" }]);
  await setup.write("session-b", [record("Still on disk", { sessionId: "session-b" })]);
  const before = await setup.open();
  const id = before.queries.list(new URLSearchParams({ q: "Swept" })).items[0].id;
  // What a version 14 build left: the record type counted as unrecognized, and no version read from the records.
  before.db.query("INSERT INTO session_facets(session_id,kind,value) VALUES (?,'unrecognized','type:session-owner')").run(id);
  before.db.query("UPDATE sessions SET unrecognized=1, version='' WHERE id=?").run(id);
  before.db.query("DELETE FROM session_facets WHERE session_id=? AND kind='version'").run(id);
  before.db.exec("PRAGMA user_version=14");
  mark(before, id);
  await before.close();
  await rm(file);
  const after = await setup.open();
  // Version 15 marks every recording for re-reading. This one cannot be read again, so the later steps fill it where
  // it is instead of leaving it to a re-read that never comes.
  expect(after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(21);
  expect(after.queries.getSession(id)).toMatchObject({ title: "Swept before a long upgrade", eventCount: 3, unrecognizedCount: 0, version: "2.1.349" });
  expect(after.queries.getSession(id)!.missingSince).not.toBe("");
  expect([stored(after, id), marked(after, id)]).toEqual([3, 3]);
  expect((await after.queries.catalog())).toMatchObject({ unrecognizedRecords: 0, unrecognizedKinds: [], keptRecordings: 1, versions: ["2.1.349"] });
});

test("a recording marked for re-reading whose file is gone is kept as it is, and is re-read only once its file is back on disk", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Marked, then swept " + "m".repeat(300)), request("marked-reply")]);
  const recorder = await setup.open();
  const id = all(recorder)[0].id;
  const bytes = await readFile(file);
  mark(recorder, id);
  // What a rate change or an interrupted import leaves, with no upgrade step pending.
  recorder.db.query("UPDATE sessions SET mtime=0, identity='' WHERE id=?").run(id);
  await rm(file);
  await recorder.scan();
  expect(recorder.queries.getSession(id)).toMatchObject({ eventCount: 2, title: expect.stringContaining("Marked, then swept") });
  expect(recorder.queries.getSession(id)!.missingSince).not.toBe("");
  expect([stored(recorder, id), marked(recorder, id)]).toEqual([2, 2]);
  expect(await recorder.scan()).toEqual([]);
  // The file returns holding the kept records and one more. The scan that finds it does not delete the kept records
  // to read them again: it reads on from where the last read ended and leaves the mark for the next scan.
  await writeFile(file, Buffer.concat([bytes, Buffer.from(JSON.stringify(record("Appended after the return")) + "\n")]));
  await recorder.scan();
  expect(recorder.queries.getSession(id)).toMatchObject({ eventCount: 3, missingSince: "" });
  expect([stored(recorder, id), marked(recorder, id)]).toEqual([3, 2]);
  expect(recorder.db.query<{ mtime: number; identity: string }, [string]>("SELECT mtime, identity FROM sessions WHERE id=?").get(id)).toEqual({ mtime: 0, identity: "" });
  // The row is now an ordinary marked recording whose file is on disk, and the next scan re-reads it in full.
  await recorder.scan();
  expect(recorder.queries.getSession(id)).toMatchObject({ eventCount: 3, missingSince: "" });
  expect([stored(recorder, id), marked(recorder, id)]).toEqual([3, 0]);
  expect(recorder.db.query<{ mtime: number }, [string]>("SELECT mtime FROM sessions WHERE id=?").get(id)!.mtime).not.toBe(0);
  expect(await recorder.scan()).toEqual([]);
});

test("a recording that holds no record is dropped with its file, since there is nothing to keep", async () => {
  const setup = await fixture();
  const empty = join(setup.project, "session-a.jsonl");
  await writeFile(empty, "{ not a record\n");
  await setup.write("session-b", [record("Holds a record", { sessionId: "session-b" })]);
  const recorder = await setup.open();
  expect(all(recorder).map(item => item.eventCount).sort()).toEqual([0, 1]);
  await rm(empty);
  await recorder.scan();
  expect(all(recorder).map(item => [item.title, item.missingSince])).toEqual([["Holds a record", ""]]);
  expect((await recorder.queries.catalog())).toMatchObject({ sessions: 1, keptRecordings: 0, warnings: 0 });
});

test("the remove route takes a kept recording only, under the same checks as every mutation", async () => {
  const setup = await fixture();
  const file = await setup.write("session-a", [record("Remove over HTTP")]);
  const recorder = await setup.open();
  const handler = createHandler({ recorder });
  const id = all(recorder)[0].id;
  const url = `http://127.0.0.1:12001/api/sessions/${id}`;
  const own = { origin: "http://127.0.0.1:12001", "content-type": "application/json" };
  const present = await handler(new Request(url, { method: "DELETE", headers: own }));
  expect([present.status, (await present.json()).error]).toEqual([409, expect.stringContaining("on disk")]);
  await rm(file);
  await recorder.scan();
  expect((await (await handler(new Request(url))).json()).missingSince).not.toBe("");
  expect((await handler(new Request(url, { method: "DELETE", headers: { ...own, origin: "https://evil.example" } }))).status).toBe(403);
  expect((await handler(new Request(url, { method: "DELETE", headers: { ...own, "sec-fetch-site": "cross-site" } }))).status).toBe(403);
  expect((await handler(new Request(url, { method: "DELETE" }))).status).toBe(403);
  expect((await handler(new Request(`http://evil.example/api/sessions/${id}`, { method: "DELETE", headers: own }))).status).toBe(403);
  expect(recorder.queries.getSession(id)).not.toBeNull();
  const changes = recorder.changes;
  const removed = await handler(new Request(url, { method: "DELETE", headers: own }));
  expect([removed.status, await removed.json(), removed.headers.get("X-Blackbox-Change")]).toEqual([200, { removed: [id], remaining: 0 }, String(changes + 1)]);
  expect((await handler(new Request(url, { method: "DELETE", headers: own }))).status).toBe(404);
});

test("a group keeps a folder whose recordings were all removed, and can still be saved with it", async () => {
  const setup = await fixture();
  const gone = await setup.write("session-a", [record("Group the Tamsin folder", { cwd: "/synthetic/tamsin" })]);
  await setup.write("session-b", [record("Another session", { sessionId: "session-b" })]);
  await setup.write("agent-worker", [record("Delegated work", { sessionId: "session-b", cwd: "/synthetic/project/.claude/worktrees/agent-a1" })]);
  const recorder = await setup.open();
  const byPath = async () => (await recorder.queries.catalog()).folders.sort((left, right) => left.path.localeCompare(right.path));
  // Every recorded folder is counted apart, so a list can tell one that holds only subagent recordings.
  expect(await byPath()).toEqual([
    { path: "/synthetic/project", count: 1, mainCount: 1 }, { path: "/synthetic/project/.claude/worktrees/agent-a1", count: 1, mainCount: 0 },
    { path: "/synthetic/tamsin", count: 1, mainCount: 1 },
  ]);
  const group = recorder.queries.saveGroup({ name: "Together", paths: ["/synthetic/project", "/synthetic/tamsin"] });
  const id = recorder.queries.list(new URLSearchParams({ q: "Tamsin" })).items[0].id;
  await rm(gone);
  await recorder.scan();
  recorder.queries.remove(id);
  expect((await byPath()).map(folder => folder.path)).toEqual(["/synthetic/project", "/synthetic/project/.claude/worktrees/agent-a1"]);
  expect((await recorder.queries.catalog()).workspaces.find(workspace => workspace.id === group.id)).toMatchObject({ paths: group.paths, count: 1, mainCount: 1 });
  expect(recorder.queries.saveGroup({ id: group.id, name: "Renamed", paths: group.paths })).toEqual({ ...group, name: "Renamed" });
  // The folder still belongs to its group, and a folder without recordings cannot start or join another one.
  expect(() => recorder.queries.saveGroup({ name: "Other", paths: ["/synthetic/tamsin", "/synthetic/project/.claude/worktrees/agent-a1"] })).toThrow("already belongs to another group");
  recorder.queries.deleteGroup(group.id);
  expect(() => recorder.queries.saveGroup({ name: "Other", paths: ["/synthetic/tamsin", "/synthetic/project"] })).toThrow("Unknown source folder");
});
