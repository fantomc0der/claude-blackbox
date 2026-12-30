import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, appendFile, rename, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "../src/server/recorder";
import { parseSearch } from "../src/server/search";
import { matchReplayKind } from "../src/client/lib/replay-filters";
import { removeTestDirectory } from "./helpers";
import type { IndexProgress } from "../src/shared/types";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "blackbox-test-"));
  const data = join(root, "claude");
  const project = join(data, "projects", "test-project");
  await mkdir(project, { recursive: true });
  const file = join(project, "session-a.jsonl");
  const record = (content: unknown, extra = {}) => JSON.stringify({
    type: "user", cwd: "C:\\work\\orbit", timestamp: "2026-09-19T12:00:00Z", sessionId: "session-a",
    message: { role: "user", content }, ...extra,
  });
  let recorder: Recorder | undefined;
  cleanup.push(async () => { await recorder?.close(); await removeTestDirectory(root); });
  return { root, data, project, file, record, open: async () => recorder = await Recorder.open(data, join(root, "state")) };
}

describe("recording index", () => {
  test("reports recording-file progress and completes unchanged and empty scans", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, fixtureData.record("First") + "\n" + fixtureData.record("Second") + "\n");
    const recorder = await fixtureData.open();
    const seen: IndexProgress[] = [];
    const changes: string[][] = [];
    recorder.progressListeners.add(progress => seen.push(progress));
    recorder.listeners.add(ids => changes.push(ids));
    await recorder.scan();
    expect(seen).toEqual([
      { phase: "discovering", checked: 0, total: 0 },
      { phase: "indexing", checked: 0, total: 1 },
      { phase: "idle", checked: 1, total: 1 },
    ]);
    expect(changes).toHaveLength(0);
    expect(recorder.indexing.checked).toBe(1);
    await rm(fixtureData.file);
    await recorder.scan();
    expect(recorder.indexing).toEqual({ phase: "idle", checked: 0, total: 0 });
    expect(changes.flat()).toHaveLength(1);
  });

  test("publishes checked counts while a long scan is still running", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, fixtureData.record("First") + "\n");
    const recorder = await fixtureData.open();
    const seen: IndexProgress[] = [];
    recorder.progressListeners.add(progress => seen.push(progress));
    let elapsed = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed += 300);
    try { await recorder.scan(); }
    finally { clock.mockRestore(); }
    expect(seen).toContainEqual({ phase: "indexing", checked: 1, total: 1 });
    expect(seen.at(-1)).toEqual({ phase: "idle", checked: 1, total: 1 });
  });

  test("can open before the first index so the server binds immediately, then fills in on scan", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, fixtureData.record("Hello") + "\n");
    const recorder = await Recorder.open(fixtureData.data, join(fixtureData.root, "state"), { scan: false });
    cleanup.push(() => recorder.close());
    expect((await recorder.queries.catalog()).sessions).toBe(0);
    expect((await recorder.queries.catalog()).indexedAt).toBe("");
    const seen: string[][] = [];
    recorder.listeners.add(ids => seen.push(ids));
    await recorder.scan();
    expect((await recorder.queries.catalog()).sessions).toBe(1);
    expect((await recorder.queries.catalog()).indexedAt).not.toBe("");
    expect(seen.flat()).toHaveLength(1);
  });

  test("closing during a scan stops early without dropping recordings it had not reached", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, fixtureData.record("First") + "\n");
    await writeFile(join(fixtureData.project, "session-b.jsonl"), fixtureData.record("Second", { sessionId: "session-b" }) + "\n");
    const first = await fixtureData.open();
    expect(first.queries.list(new URLSearchParams()).total).toBe(2);
    await first.close();
    const state = join(fixtureData.root, "state");
    const interrupted = await Recorder.open(fixtureData.data, state, { scan: false });
    const scanning = interrupted.scan();
    await interrupted.close();
    expect(await scanning).toEqual([]);
    const reopened = await Recorder.open(fixtureData.data, state, { scan: false });
    cleanup.push(() => reopened.close());
    expect(reopened.queries.list(new URLSearchParams()).total).toBe(2);
    expect((await reopened.queries.catalog()).indexedAt).toBe("");
  });

  test("closing after partial progress keeps the indexed recordings and leaves the rest for the next scan", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, fixtureData.record("First") + "\n");
    await writeFile(join(fixtureData.project, "session-b.jsonl"), fixtureData.record("Second", { sessionId: "session-b" }) + "\n");
    const state = join(fixtureData.root, "state");
    const interrupted = await Recorder.open(fixtureData.data, state, { scan: false });
    // The scan fingerprints each file right before it stores the file's row, so
    // closing from the first fingerprint stops the scan after exactly one file.
    const fingerprint = (interrupted as unknown as { fingerprint: (...args: unknown[]) => Promise<string> }).fingerprint.bind(interrupted);
    let closing: Promise<void> | undefined;
    (interrupted as unknown as { fingerprint: unknown }).fingerprint = (...args: unknown[]) => { closing ??= interrupted.close(); return fingerprint(...args); };
    const changed = await interrupted.scan();
    await closing;
    expect(changed).toHaveLength(1);
    const reopened = await Recorder.open(fixtureData.data, state, { scan: false });
    cleanup.push(() => reopened.close());
    const partial = reopened.queries.list(new URLSearchParams());
    expect(partial.total).toBe(1);
    expect(partial.items[0].id).toBe(changed[0]);
    expect(reopened.queries.events(changed[0], new URLSearchParams()).total).toBe(1);
    expect((await reopened.queries.catalog()).indexedAt).toBe("");
    await reopened.scan();
    expect(reopened.queries.list(new URLSearchParams()).total).toBe(2);
    expect((await reopened.queries.catalog()).indexedAt).not.toBe("");
  });

  test("discovers sessions without history, handles CRLF, Unicode, unknown events and no final newline", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, [fixtureData.record("Fix café 🚀"), "malformed", fixtureData.record("recorded", { type: "future-event" })].join("\r\n"));
    const recorder = await fixtureData.open();
    const page = recorder.queries.list(new URLSearchParams());
    expect(page.total).toBe(1);
    expect(page.items[0].title).toBe("Fix café 🚀");
    expect(page.items[0].workspace).toBe("orbit");
    const events = recorder.queries.events(page.items[0].id, new URLSearchParams());
    expect(events.total).toBe(2);
    expect(events.items[1].type).toBe("future-event");
    expect((await recorder.queries.catalog()).warnings).toBe(1);
    await recorder.scan();
    expect(recorder.queries.events(page.items[0].id, new URLSearchParams()).total).toBe(2);
  });

  test("retries incomplete UTF-8 tails without skipping or duplicating records", async () => {
    const fixtureData = await fixture();
    const tail = Buffer.from(fixtureData.record("Résultat 🚀") + "\n");
    const split = tail.indexOf(Buffer.from("🚀")) + 2;
    await writeFile(fixtureData.file, Buffer.concat([Buffer.from(fixtureData.record("Start") + "\n"), tail.subarray(0, split)]));
    const recorder = await fixtureData.open();
    const id = recorder.queries.list(new URLSearchParams()).items[0].id;
    expect(recorder.queries.events(id, new URLSearchParams()).total).toBe(1);
    await appendFile(fixtureData.file, tail.subarray(split));
    await recorder.scan();
    const page = recorder.queries.events(id, new URLSearchParams());
    expect(page.total).toBe(2);
    expect(page.items[1].blocks[0].text).toBe("Résultat 🚀");
    await recorder.scan();
    expect(recorder.queries.events(id, new URLSearchParams()).total).toBe(2);
  });

  test("timeline buckets map filtered records to page offsets on a whole-recording time axis", async () => {
    const fixtureData = await fixture();
    const at = (timestamp: string) => ({ timestamp });
    await writeFile(fixtureData.file, [
      fixtureData.record("Leading note", at("")),
      fixtureData.record("Fix auth", at("2026-09-19T12:00:00Z")),
      fixtureData.record([{ type: "tool_result", tool_use_id: "call-1", content: "retry failed", is_error: true }], at("2026-09-19T12:00:30Z")),
      fixtureData.record("Undated between", at("")),
      fixtureData.record("retry again", at("2026-09-19T12:05:10Z")),
      fixtureData.record("Clock went backwards", at("2026-09-19T11:59:00Z")),
      fixtureData.record("Follow up retry", at("2026-09-20T09:00:00Z")),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const id = recorder.queries.list(new URLSearchParams()).items[0].id;
    const all = recorder.queries.timeline(id, new URLSearchParams({ kind: "all" }));
    expect(all).toEqual({ total: 7, unfilteredTotal: 7, bucketMs: 60_000, buckets: [
      { at: null, all: 1, count: 1, first: 0, last: 0, errors: 0 },
      { at: "2026-09-19T12:00:00.000Z", all: 3, count: 3, first: 1, last: 3, errors: 1 },
      { at: "2026-09-19T12:05:00.000Z", all: 2, count: 2, first: 4, last: 5, errors: 0 },
      { at: "2026-09-20T09:00:00.000Z", all: 1, count: 1, first: 6, last: 6, errors: 0 },
    ] });
    const params = new URLSearchParams({ kind: "all", q: "retry" });
    const matches = recorder.queries.timeline(id, params);
    expect(matches.total).toBe(recorder.queries.events(id, params).total);
    expect(matches.buckets.map(bucket => [bucket.all, bucket.count, bucket.first])).toEqual([[1, 0, null], [3, 1, 0], [2, 1, 1], [1, 1, 2]]);
    for (const bucket of matches.buckets.filter(bucket => bucket.first !== null)) {
      const page = recorder.queries.events(id, new URLSearchParams({ kind: "all", q: "retry", offset: String(bucket.first), limit: "1" }));
      expect(page.items[0].timestamp.slice(0, 16)).toBe(bucket.at!.slice(0, 16));
    }
  });

  test("filtered timeline records keep the bucket the whole recording gives them", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, [
      fixtureData.record("Opening", { timestamp: "2026-09-19T10:00:00Z" }),
      fixtureData.record("needle without a timestamp", { timestamp: "" }),
      fixtureData.record("Later", { timestamp: "2026-09-19T11:00:00Z" }),
      fixtureData.record("needle again", { timestamp: "2026-09-19T11:00:30Z" }),
      fixtureData.record("needle from a clock that stepped back", { timestamp: "2026-09-19T10:30:00Z" }),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const id = recorder.queries.list(new URLSearchParams()).items[0].id;
    const timeline = recorder.queries.timeline(id, new URLSearchParams({ kind: "all", q: "needle" }));
    expect(timeline.buckets).toEqual([
      { at: "2026-09-19T10:00:00.000Z", all: 2, count: 1, first: 0, last: 0, errors: 0 },
      { at: "2026-09-19T11:00:00.000Z", all: 3, count: 2, first: 1, last: 2, errors: 0 },
    ]);
  });

  test("find matches list matching records at their positions under the replay filter", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, [
      fixtureData.record("Opening"),
      fixtureData.record("System needle", { type: "system" }),
      fixtureData.record("Needle in prose"),
      fixtureData.record("Plain"),
      fixtureData.record([{ type: "tool_result", tool_use_id: "call-1", content: "needle failed", is_error: true }]),
      fixtureData.record("another NEEDLE"),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const id = recorder.queries.list(new URLSearchParams()).items[0].id;
    const positions = (values: Record<string, string>) => recorder.queries.matches(id, new URLSearchParams(values)).items.map(item => [item.position, item.sequence]);
    // Conversation leaves out the system record, so later matches sit one position earlier than their sequence.
    expect(positions({ kind: "conversation", find: "needle" })).toEqual([[1, 2], [3, 4], [4, 5]]);
    expect(positions({ kind: "all", find: "needle" })).toEqual([[1, 1], [2, 2], [4, 4], [5, 5]]);
    expect(positions({ kind: "all", errors: "1", find: "needle" })).toEqual([[0, 4]]);
    // With the find term also narrowing the records, the matches are the whole filtered set.
    expect(positions({ kind: "conversation", q: "needle", find: "needle" })).toEqual([[0, 2], [1, 4], [2, 5]]);
    for (const item of recorder.queries.matches(id, new URLSearchParams({ kind: "conversation", find: "needle" })).items) {
      const page = recorder.queries.events(id, new URLSearchParams({ kind: "conversation", offset: String(item.position), limit: "1" }));
      expect(page.items[0].id).toBe(item.id);
    }
    expect(recorder.queries.matches(id, new URLSearchParams({ kind: "all", find: "needle", limit: "2" }))).toMatchObject({ total: 4, limited: true, items: [{ position: 1 }, { position: 2 }] });
    expect(recorder.queries.matches(id, new URLSearchParams({ kind: "all", find: "needle" }))).toMatchObject({ total: 4, limited: false });
    expect(recorder.queries.matches(id, new URLSearchParams({ kind: "all", find: "absent" }))).toEqual({ total: 0, limited: false, items: [] });
    expect(recorder.queries.matches(id, new URLSearchParams({ kind: "all" }))).toEqual({ total: 0, limited: false, items: [] });
  });

  test("summarizes changed and read files under the folders a recording worked in", async () => {
    const fixtureData = await fixture();
    const assistant = (content: unknown[], extra = {}) => fixtureData.record("", { type: "assistant", message: { role: "assistant", content }, ...extra });
    const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input });
    const result = (id: string, is_error = false) => ({ type: "tool_result", tool_use_id: id, content: is_error ? "Permission denied" : "ok", is_error });
    const addDir = (path: string) => `<command-name>/add-dir</command-name>\n            <command-message>add-dir</command-message>\n            <command-args>${path}</command-args>`;
    await writeFile(fixtureData.file, [
      fixtureData.record("Start"),
      assistant([use("edit-1", "Edit", { file_path: "src/app.ts", old_string: "a", new_string: "b" })]),
      fixtureData.record([result("edit-1")]),
      assistant([use("write-1", "Write", { file_path: "C:\\work\\orbit\\src\\new.ts", content: "export {}" }), use("read-1", "Read", { file_path: "C:\\work\\orbit\\README.md" })]),
      fixtureData.record([result("write-1", true), result("read-1")]),
      fixtureData.record(addDir("C:\\work\\shared"), { uuid: "cmd-1" }),
      fixtureData.record("<local-command-stdout>Added \u001b[1mC:\\work\\shared\u001b[22m as a working directory for this session</local-command-stdout>", { uuid: "out-1", parentUuid: "cmd-1" }),
      fixtureData.record(addDir("C:\\work\\orbit\\docs"), { uuid: "cmd-2" }),
      fixtureData.record("<local-command-stdout>\u001b[1mC:\\work\\orbit\\docs\u001b[22m is inside the current working directory \u001b[1mC:\\work\\orbit\u001b[22m</local-command-stdout>", { uuid: "out-2", parentUuid: "cmd-2" }),
      assistant([use("edit-2", "Edit", { file_path: "C:\\work\\shared\\lib.ts", old_string: "a", new_string: "b" })], { cwd: "C:\\work\\shared" }),
      fixtureData.record([result("edit-2")], { cwd: "C:\\work\\shared" }),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const id = recorder.queries.list(new URLSearchParams()).items[0].id;
    const sequence = new Map(recorder.queries.events(id, new URLSearchParams({ kind: "all", limit: "200" })).items.map(event => [event.id, event.sequence]));
    const summary = recorder.queries.summary(id, new URLSearchParams({ kind: "all" }));
    expect(summary.folders.map(folder => [folder.path, folder.working && sequence.get(folder.working.id), folder.added && sequence.get(folder.added.id),
      folder.files.map(file => [file.display, file.changes.map(change => [change.tool, change.error, sequence.get(change.id), change.position])])])).toEqual([
      ["C:\\work\\orbit", 0, null, [["src\\app.ts", [["Edit", false, 1, 1]]], ["src\\new.ts", [["Write", true, 3, 3]]]]],
      ["C:\\work\\shared", 9, 5, [["lib.ts", [["Edit", false, 9, 9]]]]],
    ]);
    expect(summary.read.map(file => [file.display, file.folder, sequence.get(file.id)])).toEqual([["README.md", "C:\\work\\orbit", 3]]);
    expect(summary).toMatchObject({ other: [], changedFiles: 3, readFiles: 1, limited: false });

    // Prompts leave out the tool calls, so their changes have no position; the commands keep theirs among the prompts.
    const prompts = recorder.queries.summary(id, new URLSearchParams({ kind: "prompts" }));
    expect(prompts.folders[0].files[0].changes[0].position).toBeNull();
    expect(prompts.folders[1].added!.position).toBe(1);
    for (const change of recorder.queries.summary(id, new URLSearchParams({ kind: "conversation" })).folders.flatMap(folder => folder.files.flatMap(file => file.changes))) {
      const page = recorder.queries.events(id, new URLSearchParams({ kind: "conversation", offset: String(change.position), limit: "1" }));
      expect(page.items[0].id).toBe(change.id);
    }

    // A growing recording refreshes the cached grouping.
    await appendFile(fixtureData.file, assistant([use("edit-3", "Edit", { file_path: "src/app.ts", old_string: "b", new_string: "c" })]) + "\n");
    await recorder.scan();
    expect(recorder.queries.summary(id, new URLSearchParams({ kind: "all" })).folders[0].files[0].changes.map(change => sequence.get(change.id) ?? "new")).toEqual([1, "new"]);
  });

  test("adds folders only for /add-dir commands Claude Code recorded as added", async () => {
    const fixtureData = await fixture();
    const addDir = (path: string) => `<command-name>/add-dir</command-name>\n<command-message>add-dir</command-message>\n<command-args>${path}</command-args>`;
    const stdout = (text: string) => `<local-command-stdout>${text}</local-command-stdout>`;
    await writeFile(fixtureData.file, [
      fixtureData.record("Start", { uuid: "start" }),
      // A prompt that quotes the command and an assistant reply that quotes an output are conversation, not commands.
      fixtureData.record(`What does ${addDir("C:\\work\\quoted")} print?`, { uuid: "ask" }),
      fixtureData.record("", { type: "assistant", uuid: "reply", parentUuid: "ask", message: { role: "assistant", content: [{ type: "text", text: stdout("Added C:\\work\\quoted as a working directory for this session") }] } }),
      // Newer recordings store local commands as system records.
      { type: "system", subtype: "local_command", uuid: "sys-cmd", content: addDir("C:\\work\\system"), cwd: "C:\\work\\orbit", timestamp: "2026-09-19T12:00:00Z" },
      { type: "system", subtype: "local_command", uuid: "sys-out", parentUuid: "sys-cmd", content: stdout("Added \u001b[1mC:\\work\\system\u001b[22m as a working directory for this session"), cwd: "C:\\work\\orbit", timestamp: "2026-09-19T12:00:00Z" },
      // Without parentUuid links, a command pairs only with the output right after it, never a later command's output.
      fixtureData.record(addDir("C:\\work\\unanswered")),
      fixtureData.record(addDir("C:\\work\\answered")),
      fixtureData.record(stdout("Added C:\\work\\answered as a working directory for this session")),
    ].map(entry => typeof entry === "string" ? entry : JSON.stringify(entry)).join("\n") + "\n");
    const recorder = await fixtureData.open();
    const id = recorder.queries.list(new URLSearchParams()).items[0].id;
    const summary = recorder.queries.summary(id, new URLSearchParams({ kind: "conversation" }));
    expect(summary.folders.map(folder => [folder.path, Boolean(folder.working), Boolean(folder.added)])).toEqual([
      ["C:\\work\\orbit", true, false],
      ["C:\\work\\system", false, true],
      ["C:\\work\\answered", false, true],
    ]);
    // Conversation leaves out system records, so the system command opens in All events.
    expect(summary.folders[1].added!.position).toBeNull();
    const sequence = new Map(recorder.queries.events(id, new URLSearchParams({ kind: "all", limit: "200" })).items.map(event => [event.id, event.sequence]));
    expect(sequence.get(summary.folders[2].added!.id)).toBe(6);
  });

  test("timeline coarsens long recordings without losing records", async () => {
    const fixtureData = await fixture();
    const start = Date.parse("2026-09-19T00:00:00Z");
    await writeFile(fixtureData.file, Array.from({ length: 1600 }, (_, index) => fixtureData.record(`Minute ${index}`, { timestamp: new Date(start + index * 60_000).toISOString() })).join("\n") + "\n");
    const recorder = await fixtureData.open();
    const timeline = recorder.queries.timeline(recorder.queries.list(new URLSearchParams()).items[0].id, new URLSearchParams({ kind: "all" }));
    expect(timeline.bucketMs).toBe(600_000);
    expect(timeline.buckets).toHaveLength(160);
    expect(timeline.buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(1600);
    expect(timeline.buckets.every((bucket, index) => bucket.first === index * 10 && bucket.last === index * 10 + 9)).toBe(true);
  });

  test("shows the tools the user stopped with the errors without counting them as errors", async () => {
    const fixtureData = await fixture();
    const call = (id: string, command: string) => fixtureData.record([{ type: "tool_use", id, name: "Bash", input: { command } }], { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }], model: "claude-sonnet-5-5" } });
    const result = (id: string, content: string, at: string, extra = {}) => fixtureData.record([{ type: "tool_result", tool_use_id: id, content, is_error: true }], { timestamp: at, ...extra });
    const denial = "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
    await writeFile(fixtureData.file, [
      fixtureData.record("clean the install", { timestamp: "2026-10-17T10:00:00Z" }),
      call("toolu_1", "rm -rf node_modules"),
      result("toolu_1", denial, "2026-10-17T10:00:02Z", { toolUseResult: "The user doesn't want to take this action right now." }),
      call("toolu_2", "git push --force"),
      result("toolu_2", "Execution stopped by PreToolUse hook: protected branch", "2026-10-17T10:00:04Z"),
      call("toolu_3", "sleep 600"),
      result("toolu_3", "[Request interrupted by user for tool use]", "2026-10-17T10:00:06Z"),
      call("toolu_4", "bun test"),
      result("toolu_4", "<tool_use_error>Exit code 1\n1 fail</tool_use_error>", "2026-10-17T10:00:08Z"),
    ].join("\n") + "\n");
    await writeFile(join(fixtureData.project, "session-b.jsonl"), [
      fixtureData.record("just a denial", { sessionId: "session-b" }),
      result("toolu_5", denial, "2026-10-17T11:00:00Z", { sessionId: "session-b" }),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const sessions = recorder.queries.list(new URLSearchParams()).items;
    const mixed = sessions.find(session => session.title === "clean the install")!, denied = sessions.find(session => session.title === "just a denial")!;
    // Only the failing test counts; the cancellation, the hook stop, and the interruption are not failures.
    expect([mixed.errorCount, denied.errorCount]).toEqual([1, 0]);
    // They are counted apart, and so are the API errors among the errors, of which there are none here.
    expect([mixed.decisionCount, denied.decisionCount, mixed.apiErrorCount]).toEqual([3, 1, 0]);
    expect(recorder.queries.list(new URLSearchParams({ errors: "1" })).items.map(session => session.title)).toEqual(["clean the install"]);
    expect(recorder.queries.list(new URLSearchParams({ sort: "errors" })).items.map(session => session.title)).toEqual(["clean the install", "just a denial"]);
    expect((await recorder.queries.catalog()).errors).toBe(1);
    // The Errors view keeps every stopped tool beside the failure, each knowing which it is; the error constraint on
    // another view does the same.
    const errors = recorder.queries.events(mixed.id, new URLSearchParams({ kind: "all", errors: "1" }));
    expect(errors.items.map(event => [event.sequence, event.error, event.decision])).toEqual([[2, false, "cancelled"], [4, false, "blocked"], [6, false, "interrupted"], [8, true, null]]);
    expect(recorder.queries.events(mixed.id, new URLSearchParams({ kind: "tool", errors: "1" })).total).toBe(4);
    expect(recorder.queries.events(denied.id, new URLSearchParams({ kind: "all", errors: "1" })).items.map(event => event.decision)).toEqual(["cancelled"]);
    expect(recorder.queries.matches(mixed.id, new URLSearchParams({ kind: "all", errors: "1", find: "user" })).items.map(item => item.sequence)).toEqual([2, 6]);
    // The activity strip's error share counts failures only.
    const timeline = recorder.queries.timeline(mixed.id, new URLSearchParams({ kind: "all" }));
    expect(timeline.buckets.map(bucket => [bucket.count, bucket.errors])).toEqual([[9, 1]]);
    expect(recorder.queries.timeline(mixed.id, new URLSearchParams({ kind: "all", errors: "1" })).buckets.map(bucket => [bucket.count, bucket.errors])).toEqual([[4, 1]]);
    expect(recorder.db.query<{ error: number; decision: number }, [string]>("SELECT sum(error) AS error, sum(decision) AS decision FROM events WHERE session_id=?").get(mixed.id)).toEqual({ error: 1, decision: 3 });
  });

  test("counts API error turns and each stopped tool result apart from the errors, across appended reads", async () => {
    const fixtureData = await fixture();
    const apiError = (at: string) => fixtureData.record([], { type: "assistant", timestamp: at, isApiErrorMessage: true, error: "server_error", apiErrorStatus: 529,
      message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "API Error: 529 Overloaded" }] } });
    const results = (at: string, extra: Record<string, unknown>, ...contents: string[]) =>
      fixtureData.record(contents.map((content, index) => ({ type: "tool_result", tool_use_id: `${at}-${index}`, content, is_error: true })), { timestamp: at, ...extra });
    const cancel = "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
    const lost = "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown.]";
    // Claude Code files every call a shutdown cut short in one record, so two stopped results share it.
    await writeFile(fixtureData.file, [
      fixtureData.record("retry the deploy", { timestamp: "2026-10-17T10:00:00Z" }),
      apiError("2026-10-17T10:00:01Z"),
      results("2026-10-17T10:00:02Z", { toolDenialKind: "interrupted" }, lost, lost),
      results("2026-10-17T10:00:03Z", {}, "1 fail"),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const counts = () => { const session = recorder.queries.list(new URLSearchParams()).items[0]; return [session.errorCount, session.apiErrorCount, session.decisionCount]; };
    expect(counts()).toEqual([2, 1, 2]);
    const firstRow = () => recorder.db.query<{ rowid: number }, []>("SELECT rowid FROM events ORDER BY sequence LIMIT 1").get()!.rowid;
    const before = firstRow();
    // An appended read adds to the stored counts instead of starting them over; a record with a failure and a stopped
    // result counts in both.
    await appendFile(fixtureData.file, [
      apiError("2026-10-17T10:01:00Z"),
      results("2026-10-17T10:01:01Z", {}, cancel),
      results("2026-10-17T10:01:02Z", {}, cancel, "1 fail"),
    ].join("\n") + "\n");
    await recorder.scan();
    expect(counts()).toEqual([4, 2, 4]);
    expect(firstRow()).toBe(before);
  });

  test("indexes tool-only content, supports phrase/exclusion and combined filters", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, [fixtureData.record("Fix auth"), fixtureData.record([
      { type: "tool_use", id: "call-1", name: "Edit", input: { file_path: "src/retry.ts", old_string: "1", new_string: "3" } },
    ], { type: "assistant" }), fixtureData.record([{ type: "tool_result", tool_use_id: "call-1", content: "retryBudget exceeded the default limit", is_error: true }])].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const result = recorder.queries.list(new URLSearchParams({ q: '"default limit" retryBudget', errors: "1", edits: "1", tool: "Edit" }));
    expect(result.total).toBe(1);
    expect(result.items[0].matchEventId).toBeTruthy();
    expect(recorder.queries.list(new URLSearchParams({ q: "retryBudget -exceeded" })).total).toBe(0);
    expect(recorder.queries.list(new URLSearchParams({ q: "-missing" })).total).toBe(1);
    expect(recorder.queries.list(new URLSearchParams({ q: '" OR * "; DROP TABLE sessions;' })).total).toBe(0);
    expect(recorder.queries.list(new URLSearchParams()).total).toBe(1);
  });

  test("builds search snippets from recorded content instead of the index serialization", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, [
      fixtureData.record("Make sign-in calmer"),
      fixtureData.record([{ type: "tool_use", id: "call-7", name: "Bash", input: { command: "bun test auth" } }], { type: "assistant" }),
      fixtureData.record([{ type: "tool_result", tool_use_id: "call-7", content: "12 checks passed and retryBudget stayed inside the configured ceiling" }]),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const snippet = recorder.queries.list(new URLSearchParams({ q: "retryBudget" })).items[0].snippet!;
    expect(snippet.startsWith("type:")).toBe(false);
    expect(snippet).not.toContain("tool_use_id");
    expect(snippet).toContain("retryBudget");
    expect(snippet).toContain("12 checks passed and retryBudget stayed inside the configured ceiling");
  });

  test("keeps prose snippets for punctuated terms the index tokenises apart", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, [
      fixtureData.record("Tighten the copy"),
      fixtureData.record([{ type: "tool_use", id: "call-3", name: "Read", input: { file_path: "src/auth.ts" } }], { type: "assistant" }),
      fixtureData.record([{ type: "tool_result", tool_use_id: "call-3", content: "The sign in screen still asks for the workspace twice" }]),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const snippet = recorder.queries.list(new URLSearchParams({ q: "sign-in" })).items[0].snippet!;
    expect(snippet.startsWith("type:")).toBe(false);
    expect(snippet).not.toContain("tool_use_id");
    expect(snippet).toContain("The sign in screen still asks for the workspace twice");
  });

  test("reports each search match's record kind so replay opens on a view that contains it", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, [
      fixtureData.record("Plan the lanternfish rollout"),
      fixtureData.record([{ type: "thinking", thinking: "Weigh the duskwillow option first", signature: "synthetic" }], { type: "assistant" }),
      fixtureData.record([{ type: "tool_use", id: "call-9", name: "Bash", input: { command: "bun test quillfeather" } }], { type: "assistant" }),
      fixtureData.record([{ type: "tool_result", tool_use_id: "call-9", content: "glimmerstone check passed" }]),
      fixtureData.record("marrowbell hook output", { type: "system" }),
      fixtureData.record("Rollout planned", { type: "assistant" }),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const expected = {
      lanternfish: ["message", "user", "conversation"],
      duskwillow: ["thinking", "assistant", "conversation"],
      quillfeather: ["tool", "assistant", "conversation"],
      glimmerstone: ["tool", "user", "all"],
      marrowbell: ["system", "system", "all"],
    } as const;
    for (const [term, [category, role, kind]] of Object.entries(expected)) {
      const hit = recorder.queries.list(new URLSearchParams({ q: term })).items[0];
      expect(hit.matchCategory).toBe(category);
      expect(hit.matchRole).toBe(role);
      expect(matchReplayKind(hit)).toBe(kind);
      const page = recorder.queries.events(hit.id, new URLSearchParams({ kind, anchor: hit.matchEventId!, context: "1" }));
      expect(page.items.map(event => event.id)).toContain(hit.matchEventId!);
    }
    expect(recorder.queries.list(new URLSearchParams()).items[0].matchCategory).toBeUndefined();
  });

  test("reconciles truncation, same-size replacements and deletion", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, fixtureData.record("old") + "\n");
    const recorder = await fixtureData.open();
    const id = recorder.queries.list(new URLSearchParams()).items[0].id;
    await writeFile(fixtureData.file, fixtureData.record("new") + "\n");
    await utimes(fixtureData.file, new Date(), new Date(Date.now() + 1000));
    await recorder.scan();
    expect(recorder.queries.getSession(id)?.title).toBe("new");
    expect(recorder.queries.list(new URLSearchParams({ q: "old" })).total).toBe(0);
    await writeFile(fixtureData.file, "");
    await recorder.scan();
    expect(recorder.queries.events(id, new URLSearchParams()).total).toBe(0);
    await rm(fixtureData.file);
    await recorder.scan();
    expect(recorder.queries.list(new URLSearchParams()).total).toBe(0);
  });

  test("keeps a recording's id, bookmark, and cursor when Claude Code moves it to another project folder", async () => {
    const fixtureData = await fixture();
    const worktreeCwd = "C:\\work\\orbit\\.claude\\worktrees\\feature";
    const relocated = (cwd: string) => JSON.stringify({ type: "relocated", sessionId: "session-a", relocatedCwd: cwd });
    await writeFile(fixtureData.file, fixtureData.record("Start in the repository") + "\n" + fixtureData.record("Reply", { type: "assistant", message: { role: "assistant", content: "Working" } }) + "\n");
    await mkdir(join(fixtureData.project, "session-a", "subagents"), { recursive: true });
    await writeFile(join(fixtureData.project, "session-a", "subagents", "agent-a1.jsonl"), fixtureData.record("Agent task", { agentId: "a1" }) + "\n");
    const recorder = await fixtureData.open();
    const session = recorder.queries.list(new URLSearchParams()).items[0];
    const agent = recorder.queries.subagents(session.id)[0];
    recorder.queries.bookmark(session.id, true);
    // A re-index rewrites every event of a recording, so a marked column shows whether the stored records survived.
    recorder.db.query("UPDATE events SET cwd='/synthetic/kept' WHERE session_id=?").run(session.id);
    const kept = () => recorder.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE session_id=? AND cwd='/synthetic/kept'").get(session.id)!.n;
    const rows = () => recorder.db.query<{ n: number }, []>("SELECT count(*) AS n FROM sessions").get()!.n;
    const worktree = join(fixtureData.data, "projects", "test-project--claude-worktrees-feature");
    await mkdir(worktree);
    await rename(fixtureData.file, join(worktree, "session-a.jsonl"));
    await rename(join(fixtureData.project, "session-a"), join(worktree, "session-a"));
    await appendFile(join(worktree, "session-a.jsonl"), relocated(worktreeCwd) + "\n" + fixtureData.record("Continue in the worktree", { cwd: worktreeCwd }) + "\n");
    await recorder.scan();
    expect(rows()).toBe(2);
    expect(recorder.queries.list(new URLSearchParams()).items.map(item => item.id)).toEqual([session.id]);
    expect(recorder.queries.getSession(session.id)).toMatchObject({ bookmarked: true, eventCount: 4, source: join("projects", "test-project--claude-worktrees-feature", "session-a.jsonl") });
    expect(kept()).toBe(2);
    const events = recorder.queries.events(session.id, new URLSearchParams("kind=all")).items;
    expect(events.map(event => event.cwd)).toEqual(["C:\\work\\orbit", "C:\\work\\orbit", worktreeCwd, worktreeCwd]);
    expect(events[2].type).toBe("relocated");
    expect(recorder.queries.subagents(session.id).map(item => item.id)).toEqual([agent.id]);
    expect((await recorder.queries.catalog()).bookmarked).toBe(1);
    await rename(join(worktree, "session-a.jsonl"), fixtureData.file);
    await rename(join(worktree, "session-a"), join(fixtureData.project, "session-a"));
    await appendFile(fixtureData.file, relocated("C:\\work\\orbit") + "\n");
    await recorder.scan();
    expect(rows()).toBe(2);
    expect(recorder.queries.getSession(session.id)).toMatchObject({ bookmarked: true, eventCount: 5, source: join("projects", "test-project", "session-a.jsonl") });
    expect(kept()).toBe(2);
    expect(recorder.queries.subagents(session.id).map(item => item.id)).toEqual([agent.id]);
    // A walk that could not read every directory still follows a move once the old path is confirmed gone, so a
    // locked folder elsewhere does not split a worktree session in two, and still keeps a recording whose file is
    // confirmed gone, since that is read from the file's own path and not from the walk.
    await writeFile(join(fixtureData.project, "session-b.jsonl"), fixtureData.record("Another session", { sessionId: "session-b" }) + "\n");
    await mkdir(join(fixtureData.data, "projects", "test-locked"));
    await recorder.scan();
    expect(rows()).toBe(3);
    await rm(join(fixtureData.project, "session-b.jsonl"));
    await rename(fixtureData.file, join(worktree, "session-a.jsonl"));
    await rename(join(fixtureData.project, "session-a"), join(worktree, "session-a"));
    const fs = await import("node:fs/promises");
    const readDirectory = fs.readdir;
    const failing = spyOn(fs, "readdir").mockImplementation(((path: string, options: unknown) => path.endsWith("test-locked")
      ? Promise.reject(Object.assign(new Error("locked"), { code: "EACCES" })) : readDirectory(path, options as never)) as typeof fs.readdir);
    try { await recorder.scan(); } finally { failing.mockRestore(); }
    expect(rows()).toBe(3);
    expect(recorder.queries.getSession(session.id)).toMatchObject({ bookmarked: true, eventCount: 5, source: join("projects", "test-project--claude-worktrees-feature", "session-a.jsonl") });
    expect(kept()).toBe(2);
    const other = () => recorder.queries.list(new URLSearchParams({ q: "Another" })).items[0];
    expect(other().missingSince).not.toBe("");
    expect(recorder.queries.getSession(session.id)?.missingSince).toBe("");
    await recorder.scan();
    expect(rows()).toBe(3);
    expect(other()).toMatchObject({ title: "Another session", eventCount: 1 });
  });

  test("gives a moved recording the row whose prefix it still matches when two deleted copies shared its path", async () => {
    const fixtureData = await fixture();
    const second = join(fixtureData.data, "projects", "test-clone");
    await mkdir(second);
    await writeFile(fixtureData.file, fixtureData.record("Main session with a prefix long enough to fingerprint " + "a".repeat(300)) + "\n");
    await writeFile(join(second, "session-a.jsonl"), fixtureData.record("Clone session with a prefix long enough to fingerprint " + "b".repeat(300)) + "\n");
    const recorder = await fixtureData.open();
    const clone = recorder.queries.list(new URLSearchParams({ q: "Clone" })).items[0];
    recorder.queries.bookmark(clone.id, true);
    const third = join(fixtureData.data, "projects", "test-moved");
    await mkdir(third);
    await rename(join(second, "session-a.jsonl"), join(third, "session-a.jsonl"));
    await rm(fixtureData.file);
    await recorder.scan();
    const main = recorder.queries.list(new URLSearchParams({ q: "Main" })).items[0];
    expect(recorder.queries.list(new URLSearchParams()).total).toBe(2);
    expect(recorder.queries.getSession(clone.id)).toMatchObject({ bookmarked: true, title: expect.stringContaining("Clone session"), missingSince: "", source: join("projects", "test-moved", "session-a.jsonl") });
    // The copy that was deleted, not moved, is kept at its own path.
    expect(main).toMatchObject({ title: expect.stringContaining("Main session"), source: join("projects", "test-project", "session-a.jsonl") });
    expect(main.missingSince).not.toBe("");
  });

  test("indexes a file afresh when the deleted copies that shared its path match none of its content", async () => {
    const fixtureData = await fixture();
    const second = join(fixtureData.data, "projects", "test-clone");
    await mkdir(second);
    await writeFile(fixtureData.file, fixtureData.record("Main session with a prefix long enough to fingerprint " + "a".repeat(300)) + "\n");
    await writeFile(join(second, "session-a.jsonl"), fixtureData.record("Clone session with a prefix long enough to fingerprint " + "b".repeat(300)) + "\n");
    const recorder = await fixtureData.open();
    const copies = recorder.queries.list(new URLSearchParams()).items.map(item => item.id);
    expect(copies).toHaveLength(2);
    for (const id of copies) recorder.queries.bookmark(id, true);
    const third = join(fixtureData.data, "projects", "test-other");
    await mkdir(third);
    await writeFile(join(third, "session-a.jsonl"), fixtureData.record("Unrelated session with a prefix long enough to fingerprint " + "c".repeat(300)) + "\n");
    await rm(fixtureData.file);
    await rm(join(second, "session-a.jsonl"));
    await recorder.scan();
    const items = recorder.queries.list(new URLSearchParams()).items;
    const session = items.find(item => !copies.includes(item.id))!;
    expect(items).toHaveLength(3);
    expect(session).toMatchObject({ bookmarked: false, missingSince: "", title: expect.stringContaining("Unrelated session") });
    // Neither deleted copy is the new file, so both are kept as they were, bookmarks included.
    for (const id of copies) expect(recorder.queries.getSession(id)).toMatchObject({ bookmarked: true, eventCount: 1, missingSince: expect.stringMatching(/^\d{4}-/) });
    expect((await recorder.queries.catalog())).toMatchObject({ bookmarked: 2, keptRecordings: 2 });
  });

  test("groups cloned folders reversibly, retaining cwd and distinct identical session IDs", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, fixtureData.record("Main session") + "\n");
    const second = join(fixtureData.data, "projects", "test-clone");
    await mkdir(second);
    await writeFile(join(second, "session-a.jsonl"), fixtureData.record("Worktree session", { cwd: "C:\\work\\orbit-feature" }) + "\n");
    const recorder = await fixtureData.open();
    const sessions = recorder.queries.list(new URLSearchParams()).items;
    expect(sessions[0].id).not.toBe(sessions[1].id);
    const group = recorder.queries.saveGroup({ name: "Orbit together", paths: sessions.map(session => session.cwd) });
    expect(recorder.queries.list(new URLSearchParams({ workspace: group.id })).total).toBe(2);
    expect(recorder.queries.list(new URLSearchParams({ workspace: group.id, cwd: sessions[0].cwd })).total).toBe(1);
    recorder.queries.bookmark(sessions[0].id, true);
    expect(recorder.queries.list(new URLSearchParams({ bookmarked: "1" })).total).toBe(1);
    expect(() => recorder.queries.saveGroup({ name: "Conflict", paths: sessions.map(session => session.cwd) })).toThrow();
    recorder.queries.deleteGroup(group.id);
    expect((await recorder.queries.catalog()).workspaces.length).toBe(2);
    expect(recorder.queries.getSession(sessions[0].id)?.cwd).toBe(sessions[0].cwd);
  });

  test("re-creates an ungrouped group under its original id, as Undo does", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, fixtureData.record("Main session") + "\n");
    const second = join(fixtureData.data, "projects", "test-clone");
    await mkdir(second);
    await writeFile(join(second, "session-a.jsonl"), fixtureData.record("Worktree session", { cwd: "C:\\work\\orbit-feature" }) + "\n");
    const recorder = await fixtureData.open();
    const paths = recorder.queries.list(new URLSearchParams()).items.map(session => session.cwd);
    const group = recorder.queries.saveGroup({ name: "Orbit together", paths });
    recorder.queries.deleteGroup(group.id);
    expect(recorder.queries.groups()).toEqual([]);
    expect(recorder.queries.saveGroup({ id: group.id, name: group.name, paths: group.paths })).toEqual(group);
    expect(recorder.queries.groups()).toEqual([{ ...group, paths: [...group.paths].sort() }]);
    expect(recorder.queries.list(new URLSearchParams({ workspace: group.id })).total).toBe(2);
    recorder.queries.deleteGroup(group.id);
    recorder.queries.saveGroup({ name: "Taken", paths });
    expect(() => recorder.queries.saveGroup({ id: group.id, name: group.name, paths: group.paths })).toThrow("already belongs to another group");
  });

  test("refuses state inside the source directory", async () => {
    const fixtureData = await fixture();
    await expect(Recorder.open(fixtureData.data, join(fixtureData.data, "cache"))).rejects.toThrow("outside");
  });

  test.skipIf(process.platform !== "win32")("compares state containment case-insensitively on Windows", async () => {
    const fixtureData = await fixture();
    await expect(Recorder.open(fixtureData.data, join(fixtureData.data.toUpperCase(), "cache"))).rejects.toThrow("outside");
  });

  test("hides subagents by default and includes them only when requested", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, fixtureData.record("Main recording") + "\n");
    await writeFile(join(fixtureData.project, "agent-worker.jsonl"), fixtureData.record("Delegated work") + "\n");
    const recorder = await fixtureData.open();
    expect(recorder.queries.list(new URLSearchParams()).total).toBe(1);
    expect(recorder.queries.list(new URLSearchParams({ agents: "1" })).total).toBe(2);
    expect(recorder.queries.list(new URLSearchParams({ agents: "only" })).total).toBe(1);
    expect(recorder.queries.list(new URLSearchParams({ agents: "0" })).total).toBe(1);
    expect(recorder.queries.list(new URLSearchParams({ q: "Delegated" })).total).toBe(0);
    expect(recorder.queries.list(new URLSearchParams({ q: "Delegated", agents: "1" })).items[0].isAgent).toBe(true);
  });

  test("links nested and legacy subagents without matching unrelated projects or parents", async () => {
    const setup = await fixture();
    await writeFile(setup.file, setup.record("Main recording") + "\n");
    const nested = join(setup.project, "session-a", "subagents");
    const unrelated = join(setup.project, "session-other", "subagents");
    const otherProject = join(setup.data, "projects", "other-project");
    for (const folder of [nested, unrelated, otherProject]) await mkdir(folder, { recursive: true });
    await writeFile(join(nested, "agent-nested.jsonl"), setup.record("Nested task", { sessionId: "own-agent-id", cwd: "C:\\work\\isolated-agent" }) + "\n");
    await writeFile(join(setup.project, "agent-legacy.jsonl"), setup.record("Legacy task") + "\n");
    await writeFile(join(unrelated, "agent-unrelated.jsonl"), setup.record("Different parent") + "\n");
    await writeFile(join(otherProject, "agent-copy.jsonl"), setup.record("Different project") + "\n");
    const recorder = await setup.open();
    const parent = recorder.queries.list(new URLSearchParams()).items[0];
    const children = recorder.queries.subagents(parent.id);
    expect(children.map(agent => agent.title).sort()).toEqual(["Legacy task", "Nested task"]);
    expect(recorder.queries.subagents(children[0].id)).toEqual([]);
    expect(recorder.queries.subagents("missing")).toEqual([]);
    expect(recorder.queries.getSession(children[0].id)?.isAgent).toBe(true);
    recorder.queries.bookmark(children[0].id, true);
    const catalog = await recorder.queries.catalog();
    expect(catalog.mainSessions).toBe(1);
    expect(catalog.mainBookmarked).toBe(0);
    expect(catalog.workspaces.find(workspace => workspace.id === "C:\\work\\isolated-agent")?.mainCount).toBe(0);
    const group = recorder.queries.saveGroup({ name: "With agent worktree", paths: [parent.cwd, "C:\\work\\isolated-agent"] });
    expect((await recorder.queries.catalog()).workspaces.find(workspace => workspace.id === group.id)).toMatchObject({ count: 5, mainCount: 1 });
    expect(recorder.queries.list(new URLSearchParams({ workspace: group.id })).total).toBe(1);
    expect(recorder.queries.list(new URLSearchParams({ workspace: group.id, agents: "1" })).total).toBe(5);
  });

  test("uses recorded session IDs and generated titles, not injected context", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, [
      fixtureData.record("Internal skill instructions", { isMeta: true }),
      fixtureData.record("Real user intent", { sessionId: "actual-session-id" }),
      JSON.stringify({ type: "ai-title", aiTitle: "Generated session title", sessionId: "actual-session-id" }),
      "", "",
    ].join("\n"));
    const recorder = await fixtureData.open();
    const session = recorder.queries.list(new URLSearchParams()).items[0];
    expect(session.title).toBe("Generated session title");
    expect(session.sessionId).toBe("actual-session-id");
    expect(session.messageCount).toBe(1);
    expect((await recorder.queries.catalog()).warnings).toBe(0);
    expect(recorder.queries.events(session.id, new URLSearchParams({ kind: "conversation" })).total).toBe(1);
  });

  test("indexes legitimate data fields and pairs results outside the visible page", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, [
      fixtureData.record([{ type: "tool_use", name: "Custom", id: "call", input: { data: "payloadNeedle" } }], { type: "assistant" }),
      fixtureData.record("Another event"),
      fixtureData.record([{ type: "tool_result", tool_use_id: "call", content: "Finished" }]),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const session = recorder.queries.list(new URLSearchParams({ q: "payloadNeedle" })).items[0];
    expect(session).toBeDefined();
    expect(recorder.queries.events(session.id, new URLSearchParams({ limit: "1" })).items).toHaveLength(1);
    expect(recorder.queries.results(session.id, ["call"]).call.content).toBe("Finished");
    const plan = recorder.db.query<{ detail: string }, []>("EXPLAIN QUERY PLAN SELECT rowid FROM tool_results WHERE event_row=1").all();
    expect(plan.some(row => row.detail.includes("tool_results_event"))).toBe(true);
  });

  test("names the call behind a result with only its bounded text inputs", async () => {
    const fixtureData = await fixture();
    const written = "x".repeat(5000);
    await writeFile(fixtureData.file, [
      fixtureData.record([
        { type: "text", text: "Running the probe" },
        { type: "tool_use", name: "Bash", id: "probe", input: { command: "bun run probe --synthetic", timeout: 5000 } },
        { type: "tool_use", name: "Write", id: "write", input: { file_path: "src/out.ts", content: written, options: { mode: "create" } } },
        { type: "tool_use", name: "Form", id: "wide", input: Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`field${index}`, `value ${index}`])) },
      ], { type: "assistant" }),
      fixtureData.record([
        { type: "tool_result", tool_use_id: "probe", content: "Synthetic probe timed out", is_error: true },
        { type: "tool_result", tool_use_id: "write", content: "Written" },
        { type: "tool_result", tool_use_id: "wide", content: "Submitted" },
      ]),
      fixtureData.record([{ type: "tool_result", tool_use_id: "unrecorded", content: "Orphaned output" }]),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const session = recorder.queries.list(new URLSearchParams()).items[0];
    expect(recorder.queries.events(session.id, new URLSearchParams({ kind: "all", errors: "1" })).items.map(event => event.sequence)).toEqual([1]);
    const calls = recorder.queries.calls(session.id, ["probe", "write", "wide", "unrecorded", "probe"]);
    expect(Object.keys(calls).sort()).toEqual(["probe", "wide", "write"]);
    expect(Object.keys(calls.wide.input!)).toEqual(Array.from({ length: 32 }, (_, index) => `field${index}`));
    expect(calls.probe).toEqual({ type: "tool_use", id: "probe", name: "Bash", input: { command: "bun run probe --synthetic" } });
    expect(calls.write.name).toBe("Write");
    expect(calls.write.input!.file_path).toBe("src/out.ts");
    expect((calls.write.input!.content as string).length).toBe(2000);
    expect((calls.write.input!.content as string).endsWith("…")).toBe(true);
    expect(calls.write.input!.options).toBeUndefined();
    expect(recorder.queries.calls(session.id, [])).toEqual({});
  });

  test("recovers an interrupted import from stored records without duplicates", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, fixtureData.record("Recorded once") + "\n");
    const first = await fixtureData.open();
    const session = first.queries.list(new URLSearchParams()).items[0];
    first.db.query("UPDATE sessions SET events=0, cursor=0 WHERE id=?").run(session.id);
    await first.close();
    const recovered = await fixtureData.open();
    expect(recovered.queries.getSession(session.id)?.eventCount).toBe(1);
    expect(recovered.queries.events(session.id, new URLSearchParams()).total).toBe(1);
  });

  test("reindexes a larger replacement that shares the old prefix", async () => {
    const fixtureData = await fixture();
    const beginning = fixtureData.record("Unchanged prefix " + "a".repeat(350)) + "\n";
    await writeFile(fixtureData.file, beginning + fixtureData.record("RemoveThisRecord") + "\n");
    const recorder = await fixtureData.open();
    await writeFile(fixtureData.file, beginning + fixtureData.record("Replacement record with a significantly longer body") + "\n");
    await recorder.scan();
    expect(recorder.queries.list(new URLSearchParams({ q: "RemoveThisRecord" })).total).toBe(0);
    expect(recorder.queries.list(new URLSearchParams({ q: "Replacement" })).total).toBe(1);
    expect(recorder.queries.list(new URLSearchParams()).items[0].eventCount).toBe(2);
  });

  test("resolves evidence-backed nested session families without crossing projects", async () => {
    const fixtureData = await fixture();
    const root = fixtureData.file;
    const agents = join(fixtureData.project, "session-a", "subagents");
    const otherAgents = join(fixtureData.root, "claude", "projects", "other", "session-a", "subagents");
    const orphanAgents = join(fixtureData.project, "orphan", "subagents");
    await mkdir(agents, { recursive: true });
    await mkdir(otherAgents, { recursive: true });
    await mkdir(orphanAgents, { recursive: true });
    const event = (sessionId: string, content: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ type: "assistant", cwd: "C:\\work\\orbit", timestamp: "2026-09-19T12:00:00Z", sessionId, message: { role: "assistant", content }, ...extra });
    await writeFile(root, [
      event("root", [{ type: "tool_use", id: "launch-child", name: "Agent", input: { description: "Research implementation" } }]),
      event("root", [{ type: "tool_result", tool_use_id: "launch-child", content: "agent_id: child-123" }]),
      event("root", [{ type: "tool_use", id: "unknown-launch", name: "Agent", input: { description: "No indexed child" } }]),
      event("root", [{ type: "tool_result", tool_use_id: "unknown-launch", content: "agentId: missing-child" }]),
    ].join("\n") + "\n");
    await writeFile(join(agents, "agent-child-123.jsonl"), [
      event("child", "Child title", { type: "user" }),
      event("child", [{ type: "tool_use", id: "launch-grandchild", name: "task", input: { description: "Validate nested work" } }]),
      event("child", [{ type: "tool_result", tool_use_id: "launch-grandchild", content: "done" }], { toolUseResult: { agentId: "grand-456" } }),
    ].join("\n") + "\n");
    await writeFile(join(agents, "agent-grand-456.jsonl"), event("grand", "Grandchild title", { type: "user" }) + "\n");
    await writeFile(join(agents, "agent-unlinked.jsonl"), event("unlinked", "Unlinked title", { type: "user" }) + "\n");
    await writeFile(join(fixtureData.project, "agent-legacy.jsonl"), event("root", "Legacy title", { type: "user" }) + "\n");
    await writeFile(join(otherAgents, "agent-cross.jsonl"), event("cross", "Cross project", { type: "user" }) + "\n");
    await writeFile(join(orphanAgents, "agent-orphan.jsonl"), event("orphan", "Orphan title", { type: "user" }) + "\n");
    const recorder = await fixtureData.open();
    const sessions = recorder.queries.list(new URLSearchParams({ agents: "1", limit: "50" })).items;
    const byTitle = new Map(sessions.map(session => [session.title, session]));
    const family = recorder.queries.family(recorder.queries.list(new URLSearchParams()).items.find(session => session.title.startsWith("Session root"))!.id);
    const child = byTitle.get("Child title")!, grandchild = byTitle.get("Grandchild title")!, legacy = byTitle.get("Legacy title")!, unlinked = byTitle.get("Unlinked title")!;
    expect(family.rootId).toBe(family.members[0].session.id);
    expect(family.launches).toEqual({ "launch-child": child.id });
    expect(family.members.map(member => member.session.id)).toContain(child.id);
    expect(family.members.map(member => member.session.id)).toContain(grandchild.id);
    expect(family.members.map(member => member.session.id)).toContain(legacy.id);
    expect(family.members.map(member => member.session.id)).toContain(unlinked.id);
    expect(family.members.map(member => member.session.title)).not.toContain("Cross project");
    expect(family.members.find(member => member.session.id === child.id)).toMatchObject({ parentId: family.rootId, spawnToolId: "launch-child", label: "Research implementation", depth: 1 });
    expect(family.members.find(member => member.session.id === grandchild.id)).toMatchObject({ parentId: child.id, spawnToolId: "launch-grandchild", label: "Validate nested work", depth: 2 });
    expect(family.members.find(member => member.session.id === legacy.id)).toMatchObject({ parentId: null, spawnToolId: null, depth: null });
    expect(family.members.find(member => member.session.id === unlinked.id)).toMatchObject({ parentId: null, spawnToolId: null, depth: null });
    expect(recorder.queries.family(child.id).launches).toEqual({ "launch-grandchild": grandchild.id });
    const orphan = byTitle.get("Orphan title")!;
    expect(recorder.queries.family(orphan.id)).toMatchObject({ rootId: null, launches: {}, members: [{ session: { id: orphan.id }, parentId: null, spawnEventId: null, spawnToolId: null, depth: null }] });
  });

  test("refreshes family launches from newly indexed exact tool results", async () => {
    const fixtureData = await fixture();
    const agents = join(fixtureData.project, "session-a", "subagents");
    await mkdir(agents, { recursive: true });
    const event = (content: unknown) => fixtureData.record(content, { type: "assistant" });
    await writeFile(fixtureData.file, event([{ type: "tool_use", id: "launch", name: "Agent", input: { description: "Refresh child" } }]) + "\n");
    await writeFile(join(agents, "agent-refresh.jsonl"), fixtureData.record("Refresh child", { type: "user", sessionId: "refresh" }) + "\n");
    const recorder = await fixtureData.open();
    const root = recorder.queries.list(new URLSearchParams()).items.find(session => !session.isAgent)!;
    expect(recorder.queries.family(root.id).launches).toEqual({});
    await appendFile(fixtureData.file, event([{ type: "tool_result", tool_use_id: "launch", content: "agentId: refresh" }]) + "\n");
    await recorder.scan();
    const child = recorder.queries.list(new URLSearchParams({ agents: "1" })).items[0];
    expect(recorder.queries.family(root.id).launches).toEqual({ launch: child.id });
  });

  test("requires a single exact launch identifier before linking or exposing navigation", async () => {
    const fixtureData = await fixture();
    const agents = join(fixtureData.project, "session-a", "subagents");
    await mkdir(agents, { recursive: true });
    const event = (content: unknown) => fixtureData.record(content, { type: "assistant" });
    const launch = (id: string, result: string) => [
      event([{ type: "tool_use", id, name: "Agent", input: { description: id } }]),
      event([{ type: "tool_result", tool_use_id: id, content: result }]),
    ];
    await writeFile(fixtureData.file, [
      ...launch("inline", "Inline prose mentions agent_id: inline-child but is not metadata."),
      ...launch("conflict", "agent_id: conflict-child\nagentId: unknown-child"),
      ...launch("repeat-one", "agent_id: repeated-child"),
      ...launch("repeat-two", "agent_id: repeated-child"),
    ].join("\n") + "\n");
    for (const name of ["inline-child", "conflict-child", "repeated-child"]) {
      await writeFile(join(agents, `agent-${name}.jsonl`), fixtureData.record(name, { type: "user", sessionId: name }) + "\n");
    }
    const recorder = await fixtureData.open();
    const root = recorder.queries.list(new URLSearchParams()).items.find(session => !session.isAgent)!;
    const family = recorder.queries.family(root.id);
    expect(family.launches).toEqual({});
    for (const member of family.members.filter(member => member.session.isAgent)) {
      expect(member).toMatchObject({ parentId: null, spawnEventId: null, spawnToolId: null, depth: null });
    }
  });

  test("limits large families while retaining the requested descendant", async () => {
    const fixtureData = await fixture();
    await writeFile(fixtureData.file, fixtureData.record("Root") + "\n");
    const recorder = await fixtureData.open();
    const root = recorder.queries.list(new URLSearchParams()).items.find(session => !session.isAgent)!;
    const agents = join(fixtureData.project, "session-a", "subagents");
    let requestedId = "";
    for (let index = 0; index <= 500; index++) {
      const id = (1000 + index).toString(16).padStart(24, "0");
      recorder.db.query("INSERT INTO sessions(id,session_id,source,cwd,title,started,updated,agent) VALUES (?,?,?,?,?,?,?,1)")
        .run(id, `limit-${index}`, join(agents, `agent-limit-${index}.jsonl`), "C:\\work\\orbit", `Limited ${index}`, "2026-09-19T12:00:00Z", "2026-09-19T12:00:00Z");
      if (index === 500) requestedId = id;
    }
    const family = recorder.queries.family(requestedId);
    expect(family).toMatchObject({ rootId: root.id, limited: true });
    expect(family.members).toHaveLength(501);
    expect(family.launches).toEqual({});
    expect(family.members.find(member => member.session.id === requestedId)).toMatchObject({ parentId: null, depth: null });
  });

  test("matches structured launch metadata and annotated marker lines without using the event owner", async () => {
    const fixtureData = await fixture();
    const agents = join(fixtureData.project, "session-a", "subagents");
    await mkdir(agents, { recursive: true });
    const launch = (id: string, content: unknown, metadata = {}) => [
      fixtureData.record([{ type: "tool_use", id, name: "Agent", input: { description: id } }], { type: "assistant" }),
      fixtureData.record([{ type: "tool_result", tool_use_id: id, content }], metadata),
    ];
    await writeFile(fixtureData.file, [
      ...launch("structured", "agentId: structured-child (synthetic continuation annotation)", { toolUseResult: { agentId: "structured-child" } }),
      ...launch("text-fallback", [{ type: "text", text: "Synthetic completion" }, { type: "text", text: "agent_id: text-child (synthetic continuation annotation)" }]),
      ...launch("owner-only", "Synthetic completion without launch metadata", { agentId: "owner-child" }),
      ...launch("conflicting", "agentId: other-child (synthetic continuation annotation)", { toolUseResult: { agentId: "conflict-child" } }),
      ...launch("prose", "agentId: prose-child mentioned in prose, not a metadata annotation"),
    ].join("\n") + "\n");
    for (const name of ["structured-child", "text-child", "owner-child", "conflict-child", "other-child", "prose-child"]) {
      await writeFile(join(agents, `agent-${name}.jsonl`), fixtureData.record(name, { sessionId: name }) + "\n");
    }
    const recorder = await fixtureData.open();
    const root = recorder.queries.list(new URLSearchParams()).items[0];
    const family = recorder.queries.family(root.id);
    const childId = (title: string) => family.members.find(member => member.session.title === title)!.session.id;
    expect(family.launches).toEqual({ structured: childId("structured-child"), "text-fallback": childId("text-child") });
    for (const title of ["owner-child", "conflict-child", "other-child", "prose-child"]) {
      expect(family.members.find(member => member.session.title === title)).toMatchObject({ parentId: null, spawnToolId: null });
    }
  });

  test("large families retain exact root launch targets beyond the initial member window", async () => {
    const fixtureData = await fixture();
    const launch = (id: string, agentId: string) => [
      fixtureData.record([{ type: "tool_use", id, name: "Agent", input: { description: id } }], { type: "assistant" }),
      fixtureData.record([{ type: "tool_result", tool_use_id: id, content: `agentId: ${agentId}` }]),
    ];
    await writeFile(fixtureData.file, [
      ...launch("inside", "limit-0"), ...launch("outside", "late-child"),
      ...launch("repeated-one", "limit-1"), ...launch("repeated-two", "limit-1"),
      ...launch("duplicate", "limit-2"), ...launch("cross-project", "foreign-child"),
      ...launch("missing", "missing-child"),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const root = recorder.queries.list(new URLSearchParams()).items[0];
    const agents = join(fixtureData.project, "session-a", "subagents");
    const insert = recorder.db.query("INSERT INTO sessions(id,session_id,source,cwd,title,started,updated,agent) VALUES (?,?,?,?,?,?,?,1)");
    for (let index = 0; index <= 500; index++) {
      insert.run((1000 + index).toString(16).padStart(24, "0"), `limit-${index}`, join(agents, `agent-limit-${index}.jsonl`), "C:\\work\\orbit", `Limited ${index}`, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    }
    const lateId = "f".repeat(24);
    insert.run(lateId, "late-child", join(agents, "agent-late-child.jsonl"), "C:\\work\\orbit", "Later child", "2026-10-01T00:00:00Z", "2026-10-01T00:00:00Z");
    insert.run("e".repeat(24), "duplicate", join(agents, "nested", "subagents", "agent-limit-2.jsonl"), "C:\\work\\orbit", "Duplicate outside window", "2026-10-01T00:00:00Z", "2026-10-01T00:00:00Z");
    insert.run("d".repeat(24), "foreign-child", join(fixtureData.data, "projects", "other", "session-a", "subagents", "agent-foreign-child.jsonl"), "C:\\work\\other", "Other project", "2026-10-01T00:00:00Z", "2026-10-01T00:00:00Z");
    const family = recorder.queries.family(root.id);
    expect(family.limited).toBe(true);
    expect(family.members).toHaveLength(501);
    expect(family.launches).toEqual({ inside: (1000).toString(16).padStart(24, "0"), outside: lateId });
    expect(family.members.find(member => member.session.id === lateId)).toMatchObject({ label: "outside", parentId: null, spawnEventId: null, spawnToolId: null, depth: null });
    expect(family.members.every(member => member.parentId === null && member.spawnEventId === null)).toBe(true);
  });

  test("large families retain a viewed subagent and its own exact launch targets", async () => {
    const fixtureData = await fixture();
    const agents = join(fixtureData.project, "session-a", "subagents");
    await mkdir(agents, { recursive: true });
    await writeFile(fixtureData.file, fixtureData.record("Root") + "\n");
    await writeFile(join(agents, "agent-viewed.jsonl"), [
      fixtureData.record("Viewed worker", { sessionId: "viewed" }),
      fixtureData.record([{ type: "tool_use", id: "direct", name: "Task", input: { description: "Direct recording" } }], { type: "assistant", sessionId: "viewed" }),
      fixtureData.record([{ type: "tool_result", tool_use_id: "direct", content: "agent_id: direct-child" }], { sessionId: "viewed" }),
      fixtureData.record([{ type: "tool_use", id: "self", name: "Agent", input: {} }], { type: "assistant", sessionId: "viewed" }),
      fixtureData.record([{ type: "tool_result", tool_use_id: "self", content: "agentId: viewed" }], { sessionId: "viewed" }),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const viewed = recorder.queries.list(new URLSearchParams({ agents: "only" })).items[0];
    const insert = recorder.db.query("INSERT INTO sessions(id,session_id,source,title,started,updated,agent) VALUES (?,?,?,?,?,?,1)");
    for (let index = 0; index <= 500; index++) {
      insert.run((1000 + index).toString(16).padStart(24, "0"), `filler-${index}`, join(agents, `agent-filler-${index}.jsonl`), "Filler", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    }
    const targetId = "f".repeat(24);
    insert.run(targetId, "direct-child", join(agents, "agent-direct-child.jsonl"), "Direct target", "2026-10-01T00:00:00Z", "2026-10-01T00:00:00Z");
    const family = recorder.queries.family(viewed.id);
    expect(family.limited).toBe(true);
    expect(family.members).toHaveLength(501);
    expect(family.launches).toEqual({ direct: targetId });
    expect(family.members.map(member => member.session.id)).toContain(viewed.id);
    expect(family.members.find(member => member.session.id === targetId)).toMatchObject({ parentId: null, spawnEventId: null, depth: null });
  });

  test("does not fabricate parentage from cyclic launch evidence", async () => {
    const fixtureData = await fixture();
    const agents = join(fixtureData.project, "session-a", "subagents");
    await mkdir(agents, { recursive: true });
    const event = (sessionId: string, content: unknown) => JSON.stringify({ type: "assistant", sessionId, message: { role: "assistant", content } });
    await writeFile(fixtureData.file, fixtureData.record("Root") + "\n");
    await writeFile(join(agents, "agent-one.jsonl"), [
      event("one", [{ type: "tool_use", id: "to-two", name: "Agent", input: {} }]),
      event("one", [{ type: "tool_result", tool_use_id: "to-two", content: "agentId: two" }]),
    ].join("\n") + "\n");
    await writeFile(join(agents, "agent-two.jsonl"), [
      event("two", [{ type: "tool_use", id: "to-one", name: "Task", input: {} }]),
      event("two", [{ type: "tool_result", tool_use_id: "to-one", content: "agent_id: one" }]),
    ].join("\n") + "\n");
    const recorder = await fixtureData.open();
    const root = recorder.queries.list(new URLSearchParams()).items.find(session => !session.isAgent)!;
    const family = recorder.queries.family(root.id);
    expect(family.members.filter(member => member.session.isAgent)).toEqual(expect.arrayContaining([
      expect.objectContaining({ parentId: null, spawnEventId: null, spawnToolId: null, depth: null }),
      expect.objectContaining({ parentId: null, spawnEventId: null, spawnToolId: null, depth: null }),
    ]));
  });
});

test("search parser treats phrases and exclusions as data", () => {
  expect(parseSearch('auth "retry budget" -timeout')).toEqual([
    { value: "auth", exclude: false }, { value: "retry budget", exclude: false }, { value: "timeout", exclude: true },
  ]);
});
