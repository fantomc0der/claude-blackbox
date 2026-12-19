import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "../src/server/recorder";
import { createHandler } from "../src/server/http";
import { normalize } from "../src/server/normalize";
import * as usage from "../src/server/usage";
import { recordedTime } from "../src/shared/records";
import { resultDecision } from "../src/shared/decisions";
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
  const root = await mkdtemp(join(tmpdir(), "blackbox-resilience-"));
  const data = join(root, "claude");
  const project = join(data, "projects", "synthetic");
  await mkdir(project, { recursive: true });
  const file = join(project, "session-a.jsonl");
  let recorder: Recorder | undefined;
  cleanup.push(async () => { await recorder?.close(); await removeTestDirectory(root); });
  const lines = (records: unknown[]) => records.map(entry => JSON.stringify(entry)).join("\n") + "\n";
  return { root, data, project, file, lines, write: (records: unknown[]) => writeFile(file, lines(records)), open: async () => recorder = await Recorder.open(data, join(root, "state")) };
}

// Record shapes no Claude Code version is known to write, each of which once threw while it was read and so stopped
// its whole recording from being indexed.
const nested = () => { let value: unknown = "Deepwell"; for (let depth = 0; depth < 20_000; depth++) value = { inner: value }; return value; };
const shapes: Record<string, () => Record<string, unknown>> = {
  "a text block whose text is not a string": () => record("", { type: "assistant", uuid: "odd", message: { content: [{ type: "text", text: 5 }, { type: "text", text: { nested: "Oddtext" } }] } }),
  "a timestamp no date holds": () => record("Oddstamp prompt", { uuid: "odd", timestamp: 1_758_369_600_000_000_000 }),
  "a cost-state whose start time no date holds": () => ({ type: "cost-state", sessionId: "session-a", uuid: "odd", totalCostUSD: 1.27, startTime: 1_758_369_600_000_000_000 }),
  "a failed tool result holding something that is not a block": () => record("", { uuid: "odd", message: { content: [{ type: "tool_result", tool_use_id: "probe", is_error: true, content: [null, 5, { type: "text", text: "Oddresult" }] }] } }),
  "a record nested too deeply to walk": () => ({ type: "future-record", sessionId: "session-a", uuid: "odd", timestamp: "2026-09-20T12:00:00Z", nested: nested() }),
};

test("normalize() returns a record for any object, and marks the ones whose shape it could not follow", () => {
  const read = (raw: Record<string, unknown>) => normalize(raw, "source", 0, 0);
  for (const [name, shape] of Object.entries(shapes)) {
    const event = read(shape());
    expect([name, event.id, event.sequence, event.uuid]).toEqual([name, "source-0", 0, "odd"]);
    expect([name, event.degraded]).toEqual([name, name.includes("too deeply") ? true : undefined]);
  }
  // A text block without readable text is no message, and the date is left empty, as for a record that has none.
  expect(read(shapes["a text block whose text is not a string"]()).category).toBe("thinking");
  expect(read(shapes["a timestamp no date holds"]())).toMatchObject({ timestamp: "", category: "message", text: expect.stringContaining("Oddstamp") });
  expect(read(shapes["a failed tool result holding something that is not a block"]())).toMatchObject({ error: true, decision: null, category: "tool" });
  // The record that cannot be walked is kept plainly: a system record with no blocks that still holds its raw record.
  const plain = read(shapes["a record nested too deeply to walk"]());
  expect(plain).toMatchObject({ type: "future-record", role: "system", category: "system", blocks: [], toolNames: [], error: false, timestamp: "2026-09-20T12:00:00.000Z" });
  expect(Object.keys(plain.raw)).toContain("nested");
  for (const value of [{}, { type: 5 }, { type: "user", message: 5 }, { type: "user", message: { content: [null, 5, [], "text"] } }, { type: "assistant", message: { content: [{ type: 5, name: {}, input: 5 }] } }]) {
    expect(read(value as Record<string, unknown>).raw).toBe(value);
  }
  expect([recordedTime("2026-09-20T12:00:00Z"), recordedTime(1_758_369_600_000), recordedTime(1e21), recordedTime("yesterday"), recordedTime(null), recordedTime(Number.NaN)])
    .toEqual(["2026-09-20T12:00:00.000Z", "2025-09-20T12:00:00.000Z", "", "", "", ""]);
  expect(resultDecision({ type: "tool_result", is_error: true, content: [null as never, { type: "text", text: "[Request interrupted by user]" }] })).toBe("interrupted");
  expect(usage.readCostState(shapes["a cost-state whose start time no date holds"]())).toMatchObject({ costUSD: 1.27, startedAt: "" });
});

for (const [name, shape] of Object.entries(shapes)) {
  test(`${name} never stops its recording from being indexed, wherever it sits`, async () => {
    const good = (index: number) => index % 2 ? request(`reply-${index}`) : record(`Prompt ${index}`);
    for (const [position, length] of [[0, 3], [249, 252], [250, 252], [251, 252], [0, 1]]) {
      const setup = await fixture();
      const records = Array.from({ length }, (_, index) => index === position ? shape() : good(index));
      await setup.write(records);
      const recorder = await setup.open();
      const [session] = recorder.queries.list(new URLSearchParams()).items;
      const expected = name.includes("too deeply") ? 1 : 0;
      expect([position, session.eventCount, session.degradedCount]).toEqual([position, length, expected]);
      const row = () => recorder.db.query<{ cursor: number; events: number; n: number }, [string]>("SELECT cursor, events, (SELECT count(*) FROM events WHERE session_id=sessions.id) AS n FROM sessions WHERE id=?").get(session.id)!;
      expect(row()).toEqual({ cursor: (await stat(setup.file)).size, events: length, n: length });
      // Every record takes its own sequence number, the odd one included, and the others are read as they always were.
      expect(recorder.db.query<{ sequence: number }, [string]>("SELECT sequence FROM events WHERE session_id=? ORDER BY sequence").all(session.id).map(event => event.sequence)).toEqual(records.map((_, index) => index));
      const others = records.filter((_, index) => index !== position);
      expect(session.usage.requests).toBe(others.filter(entry => entry.type === "assistant").length);
      // The first prompt titles the recording, the odd record's own when it is a prompt that can still be read.
      const prompt = records.filter(entry => entry.type === "user").map(entry => (entry as ReturnType<typeof record>).message?.content).find(content => typeof content === "string" && content);
      if (prompt) expect(session.title).toBe(prompt);
      expect((await recorder.queries.catalog())).toMatchObject({ unreadableSources: 0, malformedLines: 0, degradedRecords: expected, warnings: expected });
      // Nothing is read twice, and what is appended afterwards continues the sequence.
      expect(await recorder.scan()).toEqual([]);
      await appendFile(setup.file, setup.lines([record("Appended after the odd record")]));
      await recorder.scan();
      expect(recorder.queries.getSession(session.id)).toMatchObject({ eventCount: length + 1, degradedCount: expected });
      expect(recorder.queries.events(session.id, new URLSearchParams("kind=all&limit=1&offset=" + length)).items.map(event => [event.sequence, event.text])).toEqual([[length, expect.stringContaining("Appended after the odd record")]]);
      await recorder.close();
    }
  });
}

test("every way of reading a recording answers when it holds records of unexpected shapes", async () => {
  const setup = await fixture();
  await setup.write([record("Read every odd shape"), request("odd-reply"), ...Object.values(shapes).map(shape => shape())]);
  const recorder = await setup.open();
  const handler = createHandler({ recorder });
  const [session] = recorder.queries.list(new URLSearchParams()).items;
  expect(session).toMatchObject({ eventCount: 7, degradedCount: 1, title: "Read every odd shape" });
  const get = async (path: string) => { const response = await handler(new Request(`http://127.0.0.1:12001/api/sessions/${session.id}${path}`)); return [response.status, await response.json()] as const; };
  const [status, page] = await get("/events?kind=all");
  expect([status, page.items.length]).toEqual([200, 7]);
  expect(page.items.map((event: { degraded?: boolean }) => Boolean(event.degraded))).toEqual([false, false, false, false, false, false, true]);
  for (const path of ["", "/events", "/events?errors=1&kind=all", "/timeline", "/summary", "/matches?kind=all&find=Oddstamp", "/family", "/subagents"]) expect([path, (await get(path))[0]]).toEqual([path, 200]);
  expect((await get("/matches?kind=all&find=Oddstamp"))[1].total).toBe(1);
  for (const term of ["Oddstamp", "Oddresult", "odd-reply"]) expect([term, recorder.queries.list(new URLSearchParams({ q: term })).items.map(item => item.id)]).toEqual([term, [session.id]]);
  expect((await handler(new Request(`http://127.0.0.1:12001/api/sessions/${session.id}/export`))).status).toBe(200);
});

test("a step that fails on one record degrades that record only, and a rewrite of the recording starts the count again", async () => {
  const setup = await fixture();
  await setup.write([record("Guarded prompt"), { type: "cost-state", sessionId: "session-a", totalCostUSD: 1.27 }, request("guarded-reply"), record("Second prompt")]);
  const original = usage.readCostState;
  const failing = spyOn(usage, "readCostState").mockImplementation(raw => { if (raw.type === "cost-state") throw new TypeError("synthetic fault"); return original(raw); });
  let recorder: Recorder;
  try { recorder = await setup.open(); } finally { failing.mockRestore(); }
  const [session] = recorder.queries.list(new URLSearchParams()).items;
  // The record is stored and listed; only what the failed step would have added, the recorded cost, is missing.
  expect(session).toMatchObject({ eventCount: 4, messageCount: 3, degradedCount: 1, title: "Guarded prompt", recordedCost: null });
  expect(session.usage.requests).toBe(1);
  expect(recorder.queries.events(session.id, new URLSearchParams("kind=all")).items.map(event => event.type)).toEqual(["user", "cost-state", "assistant", "user"]);
  expect(await recorder.scan()).toEqual([]);
  expect(recorder.queries.getSession(session.id)!.degradedCount).toBe(1);
  // The rewritten file is read from the start without the fault, so nothing of the earlier count is left.
  await setup.write([record("Guarded prompt, rewritten"), { type: "cost-state", sessionId: "session-a", totalCostUSD: 2.5 }]);
  await utimes(setup.file, new Date(), new Date(Date.now() + 2000));
  await recorder.scan();
  expect(recorder.queries.getSession(session.id)).toMatchObject({ eventCount: 2, degradedCount: 0, recordedCost: { costUSD: 2.5 } });
});

test("a record the index refuses is stored bare while the rest of its batch is written in full", async () => {
  const setup = await fixture();
  await setup.write([record("Batch prompt"), request("first-reply"), request("refused-reply"), request("third-reply"), record("Closing prompt")]);
  const original = usage.readUsage;
  const failing = spyOn(usage, "readUsage").mockImplementation((raw, ...rest) => { if (raw.requestId === "refused-reply") throw new TypeError("synthetic fault"); return original(raw, ...rest); });
  let recorder: Recorder;
  try { recorder = await setup.open(); } finally { failing.mockRestore(); }
  const [session] = recorder.queries.list(new URLSearchParams()).items;
  expect(session).toMatchObject({ eventCount: 5, messageCount: 5, degradedCount: 1, title: "Batch prompt" });
  // Its usage is the one thing lost; the record itself, its text, and its place in the sequence are kept.
  expect(session.usage.requests).toBe(2);
  expect(recorder.queries.events(session.id, new URLSearchParams("kind=all")).items.map(event => [event.sequence, event.category, event.text.split("text: ")[1]])).toEqual([
    [0, "message", "Batch prompt"], [1, "message", "first-reply"], [2, "message", "refused-reply"], [3, "message", "third-reply"], [4, "message", "Closing prompt"],
  ]);
  expect(recorder.queries.list(new URLSearchParams({ q: "refused-reply" })).total).toBe(1);
  expect(await recorder.scan()).toEqual([]);
});

test("a database error is no verdict on a record: the file is left for the next scan, which loses and repeats nothing", async () => {
  const setup = await fixture();
  await setup.write([record("Indexed before the fault"), request("first-reply")]);
  const recorder = await setup.open();
  const [session] = recorder.queries.list(new URLSearchParams()).items;
  await appendFile(setup.file, setup.lines([record("Appended during the fault"), request("second-reply")]));
  const busy = () => Object.assign(new Error("database is locked"), { name: "SQLiteError", code: "SQLITE_BUSY" });
  const transaction = recorder.db.transaction.bind(recorder.db);
  const failing = spyOn(recorder.db, "transaction").mockImplementation(((work: (...values: unknown[]) => unknown) => {
    const run = transaction(work);
    return ((...values: unknown[]) => { if (Array.isArray(values[0])) throw busy(); return run(...values); }) as typeof run;
  }) as typeof recorder.db.transaction);
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try { await recorder.scan(); } finally { failing.mockRestore(); warned.mockRestore(); }
  // Nothing of the append is stored, bare or otherwise, and the stored cursor has not moved past it.
  expect(recorder.queries.getSession(session.id)).toMatchObject({ eventCount: 2, degradedCount: 0 });
  expect((await recorder.queries.catalog())).toMatchObject({ unreadableSources: 1, degradedRecords: 0 });
  await recorder.scan();
  expect(recorder.queries.getSession(session.id)).toMatchObject({ eventCount: 4, messageCount: 4, degradedCount: 0 });
  expect(recorder.queries.getSession(session.id)!.usage.requests).toBe(2);
  expect(recorder.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE session_id=?").get(session.id)!.n).toBe(4);
  expect((await recorder.queries.catalog()).warnings).toBe(0);
});

test("a database error during the one-at-a-time retry abandons the file, and the next scan stores every record once", async () => {
  const setup = await fixture();
  const recorder = await setup.open();
  await setup.write([record("Retry prompt"), request("first-reply"), request("refused-reply"), request("third-reply"), record("Closing prompt")]);
  const original = usage.readUsage;
  const refusing = spyOn(usage, "readUsage").mockImplementation((raw, ...rest) => { if (raw.requestId === "refused-reply") throw new TypeError("synthetic fault"); return original(raw, ...rest); });
  const busy = () => Object.assign(new Error("database is locked"), { name: "SQLiteError", code: "SQLITE_BUSY" });
  const transaction = recorder.db.transaction.bind(recorder.db);
  // The batch fails on the refused record, so its records are written one at a time, and the database is busy when
  // the fourth one's turn comes.
  const failing = spyOn(recorder.db, "transaction").mockImplementation(((work: (...values: unknown[]) => unknown) => {
    const run = transaction(work);
    return ((...values: unknown[]) => { const events = values[0]; if (Array.isArray(events) && events.length === 1 && events[0].sequence === 3) throw busy(); return run(...values); }) as typeof run;
  }) as typeof recorder.db.transaction);
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await recorder.scan();
    // The file is abandoned as unreadable for this scan: nothing is counted as stored plainly, and the cursor stays.
    const [abandoned] = recorder.queries.list(new URLSearchParams()).items;
    expect(abandoned).toMatchObject({ eventCount: 0, degradedCount: 0 });
    expect(await recorder.queries.catalog()).toMatchObject({ unreadableSources: 1, degradedRecords: 0 });
    failing.mockRestore();
    await recorder.scan();
  } finally { failing.mockRestore(); refusing.mockRestore(); warned.mockRestore(); }
  const [session] = recorder.queries.list(new URLSearchParams()).items;
  // The records the first scan had already written are not written twice, and the refused one counts once.
  expect(session).toMatchObject({ eventCount: 5, messageCount: 5, degradedCount: 1, title: "Retry prompt" });
  expect(session.usage.requests).toBe(2);
  expect(recorder.db.query<{ sequence: number }, [string]>("SELECT sequence FROM events WHERE session_id=? ORDER BY sequence").all(session.id).map(event => event.sequence)).toEqual([0, 1, 2, 3, 4]);
  expect(await recorder.queries.catalog()).toMatchObject({ unreadableSources: 0, degradedRecords: 1, warnings: 1 });
  expect(await recorder.scan()).toEqual([]);
});

test("a record of an unexpected shape appended to an indexed recording leaves what was indexed in place through a re-read", async () => {
  const setup = await fixture();
  await setup.write([record("Indexed before the odd record"), request("first-reply")]);
  const first = await setup.open();
  const [session] = first.queries.list(new URLSearchParams()).items;
  await appendFile(setup.file, setup.lines([shapes["a record nested too deeply to walk"](), shapes["a timestamp no date holds"](), record("Appended after it")]));
  await first.scan();
  expect(first.queries.getSession(session.id)).toMatchObject({ eventCount: 5, degradedCount: 1, title: "Indexed before the odd record" });
  // What a rate change or an upgrade step schedules: the recording is read again from its first byte.
  first.db.exec("UPDATE sessions SET mtime=0, identity=''");
  await first.close();
  const second = await setup.open();
  expect(second.queries.getSession(session.id)).toMatchObject({ eventCount: 5, messageCount: 4, degradedCount: 1, title: "Indexed before the odd record" });
  expect(second.queries.list(new URLSearchParams({ q: "Indexed before" })).total).toBe(1);
});

test("the catalog counts what was left out, what was stored plainly, and what could not be read, each apart", async () => {
  const setup = await fixture();
  await writeFile(setup.file, setup.lines([record("Counted apart")]) + "{ not json\n[1,2]\n" + setup.lines([shapes["a record nested too deeply to walk"]()]));
  const recorder = await setup.open();
  expect(await recorder.queries.catalog()).toMatchObject({ malformedLines: 2, malformedRecordings: 1, degradedRecords: 1, degradedRecordings: 1, unreadableSources: 0, keptRecordings: 0, keptConflicts: [], warnings: 3, unrecognizedRecords: 1 });
  expect(recorder.queries.list(new URLSearchParams()).items[0]).toMatchObject({ eventCount: 2, degradedCount: 1, unrecognizedCount: 1 });
  await mkdir(join(setup.data, "projects", "locked"));
  const fs = await import("node:fs/promises");
  const readDirectory = fs.readdir;
  const failing = spyOn(fs, "readdir").mockImplementation(((path: string, options: unknown) => String(path).endsWith("locked")
    ? Promise.reject(Object.assign(new Error("locked"), { code: "EACCES" })) : readDirectory(path, options as never)) as typeof fs.readdir);
  try { await recorder.scan(); } finally { failing.mockRestore(); }
  expect(await recorder.queries.catalog()).toMatchObject({ malformedLines: 2, degradedRecords: 1, unreadableSources: 1, keptRecordings: 0, warnings: 4 });
});
