import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "../src/server/recorder";
import { facetLimit } from "../src/server/facets";
import { dateBound, numericBound } from "../src/server/search";
import { removeTestDirectory } from "./helpers";
import { withSelectedOption } from "../src/client/lib/filter-options";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function record(text: string, extra: Record<string, unknown> = {}) {
  return { type: "user", cwd: "/synthetic/project", timestamp: "2026-09-20T12:00:00Z", message: { content: text }, ...extra };
}

function request(key: string, costUSD?: number, model = "unknown-model", effort?: string) {
  return record(key, { type: "assistant", requestId: key, costUSD,
    message: { id: key, content: key, model, effort, usage: { input_tokens: 1000, output_tokens: 200 } } });
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "blackbox-discovery-"));
  const data = join(root, "source");
  const folder = join(data, "projects", "synthetic");
  await mkdir(folder, { recursive: true });
  let recorder: Recorder | undefined;
  cleanup.push(async () => { await recorder?.close(); await removeTestDirectory(root); });
  return {
    root, data, folder,
    write: async (name: string, records: unknown[]) => {
      const path = join(folder, `${name}.jsonl`);
      await writeFile(path, records.map(entry => JSON.stringify(entry)).join("\n") + "\n");
      return path;
    },
    open: async (options: { scan?: boolean } = {}) => recorder = await Recorder.open(data, join(root, "state"), options),
  };
}

test("session ranking covers the whole selection and puts missing prices after known zero", async () => {
  const setup = await fixture();
  await setup.write("expensive", [request("expensive", 12), request("expensive", 12)]);
  await setup.write("cheap", [request("cheap", 2)]);
  await setup.write("zero", [request("zero", 0)]);
  await setup.write("partial", [request("partial", 5), request("unpriced-part")]);
  await setup.write("unpriced", [request("unpriced")]);
  await setup.write("missing", [record("missing")]);
  const recorder = await setup.open();
  const list = (query: string) => recorder.queries.list(new URLSearchParams(query));
  expect(list("sort=cost&limit=1").items[0].usage.costUSD).toBe(12);
  expect(list("sort=cost&limit=1&offset=1").items[0].usage.costUSD).toBe(5);
  expect(list("sort=cost").items.slice(0, 4).map(session => session.usage.costUSD)).toEqual([12, 5, 2, 0]);
  expect(list("sort=cost-asc").items.slice(0, 4).map(session => session.usage.costUSD)).toEqual([0, 2, 5, 12]);
  expect(list("sort=tokens").items[0].title).toBe("Session partial");
  expect(list("sort=tokens-asc").items.at(-1)?.title).toBe("missing");
  expect(list("sort=cost&limit=1").usage).toEqual(list("sort=oldest").usage);
  expect(list("sort=__proto__").total).toBe(6);
});

test("pricing coverage and numeric bounds preserve unknown and partial semantics", async () => {
  const setup = await fixture();
  await setup.write("zero", [record("Zero"), request("zero", 0)]);
  await setup.write("priced", [record("Priced"), request("priced", 10)]);
  await setup.write("partial", [record("Partial"), request("partial", 3), request("unpriced-part")]);
  await setup.write("unpriced", [record("Unpriced"), request("unpriced")]);
  await setup.write("missing", [record("Missing")]);
  const recorder = await setup.open();
  const list = (query: string) => recorder.queries.list(new URLSearchParams(query));
  expect(list("pricing=complete").total).toBe(2);
  expect(list("pricing=partial").items[0].title).toBe("Partial");
  expect(list("pricing=unpriced").items[0].title).toBe("Unpriced");
  expect(list("pricing=missing").items[0].title).toBe("Missing");
  expect(list("minCost=0&maxCost=0").items.map(session => session.title)).toEqual(["Zero"]);
  expect(list("maxCost=100").total).toBe(2);
  expect(list("minTokens=0").total).toBe(4);
  expect(list("pricing=missing&minTokens=0").total).toBe(0);
  expect(list("minTokens=2400&maxRecords=3").items[0].title).toBe("Partial");
  expect(list("minRecords=2&maxRecords=2").total).toBe(3);
  expect(list("minCost=11&maxCost=10").total).toBe(0);
  expect(list("minTokens=-1&maxCost=Infinity&minRecords=1.5").total).toBe(5);
  expect(list("pricing=complete&sort=cost&limit=1").usage.costUSD).toBe(10);
});

test("model and effort filters use historical evidence and the same model-effort pair", async () => {
  const setup = await fixture();
  await setup.write("mixed", [record("Mixed"), request("old", 1, "claude-sonnet-4-5-20250929", "high"), request("new", 2, "claude-opus-4-5", "low")]);
  await setup.write("no-usage", [record("No usage", { type: "assistant", message: { model: "historical-model", content: "No usage" } }), record("Last", { type: "assistant", message: { model: "latest-model", content: "Last" } })]);
  const recorder = await setup.open();
  const list = (query: string) => recorder.queries.list(new URLSearchParams(query));
  expect(list("model=historical-model").total).toBe(1);
  expect(list("model=claude-sonnet-4-5&effort=high").total).toBe(1);
  expect(list("model=claude-sonnet-4-5&effort=low").total).toBe(0);
  expect(list("model=claude-sonnet-4-5&effort=high").usage.costUSD).toBe(3);
  const catalog = await recorder.queries.catalog();
  expect(catalog.models).toContain("historical-model");
  expect(catalog.efforts).toEqual(["high", "low"]);
});

test("recorded tool facets are exact and support arbitrary MCP tools", async () => {
  const setup = await fixture();
  const tool = (name: string) => record(name, { type: "assistant", message: { content: [{ type: "tool_use", id: name, name, input: {} }] } });
  await setup.write("read", [tool("Read")]);
  await setup.write("reader", [tool("ReadFile")]);
  await setup.write("mcp", [tool("mcp__server__investigate")]);
  await setup.write("agent-worker", [tool("Write")]);
  const recorder = await setup.open();
  expect(recorder.queries.list(new URLSearchParams("tool=Read")).total).toBe(1);
  expect(recorder.queries.list(new URLSearchParams("tool=mcp__")).total).toBe(1);
  expect(recorder.queries.list(new URLSearchParams("agents=only")).items[0].isAgent).toBe(true);
  expect(recorder.queries.list(new URLSearchParams("agents=0")).total).toBe(3);
  expect((await recorder.queries.catalog()).toolsUsed).toEqual(["Read", "ReadFile", "Write", "mcp__server__investigate"]);
});

test("replay views include mixed records, paired results and independent failure filtering", async () => {
  const setup = await fixture();
  await setup.write("mixed", [
    record("Investigate the failure"),
    record("", { type: "assistant", message: { model: "model-a", content: [
      { type: "text", text: "Editing the source" }, { type: "thinking", thinking: "Consider the cause" },
      { type: "tool_use", id: "edit-call", name: "Edit", input: { file_path: "src/test.ts" } },
    ] } }),
    record("", { message: { content: [{ type: "tool_result", tool_use_id: "edit-call", content: "Edit failed", is_error: true }] } }),
    record("Final answer", { type: "assistant", message: { model: "model-b", content: "Final answer" }, cwd: "/synthetic/worktree" }),
    record("System notification", { type: "system" }),
  ]);
  const recorder = await setup.open();
  const session = recorder.queries.list(new URLSearchParams()).items[0];
  const events = (query: string) => recorder.queries.events(session.id, new URLSearchParams(query));
  expect(events("kind=tool").items.map(event => event.sequence)).toEqual([1, 2]);
  expect(events("kind=thinking").items.map(event => event.sequence)).toEqual([1]);
  expect(events("kind=edits").items.map(event => event.sequence)).toEqual([1, 2]);
  expect(events("kind=prompts").items.map(event => event.sequence)).toEqual([0]);
  expect(events("kind=responses").items.map(event => event.sequence)).toEqual([1, 3]);
  expect(events("kind=tool&tool=Edit&errors=1").items.map(event => event.sequence)).toEqual([2]);
  expect(events("tool=Read").total).toBe(0);
  expect(events("model=model-a").items.map(event => event.sequence)).toEqual([1]);
  expect(events("cwd=%2Fsynthetic%2Fworktree").items.map(event => event.sequence)).toEqual([3]);
  expect(events("q=nonexistent").unfilteredTotal).toBe(5);
  expect(events("q=nonexistent").facets).toEqual({ tools: ["Edit"], models: ["model-a", "model-b"], directories: ["/synthetic/project", "/synthetic/worktree"], limited: false });
});

test("reasoning the API did not return leaves the conversation and thinking views but stays in the chronology", async () => {
  const setup = await fixture();
  const assistant = (content: unknown[]) => record("", { type: "assistant", message: { model: "model-a", content } });
  await setup.write("hidden", [
    record("Investigate the failure"),
    assistant([{ type: "thinking", thinking: "", signature: "signed" }]),
    assistant([{ type: "thinking", thinking: " \n", signature: "signed" }]),
    assistant([{ type: "redacted_thinking", data: "encrypted" }]),
    assistant([{ type: "thinking", thinking: "Readable progress note", signature: "signed" }]),
    assistant([{ type: "thinking", text: "Legacy text field only" }]),
    assistant([{ type: "thinking", thinking: "", signature: "signed" }, { type: "tool_use", id: "call", name: "Read", input: {} }]),
    assistant([{ type: "thinking", thinking: "", signature: "signed" }, { type: "text", text: "Final answer" }]),
    assistant([]),
  ]);
  const recorder = await setup.open();
  const session = recorder.queries.list(new URLSearchParams()).items[0];
  const events = (query: string) => recorder.queries.events(session.id, new URLSearchParams(query));
  expect(events("kind=all").items.map(event => event.category)).toEqual(["message", "hidden", "hidden", "hidden", "thinking", "thinking", "tool", "message", "thinking"]);
  expect(events("kind=conversation").items.map(event => event.sequence)).toEqual([0, 4, 5, 6, 7, 8]);
  expect(events("kind=thinking").items.map(event => event.sequence)).toEqual([4, 5]);
  expect(events("kind=all").total).toBe(9);
  expect(events("kind=thinking").hiddenTotal).toBe(3);
  expect(events("kind=conversation&anchor=" + encodeURIComponent(events("kind=all").items[1].id)).offset).toBe(1);
  expect(session.messageCount).toBe(2);
});

test("version 5 indexes reclassify reasoning the API did not return", async () => {
  const setup = await fixture();
  await setup.write("reclassify", [record("Prompt"), record("", { type: "assistant", message: { content: [{ type: "thinking", thinking: "", signature: "signed" }] } })]);
  const before = await setup.open();
  const session = before.queries.list(new URLSearchParams()).items[0];
  before.db.exec("UPDATE events SET category='thinking', has_thinking=1; PRAGMA user_version=5");
  await before.close();
  const after = await setup.open();
  expect(after.queries.events(session.id, new URLSearchParams("kind=conversation")).items.map(event => event.sequence)).toEqual([0]);
  expect(after.queries.events(session.id, new URLSearchParams("kind=thinking")).total).toBe(0);
  expect(after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(22);
});

test("version 6 indexes clean terminal styling out of stored titles without rescanning recordings", async () => {
  const setup = await fixture();
  const styled = "Added \u001b[1mC:\\code\\app\u001b[22m as a working directory \u001b[2m· /permissions\u001b[22m";
  await setup.write("styled-title", [record(styled)]);
  await setup.write("named", [record("Prompt", { customTitle: "Custom  title" })]);
  const before = await setup.open();
  const sessions = before.queries.list(new URLSearchParams()).items;
  const session = sessions.find(item => item.title.startsWith("Added"))!, named = sessions.find(item => item.title === "Custom title")!;
  expect(session.title).toBe("Added C:\\code\\app as a working directory · /permissions");
  // Indexes written before version 7 stored the escape bytes the terminal recorded, and an explicit title as recorded.
  before.db.query("UPDATE sessions SET title=? WHERE id=?").run(styled, session.id);
  before.db.query("UPDATE sessions SET title=? WHERE id=?").run("Custom  title", named.id);
  before.db.exec("PRAGMA user_version=6");
  await before.close();
  const after = await setup.open({ scan: false });
  expect(after.queries.getSession(session.id)?.title).toBe("Added C:\\code\\app as a working directory · /permissions");
  expect(after.queries.getSession(named.id)?.title).toBe("Custom  title");
  expect(after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(7);
  expect(after.db.query<{ identity: string }, [string]>("SELECT identity FROM sessions WHERE id=?").get(session.id)!.identity).not.toBe("");
});

// Claude Code writes the messages an API request adds as `api-request-blob` records, without timestamps, just before the
// `api-request` record that sends them. Assistant turns and tool blocks copy other records; the hook context Claude Code
// composed for the request can appear only in its copy.
const requestBlob = (hash: string, message: unknown) => ({ type: "api-request-blob", sessionId: "synthetic", hash, message });
const apiRequest = (tail: string[]) => ({ type: "api-request", sessionId: "synthetic", id: "request", timestamp: "2026-09-20T12:00:03Z", keep: 2, tail });

function requestCopies(call: Record<string, unknown>, result: Record<string, unknown>) {
  return [
    requestBlob("hash-assistant", { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "signed" }, call, { type: "text", text: "Saltmarsh renamed" }] }),
    requestBlob("hash-user", { role: "user", content: [result] }),
    requestBlob("hash-system", { role: "system", content: [{ type: "text", text: "PreToolUse:Edit hook additional context: Saltmarsh" }] }),
    apiRequest(["hash-assistant", "hash-user", "hash-system"]),
  ];
}

test("API request message copies stay in the chronology without blocks, tool links, or copied search text", async () => {
  const setup = await fixture();
  const call = { type: "tool_use", id: "edit-call", name: "Edit", input: { file_path: "/synthetic/project/app.ts", old_string: "a", new_string: "b" } };
  const result = { type: "tool_result", tool_use_id: "edit-call", content: "Saltmarsh edit rejected", is_error: true };
  await setup.write("copies", [
    record("Rename the Saltmarsh helper"),
    record("", { type: "assistant", timestamp: "2026-09-20T12:00:01Z", message: { model: "model-a", content: [call] } }),
    record("", { timestamp: "2026-09-20T12:00:02Z", message: { content: [result] } }),
    ...requestCopies(call, result),
  ]);
  const recorder = await setup.open();
  const session = recorder.queries.list(new URLSearchParams()).items[0];
  const events = (query: string) => recorder.queries.events(session.id, new URLSearchParams(query));
  const all = events("kind=all");
  expect(all.total).toBe(7);
  const copies = all.items.filter(event => event.type === "api-request-blob");
  expect(copies.map(event => ({ category: event.category, blocks: event.blocks.length, tools: event.toolNames.length, error: event.error, timestamp: event.timestamp })))
    .toEqual(Array(3).fill({ category: "system", blocks: 0, tools: 0, error: false, timestamp: "" }));
  expect(copies.map(event => event.text)).toEqual(["", "", "type: text\ntext: PreToolUse:Edit hook additional context: Saltmarsh"]);
  expect(events("kind=tool").items.map(event => event.sequence)).toEqual([1, 2]);
  expect(events("kind=edits").items.map(event => event.sequence)).toEqual([1, 2]);
  expect(events("kind=all&errors=1").items.map(event => event.sequence)).toEqual([2]);
  expect(recorder.queries.matches(session.id, new URLSearchParams("kind=all&find=Saltmarsh")).items.map(item => item.sequence)).toEqual([0, 2, 5]);
  expect([session.toolCount, session.errorCount]).toEqual([1, 1]);
  const changes = recorder.queries.summary(session.id, new URLSearchParams("kind=all")).folders.flatMap(folder => folder.files).flatMap(file => file.changes);
  expect(changes.map(change => ({ id: change.id, timestamp: change.timestamp, error: change.error })))
    .toEqual([{ id: all.items[1].id, timestamp: "2026-09-20T12:00:01.000Z", error: true }]);
});

test("version 7 indexes re-index every recording and land on the current version", async () => {
  const setup = await fixture();
  const call = { type: "tool_use", id: "edit-call", name: "Edit", input: { file_path: "/synthetic/project/app.ts", old_string: "a", new_string: "b" } };
  const result = { type: "tool_result", tool_use_id: "edit-call", content: "Edited" };
  await setup.write("copies", [record("Copied prompt"), record("", { type: "assistant", message: { content: [call] } }), record("", { message: { content: [result] } }), ...requestCopies(call, result)]);
  await setup.write("plain", [record("Plain prompt")]);
  const before = await setup.open();
  const sessions = before.queries.list(new URLSearchParams()).items;
  const copied = sessions.find(item => item.title === "Copied prompt")!, plain = sessions.find(item => item.title === "Plain prompt")!;
  before.queries.bookmark(plain.id, true);
  // Indexes written before version 8 read each copy's blocks, so the copied call took over the original's tool link.
  before.db.query("UPDATE tool_calls SET event_row=(SELECT rowid FROM events WHERE session_id=? AND type='api-request-blob' ORDER BY sequence LIMIT 1)").run(copied.id);
  before.db.query("UPDATE sessions SET tools=2 WHERE id=?").run(copied.id);
  // A re-index rewrites every event of a recording, so a marked column shows which recordings it reached.
  before.db.exec("UPDATE events SET cwd='/synthetic/stale'");
  before.db.exec("PRAGMA user_version=7");
  await before.close();
  // Versions 8 to 15 once each found the recordings to re-read by reading every event, so opening leaves the step that
  // replaced them to the first scan too, after the server binds its port, where the steps that follow it read every event.
  const after = await setup.open({ scan: false });
  const version = () => after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  const cwds = (id: string) => after.db.query<{ cwd: string }, [string]>("SELECT DISTINCT cwd FROM events WHERE session_id=?").all(id).map(row => row.cwd);
  expect(version()).toBe(7);
  await after.scan();
  expect(version()).toBe(22);
  // Every recording is re-read, whatever it holds, so a stale row an earlier build's predicate might have missed is gone too.
  expect(cwds(copied.id)).not.toContain("/synthetic/stale");
  expect(cwds(plain.id)).toEqual(["/synthetic/project"]);
  expect(after.queries.events(copied.id, new URLSearchParams("kind=edits")).items.map(event => event.sequence)).toEqual([1, 2]);
  expect(after.queries.getSession(copied.id)?.toolCount).toBe(1);
  expect(after.queries.getSession(plain.id)?.bookmarked).toBe(true);
});

// The user message Claude Code sends for a prompt merges the prompt with the context it composed, so its copy repeats
// the prompt's text block, and the context an `attachment` record rendered, beside context no other record holds.
const text = (value: string) => ({ type: "text", text: value });
const hookContext = "<system-reminder>SessionStart hook additional context: Fernhollow conventions</system-reminder>";
const hookAttachment = { type: "attachment", cwd: "/synthetic/project", timestamp: "2026-09-20T12:00:00Z",
  attachment: { type: "hook_additional_context", content: ["Fernhollow conventions"], hookName: "SessionStart" }, rendered: [{ content: [text(hookContext)] }] };

test("API request message copies leave out the text an earlier user or attachment record holds", async () => {
  const setup = await fixture();
  const source = await setup.write("prompted", [
    hookAttachment,
    record("Port the Fernhollow importer"),
    requestBlob("hash-prompt", { role: "user", content: [text(hookContext), text("Port the Fernhollow importer"), text("<system-reminder>Fernhollow budget: 9000 tokens left.</system-reminder>")] }),
    apiRequest(["hash-prompt"]),
  ]);
  let recorder = await setup.open();
  const session = recorder.queries.list(new URLSearchParams()).items[0];
  const find = (term: string) => recorder.queries.matches(session.id, new URLSearchParams({ kind: "all", find: term })).items.map(item => item.sequence);
  const copies = () => recorder.queries.events(session.id, new URLSearchParams("kind=all")).items.filter(event => event.type === "api-request-blob");
  const append = (records: unknown[]) => appendFile(source, records.map(value => JSON.stringify(value)).join("\n") + "\n");
  // Only the reminder no other record holds stays searchable on the copy, and the page carries that stored text.
  expect(copies().map(event => event.text)).toEqual(["type: text\ntext: <system-reminder>Fernhollow budget: 9000 tokens left.</system-reminder>"]);
  expect([find("Fernhollow"), find("importer"), find("conventions"), find("budget")]).toEqual([[0, 1, 2], [1], [0], [2]]);
  expect(recorder.queries.events(session.id, new URLSearchParams({ kind: "all", q: "importer" })).items.map(event => event.sequence)).toEqual([1]);
  // A read that resumes at the cursor knows the records indexed before it, whether the copy arrives with its prompt, in
  // a later read, or after a restart. A user record that holds a tool result holds none of the copy's text, and a queued
  // prompt's attachment holds what it renders for the human turn.
  await append([record("Retry the Fernhollow port"), requestBlob("hash-second", { role: "user", content: "Retry the Fernhollow port" }), apiRequest(["hash-second"])]);
  await recorder.scan();
  await append([
    record("Continue in the Fernhollow worktree"),
    record("", { message: { content: [{ type: "tool_result", tool_use_id: "call", content: "Done" }, text("Fernhollow tool note")] } }),
    { ...hookAttachment, attachment: { type: "queued_command", prompt: "Sweep the Fernhollow queue" }, rendered: [{ content: "The user sent a message while you were working: Sweep the Fernhollow queue" }], renderedInHumanTurn: [{ content: "Sweep the Fernhollow queue" }] },
  ]);
  await recorder.scan();
  await append([requestBlob("hash-third", { role: "user", content: [text(hookContext), text("Continue in the Fernhollow worktree"), text("Fernhollow tool note")] }), apiRequest(["hash-third"])]);
  await recorder.scan();
  await recorder.close();
  await append([requestBlob("hash-fourth", { role: "user", content: [text("Sweep the Fernhollow queue"), "Retry the Fernhollow port"] }), apiRequest(["hash-fourth"])]);
  recorder = await setup.open();
  expect(copies().map(event => [event.sequence, event.text]).slice(1)).toEqual([[5, ""], [10, "type: text\ntext: Fernhollow tool note"], [12, ""]]);
  expect([find("Retry"), find("worktree"), find("Sweep"), find("tool note"), find("conventions")]).toEqual([[4], [7], [9], [8, 10], [0]]);
});

test("a record Claude Code writes after an API request message copy rewrites the copy's searchable text", async () => {
  const setup = await fixture();
  const instructions = "<system-reminder>Larkspur instructions</system-reminder>";
  const source = await setup.write("later", [
    record("Start the Larkspur audit"),
    requestBlob("hash-a", { role: "user", content: [text("Sweep the Larkspur queue"), text(instructions)] }),
    apiRequest(["hash-a"]),
    { ...hookAttachment, attachment: { type: "instructions" }, rendered: [{ content: instructions }] },
    record("Sweep the Larkspur queue"),
  ]);
  let recorder = await setup.open();
  const session = recorder.queries.list(new URLSearchParams()).items[0];
  const find = (term: string) => recorder.queries.matches(session.id, new URLSearchParams({ kind: "all", find: term })).items.map(item => item.sequence);
  const indexed = (term: string) => recorder.db.query<{ sequence: number }, [string, string]>(
    "SELECT e.sequence FROM event_fts JOIN events e ON e.rowid=event_fts.rowid WHERE event_fts MATCH ? AND e.session_id=? ORDER BY e.sequence").all(term, session.id).map(row => row.sequence);
  const copies = () => recorder.queries.events(session.id, new URLSearchParams("kind=all")).items.filter(event => event.type === "api-request-blob").map(event => [event.sequence, event.text]);
  const append = (records: unknown[]) => appendFile(source, records.map(value => JSON.stringify(value)).join("\n") + "\n");
  // The prompt and the attachment come after the copy in the same read.
  expect(copies()).toEqual([[1, ""]]);
  expect([find("Sweep"), find("instructions"), indexed("Sweep")]).toEqual([[4], [3], [4]]);
  // The prompt arrives in a later read, which rewrites the stored copy and its full-text row.
  await append([requestBlob("hash-b", { role: "user", content: [text("Close the Larkspur ticket"), text("<system-reminder>Larkspur tail note</system-reminder>")] }), apiRequest(["hash-b"])]);
  await recorder.scan();
  expect([find("ticket"), indexed("ticket")]).toEqual([[5], [5]]);
  await append([record("Close the Larkspur ticket")]);
  await recorder.scan();
  expect(copies()[1]).toEqual([5, "type: text\ntext: <system-reminder>Larkspur tail note</system-reminder>"]);
  expect([find("ticket"), indexed("ticket"), indexed("note")]).toEqual([[7], [7], [5]]);
  // And after a restart, from the copies already indexed.
  await append([requestBlob("hash-c", { role: "user", content: [text("Archive the Larkspur log")] }), apiRequest(["hash-c"])]);
  await recorder.scan();
  await recorder.close();
  await append([record("Archive the Larkspur log")]);
  recorder = await setup.open();
  expect(copies()[2]).toEqual([8, ""]);
  expect([find("Archive"), indexed("Archive")]).toEqual([[10], [10]]);
});

test("version 18 indexes re-index only the recordings whose API request message copies have searchable text", async () => {
  const setup = await fixture();
  await setup.write("repeated", [record("Repeat the Fernhollow prompt"), requestBlob("hash-repeat", { role: "user", content: [text("Repeat the Fernhollow prompt")] }), apiRequest(["hash-repeat"])]);
  await setup.write("assistant", [record("Answer once"), requestBlob("hash-answer", { role: "assistant", content: [text("Answered")] }), apiRequest(["hash-answer"])]);
  await setup.write("plain", [record("Plain prompt")]);
  const before = await setup.open();
  const sessions = Object.fromEntries(before.queries.list(new URLSearchParams()).items.map(session => [session.title, session.id]));
  // An earlier build kept the prompt a copy repeats in its searchable text.
  before.db.query("UPDATE events SET text=? WHERE session_id=? AND type='api-request-blob'").run("type: text\ntext: Repeat the Fernhollow prompt", sessions["Repeat the Fernhollow prompt"]);
  before.db.exec("UPDATE events SET cwd='/synthetic/stale'");
  before.db.exec("PRAGMA user_version=18");
  await before.close();
  const after = await setup.open({ scan: false });
  const version = () => after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  const cwds = (id: string) => after.db.query<{ cwd: string }, [string]>("SELECT DISTINCT cwd FROM events WHERE session_id=?").all(id).map(row => row.cwd);
  expect(version()).toBe(18);
  await after.scan();
  expect(version()).toBe(22);
  expect(cwds(sessions["Repeat the Fernhollow prompt"])).not.toContain("/synthetic/stale");
  expect([cwds(sessions["Answer once"]), cwds(sessions["Plain prompt"])]).toEqual([["/synthetic/stale"], ["/synthetic/stale"]]);
  expect(after.queries.matches(sessions["Repeat the Fernhollow prompt"], new URLSearchParams("kind=all&find=Fernhollow")).items.map(item => item.sequence)).toEqual([0]);
});

// When an API request fails for good, Claude Code records the failure itself as an `assistant` record marked
// `isApiErrorMessage` with the error kind and HTTP status, the `<synthetic>` model, and zero usage; 2.1.302 writes an
// overload answered with 529 as server_error. It writes other stand-ins, such as `No response requested.`, the same way
// without the error marks.
const standIn = (uuid: string, parentUuid: string, timestamp: string, text: string, extra: Record<string, unknown> = {}) => ({
  type: "assistant", uuid, parentUuid, timestamp, cwd: "/synthetic/project", sessionId: "s1", ...extra,
  message: { id: `synthetic-${uuid}`, model: "<synthetic>", role: "assistant", type: "message", stop_reason: "stop_sequence", content: [{ type: "text", text }],
    usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
});
const apiErrorText = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
const apiError = (uuid: string, parentUuid: string, timestamp: string) => standIn(uuid, parentUuid, timestamp, apiErrorText, { isApiErrorMessage: true, error: "server_error", apiErrorStatus: 529 });
// Claude Code shows this banner while it waits to retry a request; 2.1.302 never writes it, but a version that did
// would write it at the error level.
const apiRetry = (uuid: string, timestamp: string) => ({ type: "system", subtype: "api_error", level: "error", error: { status: 529 }, retryInMs: 4210, retryAttempt: 1, maxRetries: 10, uuid, timestamp, cwd: "/synthetic/project", sessionId: "s1" });

test("API error turns and other Claude Code stand-ins count as errors, never as Claude responses", async () => {
  const setup = await fixture();
  await setup.write("failed", [
    { type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-17T10:00:00Z", cwd: "/synthetic/project", sessionId: "s1", message: { role: "user", content: "Fix the flaky login test" } },
    apiError("a1", "u1", "2026-10-17T10:00:05Z"),
    standIn("a2", "a1", "2026-10-17T10:00:06Z", "No response requested."),
    { type: "assistant", uuid: "a3", parentUuid: "a2", timestamp: "2026-10-17T10:00:07Z", cwd: "/synthetic/project", sessionId: "s1",
      message: { id: "m1", model: "model-a", role: "assistant", content: [{ type: "text", text: "Login test fixed" }], usage: { input_tokens: 10, output_tokens: 5 } } },
    apiRetry("r1", "2026-10-17T10:00:08Z"),
    // A stand-in last of all still leaves the recording's model at the last model that answered.
    standIn("a4", "a3", "2026-10-17T10:00:09Z", "No response requested."),
  ]);
  const recorder = await setup.open();
  const session = recorder.queries.list(new URLSearchParams()).items[0];
  const events = (query: string) => recorder.queries.events(session.id, new URLSearchParams(query));
  expect([session.messageCount, session.errorCount, session.usage.requests, session.model]).toEqual([2, 1, 1, "model-a"]);
  expect([session.apiErrorCount, session.decisionCount]).toEqual([1, 0]);
  const all = events("kind=all");
  expect(all.items.map(event => [event.role, event.category, event.error])).toEqual([
    ["user", "message", false], ["assistant", "synthetic", true], ["assistant", "synthetic", false], ["assistant", "message", false],
    ["system", "system", false], ["assistant", "synthetic", false],
  ]);
  expect(all.items[1].blocks).toEqual([{ type: "text", text: apiErrorText }]);
  expect(events("kind=conversation").items.map(event => event.sequence)).toEqual([0, 1, 2, 3, 5]);
  expect(events("kind=responses").items.map(event => event.sequence)).toEqual([3]);
  expect(events("kind=all&errors=1").items.map(event => event.sequence)).toEqual([1]);
  expect(recorder.queries.timeline(session.id, new URLSearchParams("kind=all")).buckets.map(bucket => bucket.errors)).toEqual([1]);
  expect(recorder.queries.list(new URLSearchParams("errors=1")).items.map(item => item.id)).toEqual([session.id]);
  expect(recorder.queries.list(new URLSearchParams("q=Overloaded")).items[0]).toMatchObject({ matchCategory: "synthetic", matchRole: "assistant" });
  // The `<synthetic>` model is no model, so neither the replay's nor the library's model filter offers it.
  expect(all.facets.models).toEqual(["model-a"]);
  const catalog = await recorder.queries.catalog();
  expect([catalog.messages, catalog.errors, catalog.models]).toEqual([2, 1, ["model-a"]]);
});

// When a turn is interrupted, Claude Code writes a user record itself whose only content is its interruption marker.
const interruption = (text = "[Request interrupted by user for tool use]") => record("", { message: { role: "user", content: [{ type: "text", text }] } });

test("Claude Code's interruption marker is its own record, never a prompt or a message", async () => {
  const setup = await fixture();
  await setup.write("interrupted", [
    record("Run the migration"),
    record("Running it now.", { type: "assistant", message: { model: "model-a", content: "Running it now." } }),
    interruption(),
    record("Stop and roll it back"),
    // The marker as a plain string, and a prompt that quotes it, which is the user's own.
    record("[Request interrupted by user]"),
    record("It printed [Request interrupted by user] and stopped"),
    record("  [Request interrupted by user]  "),
  ]);
  const recorder = await setup.open();
  const session = recorder.queries.list(new URLSearchParams()).items[0];
  const events = (query: string) => recorder.queries.events(session.id, new URLSearchParams(query));
  expect([session.messageCount, session.errorCount, session.decisionCount, session.title]).toEqual([4, 0, 0, "Run the migration"]);
  expect(events("kind=all").items.map(event => [event.role, event.category, event.error, event.decision])).toEqual([
    ["user", "message", false, null], ["assistant", "message", false, null], ["user", "synthetic", false, null], ["user", "message", false, null],
    ["user", "synthetic", false, null], ["user", "message", false, null], ["user", "synthetic", false, null],
  ]);
  expect(events("kind=all").items[2].blocks).toEqual([{ type: "text", text: "[Request interrupted by user for tool use]" }]);
  expect(events("kind=prompts").items.map(event => event.sequence)).toEqual([0, 3, 5]);
  expect(events("kind=conversation").items.map(event => event.sequence)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  expect(events("kind=message").items.map(event => event.sequence)).toEqual([0, 1, 3, 5]);
  expect(recorder.queries.list(new URLSearchParams("q=roll+it+back")).items[0]).toMatchObject({ matchCategory: "message", matchRole: "user" });
  expect(recorder.queries.list(new URLSearchParams("q=interrupted+by+user+for+tool+use")).items[0]).toMatchObject({ matchCategory: "synthetic", matchRole: "user" });
  expect((await recorder.queries.catalog()).messages).toBe(4);
});

test("version 17 indexes re-index only the recordings that hold Claude Code's interruption marker", async () => {
  const setup = await fixture();
  await setup.write("interrupted", [record("Interrupted prompt"), interruption(), record("Keep going")]);
  await setup.write("quoted", [record("Quoted prompt"), record("It printed [Request interrupted by user] and stopped")]);
  await setup.write("stopped", [record("Stopped prompt"), toolResult("sleep-call", "[Request interrupted by user for tool use]")]);
  await setup.write("plain", [record("Plain prompt"), record("Reply", { type: "assistant", message: { model: "model-a", content: "Reply" } })]);
  const before = await setup.open();
  const sessions = before.queries.list(new URLSearchParams()).items;
  const named = (title: string) => sessions.find(item => item.title === title)!;
  const interrupted = named("Interrupted prompt"), quoted = named("Quoted prompt"), stopped = named("Stopped prompt"), plain = named("Plain prompt");
  before.queries.bookmark(interrupted.id, true);
  // Indexes written before version 18 read the marker as a prompt and counted it as a message.
  before.db.query("UPDATE events SET category='message' WHERE session_id=? AND sequence=1").run(interrupted.id);
  before.db.query("UPDATE sessions SET messages=3 WHERE id=?").run(interrupted.id);
  // A re-index rewrites every event of a recording, so a marked column shows which recordings it reached.
  before.db.exec("UPDATE events SET cwd='/synthetic/stale'");
  before.db.exec("PRAGMA user_version=17");
  await before.close();
  const after = await setup.open({ scan: false });
  const version = () => after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  const cwds = (id: string) => after.db.query<{ cwd: string }, [string]>("SELECT DISTINCT cwd FROM events WHERE session_id=?").all(id).map(row => row.cwd);
  // The stored category is what the Prompts view and the message count follow; a replay page derives its own afresh.
  const categories = (id: string) => after.db.query<{ category: string }, [string]>("SELECT category FROM events WHERE session_id=? ORDER BY sequence").all(id).map(row => row.category);
  const prompts = (id: string) => after.queries.events(id, new URLSearchParams("kind=prompts")).items.map(event => event.sequence);
  expect(version()).toBe(17);
  expect([after.queries.getSession(interrupted.id)?.messageCount, categories(interrupted.id), prompts(interrupted.id)]).toEqual([3, ["message", "message", "message"], [0, 1, 2]]);
  await after.scan();
  expect(version()).toBe(22);
  expect([after.queries.getSession(interrupted.id)?.messageCount, categories(interrupted.id), prompts(interrupted.id)]).toEqual([2, ["message", "synthetic", "message"], [0, 2]]);
  expect(after.queries.getSession(interrupted.id)?.bookmarked).toBe(true);
  expect(cwds(interrupted.id)).toEqual(["/synthetic/project"]);
  // A prompt that quotes the marker is re-read and stays a prompt; a tool result holding the message is a tool record,
  // so its recording is left alone, like one without the marker.
  expect([after.queries.getSession(quoted.id)?.messageCount, cwds(quoted.id), categories(quoted.id)]).toEqual([2, ["/synthetic/project"], ["message", "message"]]);
  expect([after.queries.getSession(stopped.id)?.decisionCount, cwds(stopped.id)]).toEqual([1, ["/synthetic/stale"]]);
  expect(cwds(plain.id)).toEqual(["/synthetic/stale"]);
});

const denial = "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
const toolResult = (id: string, content: string, is_error = true) => record("", { message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });

// Claude Code 2.1.30x files a decided result's kind as `toolDenialKind` on the record that holds it.
const kinded = (id: string, content: string, toolDenialKind: string) => record("", { toolDenialKind, message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: true }] } });
const skipped = "[Tool call skipped: the turn ended to deliver the message that follows before this call ran. Nothing refused it; re-run it if still needed.]";

test("version 16 indexes count API errors and decisions in place and re-index only the recordings whose results Claude Code filed by kind or version 17 first reads as decisions", async () => {
  const setup = await fixture();
  await setup.write("kinded", [record("Deploy the release"), kinded("deploy-call", "Deploys are frozen until Monday.", "permission-rule")]);
  await setup.write("skipped", [record("Run the batch"), toolResult("batch-call", skipped)]);
  await setup.write("retried", [record("Retry the request"), apiRetry("r1", "2026-09-20T12:00:05Z")]);
  await setup.write("cancelled", [record("Clean the install"), toolResult("rm-call", denial)]);
  await setup.write("failed", [record("Run the tests"), toolResult("test-call", "1 fail")]);
  await setup.write("overloaded", [record("Fix the login test"), apiError("a1", "u1", "2026-09-20T12:00:05Z"), toolResult("rm-call", denial), toolResult("test-call", "1 fail")]);
  await setup.write("twice", [record("Clean twice"), record("", { message: { content: [
    { type: "tool_result", tool_use_id: "rm-1", content: denial, is_error: true }, { type: "tool_result", tool_use_id: "rm-2", content: denial, is_error: true },
  ] } })]);
  const before = await setup.open();
  const sessions = Object.fromEntries(before.queries.list(new URLSearchParams()).items.map(session => [session.title, session.id]));
  before.queries.bookmark(sessions["Deploy the release"], true);
  // Indexes written before version 17 read no kind, so a rule's denial in its own words, and a skipped call, were failures,
  // and the stored result kept no kind; a retry banner was an error for its level.
  for (const title of ["Deploy the release", "Run the batch", "Retry the request"]) {
    before.db.query("UPDATE events SET error=1, decision=0 WHERE session_id=? AND sequence=1").run(sessions[title]);
    before.db.query("UPDATE sessions SET errors=1 WHERE id=?").run(sessions[title]);
  }
  before.db.exec("UPDATE tool_results SET raw=json_remove(raw,'$.toolDenialKind')");
  // Nor did they count API errors or decisions apart.
  before.db.exec("ALTER TABLE sessions DROP COLUMN api_errors; ALTER TABLE sessions DROP COLUMN decisions");
  // A re-index rewrites every event of a recording, so a marked column shows which recordings it reached.
  before.db.exec("UPDATE events SET cwd='/synthetic/stale'");
  before.db.exec("PRAGMA user_version=16");
  await before.close();
  const after = await setup.open({ scan: false });
  const version = () => after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  const cwds = (id: string) => after.db.query<{ cwd: string }, [string]>("SELECT DISTINCT cwd FROM events WHERE session_id=?").all(id).map(row => row.cwd);
  const decided = (title: string) => after.queries.events(sessions[title], new URLSearchParams("kind=all&errors=1")).items.map(event => [event.error, event.decision]);
  expect(version()).toBe(16);
  expect(after.queries.getSession(sessions["Deploy the release"])?.errorCount).toBe(1);
  await after.scan();
  expect(version()).toBe(22);
  for (const title of ["Deploy the release", "Run the batch", "Retry the request"]) expect(cwds(sessions[title])).toEqual(["/synthetic/project"]);
  expect(after.queries.getSession(sessions["Retry the request"])?.errorCount).toBe(0);
  // A decision an earlier build recognized keeps its flag and takes its new label from the stored record, unread.
  for (const title of ["Clean the install", "Run the tests", "Fix the login test", "Clean twice"]) expect(cwds(sessions[title])).toEqual(["/synthetic/stale"]);
  expect(["Deploy the release", "Run the batch", "Clean the install", "Run the tests"].map(title => after.queries.getSession(sessions[title])?.errorCount)).toEqual([0, 0, 0, 1]);
  // The counts are filled from the stored flags, read or not, with every stopped result in a decided record counted.
  const counts = (title: string) => { const session = after.queries.getSession(sessions[title])!; return [session.errorCount, session.apiErrorCount, session.decisionCount]; };
  expect(["Deploy the release", "Clean the install", "Run the tests", "Fix the login test", "Clean twice"].map(counts)).toEqual([[0, 0, 1], [0, 0, 1], [1, 0, 0], [2, 1, 1], [0, 0, 2]]);
  expect(["Deploy the release", "Run the batch", "Clean the install", "Run the tests"].map(decided)).toEqual([[[false, "denied"]], [[false, "cancelled"]], [[false, "cancelled"]], [[true, null]]]);
  expect(after.queries.results(sessions["Deploy the release"], ["deploy-call"])["deploy-call"]).toMatchObject({ is_error: true, toolDenialKind: "permission-rule" });
  expect(after.queries.getSession(sessions["Deploy the release"])?.bookmarked).toBe(true);
});

test("an API request's copies of an /add-dir command and its output add no folder", async () => {
  const setup = await fixture();
  await setup.write("add-dir-copies", [
    record("Start"),
    requestBlob("hash-command", { role: "user", content: "<command-name>/add-dir</command-name>\n<command-message>add-dir</command-message>\n<command-args>/synthetic/shared</command-args>" }),
    requestBlob("hash-output", { role: "user", content: "<local-command-stdout>Added /synthetic/shared as a working directory for this session</local-command-stdout>" }),
    apiRequest(["hash-command", "hash-output"]),
  ]);
  const recorder = await setup.open();
  const session = recorder.queries.list(new URLSearchParams()).items[0];
  const summary = recorder.queries.summary(session.id, new URLSearchParams("kind=all"));
  expect(summary.folders.map(folder => [folder.path, Boolean(folder.working), Boolean(folder.added)])).toEqual([["/synthetic/project", true, false]]);
});

// Claude Code 2.1.30x keeps its own session state in the recording: `last-prompt` and `atis-latch` after every turn,
// without timestamps, a timestamped `queue-operation` when a prompt is queued, and settings such as `cost-state`. The
// first two copy the prompt a user record holds.
const sessionState = (type: string, fields: Record<string, unknown> = {}) => ({ type, sessionId: "synthetic", ...fields });
const turnState = (prompt: string) => [sessionState("last-prompt", { lastPrompt: prompt, leafUuid: "leaf" }), sessionState("atis-latch", { atis: "" })];

test("version 16 indexes retitle recordings by Claude Code's title precedence without rescanning them", async () => {
  const setup = await fixture();
  await setup.write("summarized", [sessionState("summary", { summary: "Earlier work on the Larkspur parser", leafUuid: "leaf" }), record("Summarized prompt")]);
  await setup.write("agent", [record("Review the release"), sessionState("custom-title", { customTitle: "Release" }), sessionState("agent-name", { agentName: "Release reviewer" })]);
  await setup.write("renamed", [record("Fix it"), sessionState("custom-title", { customTitle: "Custom" }), sessionState("ai-title", { aiTitle: "Generated" })]);
  await setup.write("legacy", [record("Prompt", { customTitle: "Custom on a prompt" })]);
  // Claude Code's transcript writer stamps a teammate's `agentName` on every record of its session, with no `agent-name` record.
  await setup.write("teammate", [record("Teammate prompt", { agentName: "Harbor teammate", teamName: "harbor" }), record("Second teammate prompt", { agentName: "Harbor teammate", teamName: "harbor" })]);
  await setup.write("plain", [record("Plain prompt")]);
  const before = await setup.open();
  const ids: Record<string, string> = Object.fromEntries(before.queries.list(new URLSearchParams()).items.map(session => [session.source.replace(/\.jsonl$/, "").split(/[\\/]/).at(-1), session.id]));
  before.queries.bookmark(ids.agent, true);
  // Indexes written before version 17 ignored agent names and summaries, let the latest custom or AI title win, and kept 1
  // for any explicit title.
  const stored = before.db.query("UPDATE sessions SET title=?, named=? WHERE id=?");
  stored.run("Summarized prompt", 0, ids.summarized);
  stored.run("Release", 1, ids.agent);
  stored.run("Generated", 1, ids.renamed);
  stored.run("Custom on a prompt", 1, ids.legacy);
  stored.run("Teammate prompt", 0, ids.teammate);
  // A re-index rewrites every event of a recording, so a marked column shows which recordings it reached.
  before.db.exec("UPDATE events SET cwd='/synthetic/stale'");
  before.db.exec("PRAGMA user_version=16");
  await before.close();
  const after = await setup.open({ scan: false });
  const version = () => after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  const titles = () => Object.fromEntries(Object.entries(ids).map(([key, id]) => [key, after.queries.getSession(id)!.title]));
  const named = () => Object.fromEntries(after.db.query<{ id: string; named: number }, []>("SELECT id, named FROM sessions").all().map(row => [Object.keys(ids).find(key => ids[key] === row.id), row.named]));
  const cwds = (id: string) => after.db.query<{ cwd: string }, [string]>("SELECT DISTINCT cwd FROM events WHERE session_id=?").all(id).map(row => row.cwd);
  expect(version()).toBe(16);
  expect(titles().agent).toBe("Release");
  await after.scan();
  expect(version()).toBe(22);
  expect(titles()).toEqual({ summarized: "Earlier work on the Larkspur parser", agent: "Release reviewer", renamed: "Custom", legacy: "Custom on a prompt", teammate: "Harbor teammate", plain: "Plain prompt" });
  expect(named()).toEqual({ summarized: 1, agent: 4, renamed: 3, legacy: 3, teammate: 4, plain: 0 });
  for (const id of Object.values(ids)) expect(cwds(id)).toEqual(["/synthetic/stale"]);
  expect(after.queries.getSession(ids.agent)?.bookmarked).toBe(true);
  // The stored rank keeps a later AI title from replacing a custom title an earlier build kept as 1.
  await appendFile(join(setup.folder, "legacy.jsonl"), JSON.stringify(sessionState("ai-title", { aiTitle: "Generated later" })) + "\n");
  await after.scan();
  expect(titles().legacy).toBe("Custom on a prompt");
});

test("session state records index as notes without blocks or their copies of the prompt", async () => {
  const setup = await fixture();
  const prompt = "Rename the Saltmarsh helper";
  await setup.write("state", [
    sessionState("queue-operation", { operation: "enqueue", timestamp: "2026-09-20T11:59:59Z", content: prompt }),
    record(prompt),
    record("", { type: "assistant", timestamp: "2026-09-20T12:00:01Z", message: { model: "model-a", content: [{ type: "text", text: "Renaming it now" }] } }),
    ...turnState(prompt),
    sessionState("cost-state", { totalCostUSD: 0.42, totalInputTokens: 1200 }),
    sessionState("permission-mode", { mode: "acceptEdits" }),
    record("", { type: "assistant", timestamp: "2026-09-20T12:00:02Z", message: { model: "model-a", content: [{ type: "text", text: "Done" }] } }),
    ...turnState(prompt),
  ]);
  await setup.write("plain", [record("Saltmarsh plain prompt")]);
  const recorder = await setup.open();
  const session = recorder.queries.list(new URLSearchParams()).items.find(item => item.title === prompt)!;
  const all = recorder.queries.events(session.id, new URLSearchParams("kind=all"));
  expect(all.total).toBe(10);
  const state = all.items.filter(event => event.type !== "user" && event.type !== "assistant");
  expect(state.map(event => [event.type, event.category, event.role, event.blocks.length, event.timestamp])).toEqual([
    ["queue-operation", "system", "system", 0, "2026-09-20T11:59:59.000Z"],
    ["last-prompt", "system", "system", 0, ""], ["atis-latch", "system", "system", 0, ""],
    ["cost-state", "system", "system", 0, ""], ["permission-mode", "system", "system", 0, ""],
    ["last-prompt", "system", "system", 0, ""], ["atis-latch", "system", "system", 0, ""],
  ]);
  // The prompt copies are left out of the searchable text; the rest of each record, and the whole raw record, stay.
  expect(state.map(event => event.text.includes("Saltmarsh"))).toEqual(Array(7).fill(false));
  expect(state[0].text).toBe("type: queue-operation\nsessionId: synthetic\noperation: enqueue\ntimestamp: 2026-09-20T11:59:59Z");
  expect(state[4].text).toBe("type: permission-mode\nsessionId: synthetic\nmode: acceptEdits");
  expect(state[1].raw.lastPrompt).toBe(prompt);
  expect(recorder.queries.matches(session.id, new URLSearchParams("kind=all&find=Saltmarsh")).items.map(item => item.sequence)).toEqual([1]);
  expect(recorder.queries.matches(session.id, new URLSearchParams("kind=all&find=acceptEdits")).items.map(item => item.sequence)).toEqual([6]);
  expect(recorder.queries.events(session.id, new URLSearchParams("kind=conversation")).items.map(event => event.sequence)).toEqual([1, 2, 7]);
  // Library search ranks the prompt itself, so the replay opens on Conversation at the prompt rather than at a note.
  const hit = recorder.queries.list(new URLSearchParams("q=Saltmarsh")).items.find(item => item.id === session.id)!;
  expect([hit.matchEventId, hit.matchCategory, hit.matchRole, hit.snippet]).toEqual([all.items[1].id, "message", "user", prompt]);
  // Every record still counts as a record, as it does for API request copies; messages and tools count the transcript.
  expect([session.eventCount, session.messageCount, session.toolCount]).toEqual([10, 3, 0]);
  expect([session.startedAt, session.updatedAt]).toEqual(["2026-09-20T11:59:59.000Z", "2026-09-20T12:00:02.000Z"]);
});

// Claude Code names the version that wrote a record on its transcript records. A newer Claude Code may write a record
// type, a `system` subtype, or an `attachment` type this build does not know, and its type can be any string.
const formatRecords = () => [
  record("Check the recording format", { version: "2.1.296" }),
  sessionState("file-history-snapshot", { messageId: "m1", snapshot: { messageId: "m1", trackedFileBackups: {} }, isSnapshotUpdate: false }),
  sessionState("summary", { summary: "Earlier work on the Larkspur parser", leafUuid: "leaf" }),
  record("", { type: "assistant", version: "2.1.302", timestamp: "2026-09-20T12:00:01Z", message: { model: "model-a", content: [{ type: "text", text: "Checked" }] } }),
  sessionState("future-record", { version: "2.1.302", content: "Pinecrest arrives in a future record" }),
  sessionState("system", { subtype: "future_notice", version: "2.1.302", timestamp: "2026-09-20T12:00:02Z", content: "A notice from a newer Claude Code", level: "info" }),
  sessionState("attachment", { version: "2.1.302", timestamp: "2026-09-20T12:00:03Z", attachment: { type: "future_reminder" } }),
  sessionState("Rename the helper"),
  sessionState("system", { subtype: "turn_duration", durationMs: 1000, version: "latest", timestamp: "2026-09-20T12:00:04Z" }),
];

test("records are filed by Claude Code's policy, unrecognized kinds are counted, and the Claude Code version is indexed", async () => {
  const setup = await fixture();
  const formats = await setup.write("formats", formatRecords());
  await setup.write("plain", [record("Plain prompt", { version: "2.1.278" })]);
  const recorder = await setup.open();
  const session = (name: string) => recorder.queries.list(new URLSearchParams()).items.find(item => item.source.endsWith(`${name}.jsonl`))!;
  const checked = session("formats");
  // The last version named wins, as the model does, and a value without the shape of a version is ignored.
  expect([checked.version, checked.unrecognizedCount, session("plain").version, session("plain").unrecognizedCount]).toEqual(["2.1.302", 4, "2.1.278", 0]);
  // Bookkeeping and state add no blocks, messages, or tool calls; unrecognized records keep their system cards.
  const all = recorder.queries.events(checked.id, new URLSearchParams("kind=all"));
  expect(all.items.map(event => [event.type, event.category, event.blocks.length])).toEqual([
    ["user", "message", 1], ["file-history-snapshot", "system", 0], ["summary", "system", 0], ["assistant", "message", 1],
    ["future-record", "system", 1], ["system", "system", 1], ["attachment", "system", 0], ["Rename the helper", "system", 0], ["system", "system", 0],
  ]);
  expect([checked.eventCount, checked.messageCount, checked.toolCount]).toEqual([9, 2, 0]);
  expect(recorder.queries.events(checked.id, new URLSearchParams("kind=conversation")).items.map(event => event.sequence)).toEqual([0, 3]);
  expect(all.items[4].text).toContain("Pinecrest");
  // A `summary` exists nowhere else, so its text stays searchable.
  expect(all.items[2].text).toContain("Larkspur");
  expect(recorder.queries.list(new URLSearchParams("q=Larkspur")).items.map(item => item.id)).toEqual([checked.id]);
  // Only kinds with the shape of an identifier are named; the record whose type is free text still counts.
  const catalog = await recorder.queries.catalog();
  expect([catalog.versions, catalog.unrecognizedRecords, catalog.unrecognizedKinds]).toEqual([
    ["2.1.302", "2.1.296", "2.1.278"], 4, ["attachment:future_reminder", "system:future_notice", "type:future-record"],
  ]);
  const matching = (version: string) => recorder.queries.list(new URLSearchParams({ version })).items.map(item => item.id);
  expect([matching("2.1.296"), matching("2.1.278"), matching("latest")]).toEqual([[checked.id], [session("plain").id], []]);
  // An appended record adds to the count, and a newer version replaces the stored one.
  await appendFile(formats, JSON.stringify(sessionState("future-record", { version: "2.1.303" })) + "\n");
  await recorder.scan();
  expect(recorder.queries.getSession(checked.id)).toMatchObject({ version: "2.1.303", unrecognizedCount: 5 });
  expect((await recorder.queries.catalog()).versions[0]).toBe("2.1.303");
});

test("a rewritten recording keeps no version or unrecognized record it no longer holds", async () => {
  const setup = await fixture();
  const formats = await setup.write("formats", formatRecords());
  const recorder = await setup.open();
  const id = recorder.queries.list(new URLSearchParams()).items[0].id;
  const facets = () => recorder.db.query<{ facet: string }, [string]>(`SELECT kind || '=' || value AS facet FROM session_facets
    WHERE session_id=? AND kind IN ('version','unrecognized') ORDER BY facet`).all(id).map(row => row.facet);
  expect(facets()).toEqual(["unrecognized=attachment:future_reminder", "unrecognized=system:future_notice", "unrecognized=type:future-record", "version=2.1.296", "version=2.1.302"]);
  // A file no longer than the one indexed is read again from its start.
  await writeFile(formats, JSON.stringify(record("Rewritten prompt", { version: "2.1.278" })) + "\n");
  await recorder.scan();
  expect(recorder.queries.getSession(id)).toMatchObject({ version: "2.1.278", unrecognizedCount: 0 });
  expect(facets()).toEqual(["version=2.1.278"]);
  expect(await recorder.queries.catalog()).toMatchObject({ versions: ["2.1.278"], unrecognizedRecords: 0, unrecognizedKinds: [] });
  await writeFile(formats, JSON.stringify(record("Unversioned prompt")) + "\n");
  await recorder.scan();
  expect(recorder.queries.getSession(id)).toMatchObject({ version: "", unrecognizedCount: 0 });
  expect(facets()).toEqual([]);
});

test("the catalog lists the newest Claude Code versions however many the recordings name", async () => {
  const setup = await fixture();
  // In string order every 1.0.x version sorts before 9.0.0, which a limit taken in that order would leave out.
  await setup.write("versions", [...Array.from({ length: facetLimit + 5 }, (_, index) => record(`Prompt ${index}`, { version: `1.0.${index}` })), record("Newest", { version: "9.0.0" })]);
  const catalog = await (await setup.open()).queries.catalog();
  expect([catalog.versions.length, catalog.facetsLimited]).toEqual([facetLimit, true]);
  expect(catalog.versions.slice(0, 3)).toEqual(["9.0.0", `1.0.${facetLimit + 4}`, `1.0.${facetLimit + 3}`]);
});

// Claude Code 2.1.27x and later end each turn with a timestamped `system` record of subtype `turn_duration`. Their sum is
// the time Claude Code worked; the recorded span still counts the pauses between turns.
const turnDuration = (durationMs: unknown, timestamp: string, extra: Record<string, unknown> = {}) =>
  ({ type: "system", subtype: "turn_duration", durationMs, messageCount: 4, isMeta: false, uuid: `turn-${timestamp}`, sessionId: "synthetic", cwd: "/synthetic/project", timestamp, ...extra });

test("active time sums the turn durations Claude Code measured and ranks recordings by it", async () => {
  const setup = await fixture();
  // Open for a day, worked for under six minutes.
  const worked = await setup.write("worked", [
    record("Worked", { timestamp: "2026-09-20T12:00:00Z" }), turnDuration(120_000, "2026-09-20T12:02:00Z"),
    record("Later", { timestamp: "2026-09-21T11:56:00Z" }), turnDuration(216_000, "2026-09-21T12:00:00Z"),
  ]);
  // A long single turn in a short recording, with a second record whose duration Claude Code's own bounds reject.
  await setup.write("brief", [record("Brief", { timestamp: "2026-09-22T09:00:00Z" }), turnDuration(500_000, "2026-09-22T09:08:20Z"), turnDuration("soon", "2026-09-22T09:08:21Z", { messageCount: "many" })]);
  await setup.write("older", [record("Older", { timestamp: "2026-09-10T09:00:00Z" }), record("Ended", { timestamp: "2026-09-10T15:00:00Z" })]);
  const recorder = await setup.open();
  const titles = (sort: string) => recorder.queries.list(new URLSearchParams({ sort })).items.map(item => item.title);
  const session = (title: string) => recorder.queries.list(new URLSearchParams()).items.find(item => item.title === title)!;
  expect(session("Worked").activeTime).toEqual({ durationMs: 336_000, turns: 2 });
  expect(session("Brief").activeTime).toEqual({ durationMs: 500_000, turns: 2 });
  expect(session("Older").activeTime).toBeNull();
  // Active time orders by measured work, with unmeasured recordings last; the span still ranks the day-long recording first.
  expect(titles("active")).toEqual(["Brief", "Worked", "Older"]);
  expect(titles("duration")).toEqual(["Worked", "Older", "Brief"]);
  // The record is a system record with its timestamp, kept out of the conversation; every record still counts as a record.
  const timed = session("Worked");
  const all = recorder.queries.events(timed.id, new URLSearchParams("kind=all"));
  expect(all.items.filter(event => event.type === "system").map(event => [event.category, event.role, event.blocks.length, event.timestamp, event.raw.durationMs]))
    .toEqual([["system", "system", 0, "2026-09-20T12:02:00.000Z", 120_000], ["system", "system", 0, "2026-09-21T12:00:00.000Z", 216_000]]);
  expect(recorder.queries.events(timed.id, new URLSearchParams("kind=conversation")).items.map(event => event.sequence)).toEqual([0, 2]);
  expect([timed.eventCount, timed.messageCount]).toEqual([4, 2]);
  // An appended turn adds to the stored sum.
  await appendFile(worked, [record("Again", { timestamp: "2026-09-21T12:30:00Z" }), turnDuration(60_000, "2026-09-21T12:31:00Z")].map(value => JSON.stringify(value)).join("\n") + "\n");
  await recorder.scan();
  expect(recorder.queries.getSession(timed.id)?.activeTime).toEqual({ durationMs: 396_000, turns: 3 });
});

// Versions 8 to 15 each once re-read only the recordings a predicate over the stored events selected. The one step that
// replaced them marks every recording, so an index at any of those versions is re-read in full, and the tables and
// columns the later versions added come back through the constructor's shape checks before the scan fills them.
test("indexes below version 15 re-index every recording, whatever the replaced steps once selected", async () => {
  for (const from of [8, 9, 10, 11, 12, 13, 14]) {
    const setup = await fixture();
    await setup.write("measured", [record("Price the work"), turnDuration(90_000, "2026-09-20T12:01:30Z"),
      sessionState("cost-state", { totalCostUSD: 1.27, totalAPIDuration: 45_000, totalToolDuration: 5_000, modelUsage: { "claude-opus-5[1m]": { outputTokens: 300, costUSD: 1.27 } } })]);
    await setup.write("plain", [record("Plain prompt")]);
    const before = await setup.open();
    const sessions = Object.fromEntries(before.queries.list(new URLSearchParams()).items.map(session => [session.title, session.id]));
    before.queries.bookmark(sessions["Price the work"], true);
    // Indexes written before version 13 kept no `session_costs` table, and before version 14 no turn counters or measured time.
    if (from < 13) before.db.exec("DROP TABLE session_costs");
    else if (from < 14) before.db.exec("ALTER TABLE session_costs DROP COLUMN api_ms; ALTER TABLE session_costs DROP COLUMN tool_ms");
    if (from < 14) before.db.exec("ALTER TABLE sessions DROP COLUMN turns; ALTER TABLE sessions DROP COLUMN active_ms");
    // A re-index rewrites every event of a recording, so a marked column shows which recordings it reached.
    before.db.exec("UPDATE events SET cwd='/synthetic/stale'");
    before.db.exec(`PRAGMA user_version=${from}`);
    await before.close();
    const after = await setup.open({ scan: false });
    const version = () => after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
    const cwds = (id: string) => after.db.query<{ cwd: string }, [string]>("SELECT DISTINCT cwd FROM events WHERE session_id=?").all(id).map(row => row.cwd);
    expect(version()).toBe(from);
    // Until the scan, the row holds what the index of that version could: no cost before 13, no durations before 14.
    expect(after.queries.getSession(sessions["Price the work"])).toMatchObject({ activeTime: from < 14 ? null : { durationMs: 90_000, turns: 1 },
      recordedCost: from < 13 ? null : { costUSD: 1.27, apiDurationMs: from < 14 ? null : 45_000, toolDurationMs: from < 14 ? null : 5_000 } });
    await after.scan();
    expect(version()).toBe(22);
    for (const id of Object.values(sessions)) expect(cwds(id)).not.toContain("/synthetic/stale");
    expect(after.queries.getSession(sessions["Price the work"])).toMatchObject({ bookmarked: true, activeTime: { durationMs: 90_000, turns: 1 },
      recordedCost: { costUSD: 1.27, apiDurationMs: 45_000, toolDurationMs: 5_000, models: { "claude-opus-5": { outputTokens: 300, costUSD: 1.27 } } } });
    expect(after.queries.getSession(sessions["Plain prompt"])).toMatchObject({ bookmarked: false, activeTime: null, recordedCost: null });
  }
});

test("version 15 indexes fill the Claude Code version and unrecognized records in place", async () => {
  const setup = await fixture();
  await setup.write("formats", formatRecords().filter(entry => entry.type !== "summary"));
  await setup.write("plain", [record("Plain prompt", { version: "2.1.278" }), sessionState("attachment", { version: "2.1.278", attachment: { type: "hook_success" } })]);
  await setup.write("summarized", [sessionState("summary", { summary: "Earlier work on the Larkspur parser", leafUuid: "leaf" }), record("Summarized prompt")]);
  const before = await setup.open();
  const ids = Object.fromEntries(before.queries.list(new URLSearchParams()).items.map(session => [session.source.replace(/\.jsonl$/, "").split(/[\\/]/).at(-1), session.id]));
  before.queries.bookmark(ids.formats, true);
  // Indexes written before version 16 kept no version and counted no unrecognized records.
  before.db.exec("DELETE FROM session_facets WHERE kind IN ('version','unrecognized'); UPDATE sessions SET version='', unrecognized=0");
  // A re-index rewrites every event of a recording, so a marked column shows which recordings it reached.
  before.db.exec("UPDATE events SET cwd='/synthetic/stale'");
  before.db.exec("PRAGMA user_version=15");
  await before.close();
  const after = await setup.open({ scan: false });
  const version = () => after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  const cwds = (id: string) => after.db.query<{ cwd: string }, [string]>("SELECT DISTINCT cwd FROM events WHERE session_id=?").all(id).map(row => row.cwd);
  expect(version()).toBe(15);
  expect(after.queries.getSession(ids.formats)).toMatchObject({ version: "", unrecognizedCount: 0 });
  await after.scan();
  expect(version()).toBe(22);
  expect(after.queries.getSession(ids.formats)).toMatchObject({ bookmarked: true, version: "2.1.302", unrecognizedCount: 4 });
  expect(after.queries.getSession(ids.plain)).toMatchObject({ version: "2.1.278", unrecognizedCount: 0 });
  const catalog = await after.queries.catalog();
  expect([catalog.versions, catalog.unrecognizedRecords, catalog.unrecognizedKinds]).toEqual([
    ["2.1.302", "2.1.296", "2.1.278"], 4, ["attachment:future_reminder", "system:future_notice", "type:future-record"],
  ]);
  expect(after.queries.list(new URLSearchParams("version=2.1.296")).items.map(item => item.id)).toEqual([ids.formats]);
  // Both are filled where they are; only a recording whose `summary` an earlier build read as content is re-read.
  expect(cwds(ids.formats)).toEqual(["/synthetic/stale"]);
  expect(cwds(ids.plain)).toEqual(["/synthetic/stale"]);
  expect(cwds(ids.summarized).sort()).toEqual(["", "/synthetic/project"]);
});

test("version 19 indexes take the record types version 20 recognizes off the unrecognized count without rescanning", async () => {
  const setup = await fixture();
  const newer = [
    record("Newer prompt", { version: "2.1.349" }), sessionState("session-owner", { via: "login" }), sessionState("session-owner", { via: "login" }),
    sessionState("data-flow-records", { v: 1, records: [] }), sessionState("api-request-route", { provider: "anthropic" }), sessionState("tools-used", { tools: ["Bash"] }),
    sessionState("call-started", { timestamp: "2026-09-20T12:00:01Z", name: "Bash", toolUseId: "probe", input: { command: "bun test" } }),
    sessionState("derived-from", { v: 1, sessions: [] }), sessionState("data-flow-incomplete", { v: 1, codes: [] }), sessionState("future-record"),
  ];
  await setup.write("newer", newer);
  const swept = await setup.write("swept", [record("Swept prompt"), sessionState("session-owner", { via: "login" })]);
  await setup.write("plain", [record("Plain prompt")]);
  const before = await setup.open();
  const ids = Object.fromEntries(before.queries.list(new URLSearchParams()).items.map(session => [session.source.replace(/\.jsonl$/, "").split(/[\\/]/).at(-1), session.id]));
  // This build files the seven types as bookkeeping or state, each a note without blocks, and counts only the eighth.
  expect(before.queries.getSession(ids.newer)).toMatchObject({ unrecognizedCount: 1, eventCount: 10, messageCount: 1 });
  expect(before.queries.events(ids.newer, new URLSearchParams("kind=all")).items.map(event => [event.category, event.blocks.length])).toEqual(newer.map((_, index) => [index ? "system" : "message", index ? 0 : 1]));
  expect(before.queries.list(new URLSearchParams("q=bun test")).items.map(item => item.id)).toEqual([ids.newer]);
  // A version 19 build knew none of them, so it counted each record and listed each kind.
  const facet = before.db.query("INSERT INTO session_facets(session_id,kind,value) VALUES (?,'unrecognized',?)");
  for (const type of new Set(newer.slice(1, -1).map(entry => entry.type))) facet.run(ids.newer, `type:${type}`);
  facet.run(ids.swept, "type:session-owner");
  before.db.query("UPDATE sessions SET unrecognized=9 WHERE id=?").run(ids.newer);
  before.db.query("UPDATE sessions SET unrecognized=1 WHERE id=?").run(ids.swept);
  // One recording was marked for re-reading and then deleted by Claude Code before this build first ran.
  before.db.query("UPDATE sessions SET mtime=0, identity='' WHERE id=?").run(ids.swept);
  before.db.exec("UPDATE events SET cwd='/synthetic/stale'; PRAGMA user_version=19");
  await before.close();
  await rm(swept);
  const after = await setup.open({ scan: false });
  const version = () => after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  const cwds = (id: string) => after.db.query<{ cwd: string }, [string]>("SELECT DISTINCT cwd FROM events WHERE session_id=?").all(id).map(row => row.cwd);
  const counted = async () => { const catalog = await after.queries.catalog(); return [catalog.unrecognizedRecords, catalog.unrecognizedKinds, ...["newer", "swept", "plain"].map(name => after.queries.getSession(ids[name])!.unrecognizedCount)]; };
  expect([version(), (await counted())[0]]).toEqual([19, 10]);
  await after.scan();
  expect(version()).toBe(22);
  expect(await counted()).toEqual([1, ["type:future-record"], 1, 0, 0]);
  // Nothing was read again: the stored records are the ones the earlier build wrote, the kept recording's included.
  expect(["newer", "swept", "plain"].map(name => cwds(ids[name]))).toEqual([["/synthetic/stale"], ["/synthetic/stale"], ["/synthetic/stale"]]);
  expect(after.queries.getSession(ids.swept)).toMatchObject({ eventCount: 2, title: "Swept prompt", missingSince: expect.stringMatching(/^\d{4}-/) });
  expect(after.queries.events(ids.newer, new URLSearchParams("kind=all")).total).toBe(10);
  // The step guards itself, so running it again takes nothing more off.
  after.db.exec("PRAGMA user_version=19");
  await after.scan();
  expect([version(), ...await counted()]).toEqual([22, 1, ["type:future-record"], 1, 0, 0]);
});

// A version 20 build named a folder by the working directory as a recording spelled it, on recordings and in groups.
test("version 20 indexes key every folder in place, kept recordings included, and merge the group paths that spell one folder", async () => {
  const setup = await fixture();
  const made = (cwd: string, hour: number) => ({ cwd, timestamp: `2026-09-20T${hour}:00:00Z` });
  await setup.write("upper", [record("Upper prompt", made("C:\\work\\orbit", 12))]);
  const swept = await setup.write("lower", [record("Lower prompt", made("c:\\work\\orbit", 13))]);
  await setup.write("clone", [record("Clone prompt", made("C:\\work\\clone", 12))]);
  await setup.write("clone-lower", [record("Clone lower prompt", made("c:\\work\\clone", 11))]);
  await setup.write("posix", [record("Posix prompt", made("/work/Orbit", 12))]);
  await setup.write("posix-slash", [record("Posix slash prompt", made("/work/Orbit/", 10))]);
  await setup.write("small", [record("Small prompt", made("/work/orbit", 12))]);
  const before = await setup.open();
  const ids = Object.fromEntries(before.queries.list(new URLSearchParams()).items.map(session => [session.title, session.id]));
  before.queries.bookmark(ids["Lower prompt"], true);
  // Claude Code deleted one recording, which the index keeps as the only copy.
  await rm(swept);
  await before.scan();
  // The shape a version 20 build left: no key on a recording, the index on `cwd`, and the recorded paths in the groups.
  // The second group's rows were stored first. Each group holds two spellings of one folder, one of them a folder the
  // other group holds too, and the first holds a folder whose recordings are all gone.
  before.db.exec(`DROP INDEX sessions_folder; ALTER TABLE sessions DROP COLUMN folder; CREATE INDEX sessions_cwd ON sessions(cwd);
    ALTER TABLE group_paths DROP COLUMN spelling; INSERT INTO groups VALUES ('first','First'), ('second','Second');
    UPDATE events SET cwd='/synthetic/stale'; PRAGMA user_version=20`);
  const hold = before.db.query("INSERT INTO group_paths VALUES (?,?)");
  for (const [path, group] of [["c:\\work\\orbit", "second"], ["C:\\work\\clone", "second"], ["c:\\work\\clone", "second"],
    ["C:\\work\\orbit", "first"], ["/work/Orbit/", "first"], ["/work/Orbit", "first"], ["/work/gone", "first"]]) hold.run(path, group);
  await before.close();
  const after = await setup.open({ scan: false });
  const version = () => after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  const keys = () => Object.fromEntries(after.db.query<{ title: string; folder: string }, []>("SELECT title, folder FROM sessions").all().map(row => [row.title, row.folder]));
  const held = () => after.db.query<{ path: string; group_id: string; spelling: string }, []>("SELECT path, group_id, spelling FROM group_paths ORDER BY path").all().map(row => [row.path, row.group_id, row.spelling]);
  const grouped = async () => (await after.queries.catalog()).workspaces.map(workspace => [workspace.id, workspace.paths, workspace.count]);
  const expected = {
    keys: { "Upper prompt": "c:\\work\\orbit", "Lower prompt": "c:\\work\\orbit", "Clone prompt": "c:\\work\\clone", "Clone lower prompt": "c:\\work\\clone",
      "Posix prompt": "/work/Orbit", "Posix slash prompt": "/work/Orbit", "Small prompt": "/work/orbit" },
    // The group created first keeps the folder both groups held, and each folder keeps the spelling of its first row.
    held: [["/work/Orbit", "first", "/work/Orbit/"], ["/work/gone", "first", "/work/gone"], ["c:\\work\\clone", "second", "C:\\work\\clone"], ["c:\\work\\orbit", "first", "C:\\work\\orbit"]],
    // A folder is shown with the spelling of its latest recording, or of its group once it has none.
    grouped: [["first", ["/work/Orbit", "/work/gone", "c:\\work\\orbit"], 4], ["second", ["C:\\work\\clone"], 2], ["/work/orbit", ["/work/orbit"], 1]],
  };
  // The fill runs before the port binds, so a request answered before the first scan already finds every key.
  expect([version(), keys(), held(), await grouped()]).toEqual([20, expected.keys, expected.held, expected.grouped]);
  expect(after.queries.list(new URLSearchParams({ workspace: "first", cwd: "C:/WORK/orbit" })).total).toBe(2);
  await after.scan();
  expect([version(), keys(), held(), await grouped()]).toEqual([22, expected.keys, expected.held, expected.grouped]);
  // No recording is lost to the merge: both spellings' recordings list under the group that kept the folder.
  expect(after.queries.list(new URLSearchParams({ workspace: "first" })).items.map(session => session.title).sort()).toEqual(["Lower prompt", "Posix prompt", "Posix slash prompt", "Upper prompt"]);
  expect(after.queries.list(new URLSearchParams({ workspace: "second" })).total).toBe(2);
  // Nothing was read again or marked for it: the stored records are the ones the earlier build wrote, and the kept
  // recording, which no file can fill, has its key, its mark, its bookmark, and the working directory it recorded.
  expect(after.db.query<{ cwd: string }, []>("SELECT DISTINCT cwd FROM events").all()).toEqual([{ cwd: "/synthetic/stale" }]);
  expect(after.db.query<{ marked: number }, []>("SELECT count(*) AS marked FROM sessions WHERE mtime=0 OR identity=''").get()!.marked).toBe(0);
  expect(after.queries.getSession(ids["Lower prompt"])).toMatchObject({ cwd: "c:\\work\\orbit", eventCount: 1, bookmarked: true, groupId: "first", missingSince: expect.stringMatching(/^\d{4}-/) });
  expect(after.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('sessions_cwd','sessions_folder')").all()).toEqual([{ name: "sessions_folder" }]);
  // The step changes nothing on a second run.
  after.db.exec("PRAGMA user_version=20");
  await after.scan();
  expect([version(), keys(), held(), await grouped()]).toEqual([22, expected.keys, expected.held, expected.grouped]);
});

// A version 21 build filed a recording under the folder it was made in, a worktree's included.
test("version 21 indexes file worktree recordings under their repository in place, kept recordings included, and leave groups as they are", async () => {
  const setup = await fixture();
  const made = (cwd: string, hour: number) => ({ cwd, timestamp: `2026-09-20T${hour}:00:00Z` });
  const tree = "c:\\work\\harbor\\.claude\\worktrees\\feature\\src", named = "C:\\work\\harbor\\.claude\\worktrees\\agent-a1";
  await setup.write("root", [record("Root prompt", made("C:\\work\\harbor", 12))]);
  const swept = await setup.write("tree", [record("Tree prompt", made(tree, 13))]);
  await setup.write("named", [record("Named prompt", made(named, 11))]);
  await setup.write("lone", [record("Lone prompt", made("/work/tide/.claude/worktrees/agent-b2", 12))]);
  await setup.write("plain", [record("Plain prompt", made("/work/notes", 12))]);
  const before = await setup.open();
  const ids = Object.fromEntries(before.queries.list(new URLSearchParams()).items.map(session => [session.title, session.id]));
  before.queries.bookmark(ids["Tree prompt"], true);
  // Claude Code deleted one worktree recording, which the index keeps as the only copy.
  await rm(swept);
  await before.scan();
  // A group made before the change names one worktree's folder beside another folder.
  before.queries.saveGroup({ id: "held", name: "Held", paths: [named, "/work/notes"] });
  // The shape a version 21 build left: no root on a recording and no index on it.
  before.db.exec("DROP INDEX sessions_root; ALTER TABLE sessions DROP COLUMN root; UPDATE events SET cwd='/synthetic/stale'; PRAGMA user_version=21");
  await before.close();
  const after = await setup.open({ scan: false });
  const version = () => after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  const roots = () => Object.fromEntries(after.db.query<{ title: string; root: string }, []>("SELECT title, root FROM sessions").all().map(row => [row.title, row.root]));
  const held = () => after.db.query<{ path: string; group_id: string }, []>("SELECT path, group_id FROM group_paths ORDER BY path").all().map(row => [row.path, row.group_id]);
  const filed = async () => (await after.queries.catalog()).workspaces.map(workspace => [workspace.id, workspace.paths, workspace.count]).sort();
  const expected = {
    roots: { "Root prompt": "c:\\work\\harbor", "Tree prompt": "c:\\work\\harbor", "Named prompt": "c:\\work\\harbor", "Lone prompt": "/work/tide", "Plain prompt": "/work/notes" },
    held: [["/work/notes", "held"], [named.toLowerCase(), "held"]],
    // The worktree the group names stays in the group, the other follows its repository, and a repository recorded
    // only in a worktree is a workspace named for the repository.
    filed: [["/work/tide", ["/work/tide"], 1], ["c:\\work\\harbor", ["C:\\work\\harbor"], 2], ["held", ["/work/notes", named], 2]],
  };
  // The fill runs before the port binds, so a request answered before the first scan already finds every root.
  expect([version(), roots(), held(), await filed()]).toEqual([21, expected.roots, expected.held, expected.filed]);
  expect(after.queries.list(new URLSearchParams({ workspace: "C:\\work\\harbor" })).items.map(session => session.title).sort()).toEqual(["Root prompt", "Tree prompt"]);
  await after.scan();
  expect([version(), roots(), held(), await filed()]).toEqual([22, expected.roots, expected.held, expected.filed]);
  // Nothing was read again or marked for it: the stored records are the ones the earlier build wrote, and the kept
  // recording, which no file can fill, has its root, its mark, its bookmark, and the working directory it recorded.
  expect(after.db.query<{ cwd: string }, []>("SELECT DISTINCT cwd FROM events").all()).toEqual([{ cwd: "/synthetic/stale" }]);
  expect(after.db.query<{ marked: number }, []>("SELECT count(*) AS marked FROM sessions WHERE mtime=0 OR identity=''").get()!.marked).toBe(0);
  expect(after.queries.getSession(ids["Tree prompt"])).toMatchObject({ cwd: tree, workspace: "harbor", groupId: null, eventCount: 1, bookmarked: true, missingSince: expect.stringMatching(/^\d{4}-/) });
  expect(after.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='index' AND name='sessions_root'").all()).toEqual([{ name: "sessions_root" }]);
  // The step changes nothing on a second run.
  after.db.exec("PRAGMA user_version=21");
  await after.scan();
  expect([version(), roots(), held(), await filed()]).toEqual([22, expected.roots, expected.held, expected.filed]);
});

// `JSON.parse` reads a record nested more than 1000 levels deep, and the scan stores it, but SQLite's JSON functions
// throw on it. An upgrade that needs such a record re-reads its recording instead of failing every later scan.
test("version 15 and 16 indexes re-read a recording holding a record SQLite's JSON parser rejects", async () => {
  for (const from of [15, 16]) {
    const setup = await fixture();
    const nested = JSON.parse("[".repeat(1200) + "]".repeat(1200));
    await setup.write("deep", [record("Deeply nested", { version: "2.1.296" }), record("", { type: "assistant", version: "2.1.302", isApiErrorMessage: true, error: "unknown",
      nested, message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: overloaded" }] } })]);
    await setup.write("plain", [record("Plain prompt", { version: "2.1.278" })]);
    const before = await setup.open();
    const ids = Object.fromEntries(before.queries.list(new URLSearchParams()).items.map(session => [session.source.replace(/\.jsonl$/, "").split(/[\\/]/).at(-1), session.id]));
    before.db.exec(from === 15 ? "DELETE FROM session_facets WHERE kind IN ('version','unrecognized'); UPDATE sessions SET version='', unrecognized=0, api_errors=0" : "UPDATE sessions SET api_errors=0");
    before.db.exec("UPDATE events SET cwd='/synthetic/stale'");
    before.db.exec(`PRAGMA user_version=${from}`);
    await before.close();
    const after = await setup.open({ scan: false });
    const cwds = (id: string) => after.db.query<{ cwd: string }, [string]>("SELECT DISTINCT cwd FROM events WHERE session_id=?").all(id).map(row => row.cwd);
    await after.scan();
    expect(after.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(22);
    expect([cwds(ids.deep), cwds(ids.plain)]).toEqual([["/synthetic/project"], ["/synthetic/stale"]]);
    expect(after.queries.getSession(ids.deep)).toMatchObject({ version: "2.1.302", errorCount: 1, apiErrorCount: 1 });
    expect(after.queries.getSession(ids.plain)).toMatchObject({ version: "2.1.278", errorCount: 0 });
  }
});

test("full-session replay filters precede pagination and context keeps original sequence", async () => {
  const setup = await fixture();
  await setup.write("long", Array.from({ length: 175 }, (_, index) => record(`Record ${index}`, {
    type: index % 2 === 0 ? "user" : "assistant", timestamp: index === 120 ? "2026-09-19T00:00:00Z" : "2026-09-20T12:00:00Z",
  })));
  const recorder = await setup.open();
  const session = recorder.queries.list(new URLSearchParams()).items[0];
  const events = (query: string) => recorder.queries.events(session.id, new URLSearchParams(query));
  const hit = events("q=Record+120").items[0];
  expect(hit.sequence).toBe(120);
  expect(events(`anchor=${hit.id}`).items[0].sequence).toBe(120);
  const context = events(`anchor=${hit.id}&context=1`);
  expect(context.items[0].sequence).toBe(112);
  expect(context.items[8].id).toBe(hit.id);
  expect(events("kind=responses&limit=10&offset=60").items[0].sequence).toBe(121);
  expect(events("before=2026-09-19").items[0].sequence).toBe(120);
  expect(events("offset=999999").items.at(-1)?.sequence).toBe(174);
});

test("version 4 indexes backfill investigation fields without changing source or bookmarks", async () => {
  const setup = await fixture();
  const source = await setup.write("migration", [record("Migrate"), record("", { type: "assistant", message: { model: "old-model", content: [{ type: "thinking", thinking: "Reason" }, { type: "tool_use", id: "call", name: "Read", input: {} }] } })]);
  const original = await Bun.file(source).text();
  const before = await setup.open();
  const session = before.queries.list(new URLSearchParams()).items[0];
  before.queries.bookmark(session.id, true);
  before.db.exec("DROP TABLE tool_calls; DROP INDEX events_model; DROP INDEX events_timestamp; DROP INDEX events_cwd;");
  for (const column of ["role", "timestamp", "model", "cwd", "has_thinking", "has_tools"]) before.db.exec(`ALTER TABLE events DROP COLUMN ${column}`);
  before.db.exec("PRAGMA user_version=4");
  await before.close();
  const after = await setup.open();
  expect(after.queries.events(session.id, new URLSearchParams("kind=thinking&model=old-model")).total).toBe(1);
  expect(after.queries.getSession(session.id)?.bookmarked).toBe(true);
  expect(await Bun.file(source).text()).toBe(original);
  await appendFile(source, JSON.stringify(record("", { message: { content: [{ type: "tool_result", tool_use_id: "call", content: "New result" }] } })) + "\n");
  await after.scan();
  expect(after.queries.events(session.id, new URLSearchParams("tool=Read")).total).toBe(2);
  await writeFile(source, JSON.stringify(record("Replaced")) + "\n");
  await after.scan();
  expect(after.queries.events(session.id, new URLSearchParams("tool=Read")).total).toBe(0);
  expect(after.db.query("SELECT * FROM tool_calls").all()).toEqual([]);
});

test("numeric and date bounds reject malformed and impossible values and out-of-range offsets", () => {
  expect(numericBound("0")).toBe(0);
  expect(numericBound(".25")).toBe(0.25);
  for (const value of ["", "-1", "NaN", "Infinity", "1e9", "0x10", "9007199254740992"]) expect(numericBound(value)).toBeNull();
  expect(numericBound("1.5", true)).toBeNull();
  expect(dateBound("2026-09-20", true)).toBe("2026-09-20T23:59:59.999Z");
  expect(dateBound("2026-02-30")).toBeNull();
  expect(dateBound("2026-02-30T12:00:00Z")).toBeNull();
  expect(dateBound("2026-09-20T12:00:00")).toBeNull();
  expect(dateBound("2026-09-20T12:00:00+02:00")).toBe("2026-09-20T10:00:00.000Z");
  expect(dateBound("yesterday")).toBeNull();
  expect(dateBound("2026-09-20", false, "120")).toBe("2026-09-19T22:00:00.000Z");
  expect(dateBound("2026-09-20", true, "120")).toBe("2026-09-20T21:59:59.999Z");
  expect(dateBound("2026-09-20", false, "-330")).toBe("2026-09-20T05:30:00.000Z");
  expect(dateBound("2026-09-20", true, "-840")).toBe("2026-09-21T13:59:59.999Z");
  expect(dateBound("2026-09-20", false, "840")).toBe("2026-09-19T10:00:00.000Z");
  expect(dateBound("2026-02-30", false, "120")).toBeNull();
  expect(dateBound("2026-09-20T12:00:00Z", false, "120")).toBe("2026-09-20T12:00:00.000Z");
  for (const offset of ["", "841", "-900", "1.5", "60m", " 60", "1e2", "abc", "0x10"]) {
    expect(dateBound("2026-09-20", false, offset)).toBe("2026-09-20T00:00:00.000Z");
    expect(dateBound("2026-09-20", true, offset)).toBe("2026-09-20T23:59:59.999Z");
  }
  expect(withSelectedOption(["Read", "Write"], "Custom")).toEqual(["Custom", "Read", "Write"]);
  expect(withSelectedOption(["Read", "Write"], "Read")).toEqual(["Read", "Write"]);
});

test("investigation sorts rank recorded span, failures, tool calls and titles deterministically", async () => {
  const setup = await fixture();
  await setup.write("alpha", [record("Alpha"), record("Ended", { timestamp: "2026-09-21T12:00:00Z" })]);
  await setup.write("beta", [record("Beta"), record("", { type: "assistant", message: { content: [
    { type: "tool_use", id: "first", name: "Read" }, { type: "tool_use", id: "second", name: "Write" },
  ] } })]);
  await setup.write("gamma", [record("Gamma", { is_error: true })]);
  const recorder = await setup.open();
  const first = (sort: string) => recorder.queries.list(new URLSearchParams({ sort, limit: "1" })).items[0].title;
  expect(first("duration")).toBe("Alpha");
  expect(first("errors")).toBe("Gamma");
  expect(first("tools")).toBe("Beta");
  expect(first("title")).toBe("Alpha");
  const list = recorder.queries.list(new URLSearchParams("sort=activity&limit=1&offset=1"));
  expect(list.items[0].title).toBe("Beta");
  expect(list.total).toBe(3);
});

test("facet queries reuse bounded caches and index changes invalidate only changed recordings", async () => {
  const setup = await fixture();
  const source = await setup.write("first", [record("First"), request("first", 1, "model-a")]);
  await setup.write("second", [record("Second"), request("second", 1, "model-b")]);
  const recorder = await setup.open();
  const sessions = recorder.queries.list(new URLSearchParams("sort=title")).items;
  const query = spyOn(recorder.db, "query");
  const facetQueries = () => query.mock.calls.filter(([sql]) => sql.includes("SELECT DISTINCT value FROM session_facets")).length;
  try {
    await recorder.queries.catalog();
    recorder.queries.events(sessions[0].id, new URLSearchParams());
    recorder.queries.events(sessions[1].id, new URLSearchParams());
    const initial = facetQueries();
    recorder.queries.bookmark(sessions[0].id, true);
    await recorder.queries.catalog();
    recorder.queries.events(sessions[0].id, new URLSearchParams("q=absent"));
    expect(facetQueries()).toBe(initial);
    await appendFile(source, JSON.stringify(request("new", 1, "model-new")) + "\n");
    await recorder.scan();
    recorder.queries.events(sessions[1].id, new URLSearchParams());
    expect(facetQueries()).toBe(initial);
    expect((await recorder.queries.catalog()).models).toContain("model-new");
    expect(recorder.queries.events(sessions[0].id, new URLSearchParams()).facets.models).toContain("model-new");
    expect(facetQueries()).toBe(initial + 7);
    await writeFile(source, JSON.stringify(record("Replacement")) + "\n");
    await recorder.scan();
    expect((await recorder.queries.catalog()).models).toEqual(["model-b"]);
    expect(recorder.queries.events(sessions[0].id, new URLSearchParams()).facets.models).toEqual([]);
  } finally { query.mockRestore(); }
});

test("facets bound untrusted metadata without rewriting raw records or inventing tool names", async () => {
  const setup = await fixture();
  const records = Array.from({ length: 230 }, (_, index) => record("", { type: "assistant", message: {
    model: `model-${String(index).padStart(3, "0")}`, content: [{ type: "tool_use", id: `call-${index}`, name: `Tool-${String(index).padStart(3, "0")}`, input: {} }],
  } }));
  records.push(record("", { type: "assistant", message: { model: "x".repeat(1000), content: [
    { type: "tool_use", id: "malformed", name: "Read\nWrite" }, { type: "tool_use", id: "oversized", name: "X".repeat(1000) },
  ] } }));
  const source = await setup.write("bounded", records);
  const original = await Bun.file(source).text();
  const recorder = await setup.open();
  const catalog = await recorder.queries.catalog();
  expect(catalog.models).toHaveLength(200);
  expect(catalog.toolsUsed).toHaveLength(200);
  expect(catalog.facetsLimited).toBe(true);
  expect(catalog.toolsUsed).not.toContain("Read");
  expect(recorder.queries.list(new URLSearchParams("tool=Read")).total).toBe(0);
  expect(recorder.queries.list(new URLSearchParams({ tool: "Read\nWrite" })).total).toBe(0);
  const session = recorder.queries.list(new URLSearchParams()).items[0];
  const events = recorder.queries.events(session.id, new URLSearchParams());
  expect(events.facets.limited).toBe(true);
  expect(events.facets.tools).toHaveLength(200);
  expect(recorder.queries.events(session.id, new URLSearchParams({ tool: "Read\nWrite" })).total).toBe(0);
  expect(recorder.queries.events(session.id, new URLSearchParams("tool=Tool-229")).total).toBe(1);
  expect(recorder.queries.events(session.id, new URLSearchParams("q=malformed")).items[0].toolNames).toContain("Read\nWrite");
  expect(await Bun.file(source).text()).toBe(original);
});

test("literal missing-effort text never aliases the separate missing-data filter", async () => {
  const setup = await fixture();
  await setup.write("missing", [record("Missing"), request("missing", 1)]);
  await setup.write("literal", [record("Literal"), request("literal", 1, "unknown-model", "__missing__")]);
  const recorder = await setup.open();
  expect(recorder.queries.list(new URLSearchParams("effort=__missing__")).items.map(session => session.title)).toEqual(["Literal"]);
  expect(recorder.queries.list(new URLSearchParams("effortMissing=1")).items.map(session => session.title)).toEqual(["Missing"]);
  expect(recorder.queries.list(new URLSearchParams("effortMissing=1&effort=__missing__")).total).toBe(0);
  expect((await recorder.queries.catalog()).efforts).toEqual(["__missing__"]);
});

// 23:30 on Tuesday 13 October and 00:30 on Wednesday in a +02:00 zone, which are both Tuesday in UTC.
const lateTuesday = "2026-10-13T21:30:00Z", earlyWednesday = "2026-10-13T22:30:00Z";
const localDay = (date: string, offset = "120") => `after=${date}&before=${date}&afterTz=${offset}&beforeTz=${offset}`;
const invalidOffsets = ["abc", "900", "-841", "1.5", ""];

test("library date bounds fall on the reader's local calendar days", async () => {
  const setup = await fixture();
  await setup.write("tuesday", [record("Late Tuesday", { timestamp: lateTuesday })]);
  await setup.write("wednesday", [record("Early Wednesday", { timestamp: earlyWednesday })]);
  const recorder = await setup.open();
  const titles = (query: string) => recorder.queries.list(new URLSearchParams(query)).items.map(session => session.title).sort();
  expect(titles(localDay("2026-10-13"))).toEqual(["Late Tuesday"]);
  expect(titles(localDay("2026-10-14"))).toEqual(["Early Wednesday"]);
  expect(titles("after=2026-10-14&afterTz=120")).toEqual(["Early Wednesday"]);
  expect(titles("before=2026-10-13&beforeTz=120")).toEqual(["Late Tuesday"]);
  expect(titles(localDay("2026-10-13", "-240"))).toEqual(["Early Wednesday", "Late Tuesday"]);
  expect(titles("after=2026-10-13&before=2026-10-13")).toEqual(["Early Wednesday", "Late Tuesday"]);
  for (const offset of invalidOffsets) {
    expect(titles(localDay("2026-10-13", offset))).toEqual(["Early Wednesday", "Late Tuesday"]);
    expect(titles(localDay("2026-10-14", offset))).toEqual([]);
  }
});

test("replay date bounds fall on local days for records, the timeline, and find matches", async () => {
  const setup = await fixture();
  await setup.write("midnight", [
    record("Monday day prompt", { timestamp: "2026-10-12T10:00:00Z" }),
    record("Late Tuesday day prompt", { timestamp: lateTuesday }),
    record("Early Wednesday day prompt", { timestamp: earlyWednesday }),
  ]);
  const recorder = await setup.open();
  const id = recorder.queries.list(new URLSearchParams()).items[0].id;
  const sequences = (query: string) => recorder.queries.events(id, new URLSearchParams(`kind=all&${query}`)).items.map(event => event.sequence);
  const timeline = (query: string) => {
    const result = recorder.queries.timeline(id, new URLSearchParams(`kind=all&${query}`));
    return result.buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  };
  const matches = (query: string) => recorder.queries.matches(id, new URLSearchParams(`kind=all&find=day&${query}`)).items.map(match => match.sequence);
  expect(sequences(localDay("2026-10-13"))).toEqual([1]);
  expect(sequences(localDay("2026-10-14"))).toEqual([2]);
  expect(timeline(localDay("2026-10-13"))).toBe(1);
  expect(timeline(localDay("2026-10-14"))).toBe(1);
  expect(matches(localDay("2026-10-13"))).toEqual([1]);
  expect(matches(localDay("2026-10-14"))).toEqual([2]);
  expect(sequences("after=2026-10-13&afterTz=120")).toEqual([1, 2]);
  expect(sequences("before=2026-10-13&beforeTz=120")).toEqual([0, 1]);
  for (const offset of invalidOffsets) {
    expect(sequences(localDay("2026-10-13", offset))).toEqual([1, 2]);
    expect(timeline(localDay("2026-10-13", offset))).toBe(2);
    expect(matches(localDay("2026-10-13", offset))).toEqual([1, 2]);
    expect(sequences(localDay("2026-10-14", offset))).toEqual([]);
  }
});
