import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "./harness";
import { recorder } from "./server";

const folder = resolve(".blackbox/e2e/projects/browser-regressions");
const lines = (records: unknown[]) => records.map(entry => JSON.stringify(entry)).join("\n") + "\n";
const record = (session: string, text: string, sequence: number, extra: Record<string, unknown> = {}) => ({
  uuid: `${session}-${sequence}`, type: sequence % 2 ? "assistant" : "user", cwd: "/synthetic/browser-tests", timestamp: "2026-01-01T00:00:00Z", sessionId: session,
  message: { role: sequence % 2 ? "assistant" : "user", content: text, model: "claude-sonnet-4-5" }, ...extra,
});
// A recording these tests left kept would stay in the index for every later test, so each clears its own.
const forgetKept = () => {
  for (const { id } of recorder.db.query<{ id: string }, []>("SELECT id FROM sessions WHERE missing_since!='' ORDER BY agent").all()) {
    try { recorder.queries.remove(id); } catch { /* It went with its session. */ }
  }
};

test("a recording whose file is gone says so in its header and is removed with its kept subagent recordings", async ({ page }) => {
  const file = join(folder, "kept-recording.jsonl"), agents = join(folder, "kept-recording", "subagents");
  await mkdir(agents, { recursive: true });
  await writeFile(file, lines([record("kept-recording", "Kestrelmoor retention verification", 0), record("kept-recording", "The Kestrelmoor reply stays readable.", 1)]));
  for (const name of ["first", "second", "third"]) {
    await writeFile(join(agents, `agent-${name}.jsonl`), lines([record("kept-recording", `Kestrelmoor delegate ${name}`, 0, { uuid: `kept-${name}-0`, isSidechain: true })]));
  }
  try {
    await recorder.scan();
    await page.goto("/?q=Kestrelmoor");
    await page.locator(".session-row").click();
    await expect(page.locator(".replay-panel-heading h2")).toHaveText("Kestrelmoor retention verification");
    await expect(page.locator(".recording-notices")).toHaveCount(0);
    await expect(page.locator(".replay-actions > .resume-command")).toBeVisible();

    await rm(file);
    for (const name of ["first", "second"]) await rm(join(agents, `agent-${name}.jsonl`));
    await recorder.scan();
    // The open replay learns of it from the change notice, and the recording stays listed and readable.
    const kept = page.locator(".recording-kept");
    await expect(kept).toContainText("This recording's file is no longer on disk. Blackbox kept its copy.");
    // Claude Code resumes from the file, so the command is no longer offered.
    await expect(page.locator(".resume-command")).toHaveCount(0);
    await expect(page.locator(".session-row")).toHaveCount(1);
    await expect(page.locator(".replay-event")).toHaveCount(2);
    await expect(page.locator(".warning-banner")).toHaveCount(0);
    const note = page.locator(".index-note");
    await expect(note).toHaveAttribute("title", /^[\d,]+ recordings, of which 3 no longer have a file on disk and are kept in Blackbox's index\. All records are indexed\. 1 is of a kind this version of Blackbox has no name for\./);

    const dialog = page.locator("dialog.confirm-dialog");
    await kept.getByRole("button", { name: "Remove from Blackbox" }).click();
    await expect(dialog.getByRole("heading")).toHaveText("Remove this recording and its 2 subagent recordings from Blackbox?");
    await expect(dialog).toContainText("Their files are already gone, so this cannot be undone.");
    await expect(dialog).toContainText("1 subagent recording still has a file on disk and will stay.");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    // Escape closes the confirmation alone: the replay stays open and nothing is removed.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/[?&]session=/);
    await expect(kept.getByRole("button", { name: "Remove from Blackbox" })).toBeFocused();

    await kept.getByRole("button", { name: "Remove from Blackbox" }).click();
    await dialog.getByRole("button", { name: "Remove from Blackbox" }).click();
    await expect(page.locator(".toast")).toContainText("Removed the recording and its 2 subagent recordings from Blackbox");
    await expect(page).not.toHaveURL(/[?&]session=/);
    await expect(page.locator(".session-row")).toHaveCount(0);
    await expect(page.locator(".error-banner")).toHaveCount(0);
    // Its row is gone, so focus lands on the library's search field instead of falling to the page.
    await expect(page.getByLabel("Search all recordings")).toBeFocused();

    // Nothing of it returns on a later scan, and the subagent recording whose file exists was left alone.
    await recorder.scan();
    const remaining = await (await page.request.get("/api/sessions?agents=1&q=Kestrelmoor")).json();
    expect(remaining.items.map((item: { title: string; missingSince: string }) => [item.title, item.missingSince])).toEqual([["Kestrelmoor delegate third", ""]]);
    expect((await (await page.request.get("/api/catalog")).json()).keptRecordings).toBe(0);
  } finally {
    await rm(file, { force: true });
    await rm(join(folder, "kept-recording"), { recursive: true, force: true });
    await recorder.scan();
    forgetKept();
  }
});

test("the banner says what was left out, what is stored plainly, and which file was not indexed", async ({ page }) => {
  const file = join(folder, "plain-records.jsonl");
  let nested: unknown = "Tarnwick";
  for (let depth = 0; depth < 20_000; depth++) nested = { inner: nested };
  await writeFile(file, lines([record("plain-records", "Tarnwick plain record verification " + "t".repeat(300), 0), record("plain-records", "The Tarnwick reply is indexed.", 1)])
    + "{ not a record\n" + lines([{ type: "future-shape", sessionId: "plain-records", uuid: "plain-records-odd", timestamp: "2026-01-01T00:00:01Z", nested }]));
  try {
    await recorder.scan();
    await page.goto("/?q=Tarnwick");
    const banner = page.locator(".warning-banner");
    await expect(banner.locator("p")).toHaveText("1 line in 1 recording was not a valid record and was left out. 1 record in 1 recording could not be interpreted, so it is stored as a plain record under All events.");
    // Dismissing hides the two counts, across a reload, until one of them grows; the index status keeps them.
    await banner.getByRole("button", { name: "Dismiss" }).click();
    await expect(banner).toHaveCount(0);
    await page.reload();
    await expect(page.locator(".index-note")).toHaveAttribute("title", /1 line in 1 recording was not a valid record and was left out\. 1 record in 1 recording could not be interpreted/);
    await expect(banner).toHaveCount(0);
    await page.locator(".session-row").click();
    await expect(page.locator(".recording-plain")).toHaveText("1 record in this recording could not be interpreted, so it is stored as a plain record under All events.");
    await expect(page.locator(".recording-kept")).toHaveCount(0);
    await page.getByRole("button", { name: "All events", exact: true }).click();
    await expect(page.locator(".replay-event")).toHaveCount(3);
    await expect(page.locator(".replay-event").last().locator(".replay-plain-record")).toHaveText("Blackbox could not interpret this record, so it is stored as a plain record");
    await expect(page.locator(".replay-event").last()).not.toContainText("No renderable event content");
    await page.keyboard.press("Escape");

    // The file is deleted and another takes its name: the kept copy stays, and the banner links to it.
    await rm(file);
    await recorder.scan();
    await writeFile(file, lines([record("plain-records", "Tarnwick replacement recording " + "r".repeat(300), 0)]));
    await recorder.scan();
    // The dismissed counts stay hidden, and the file that was not indexed is reported with nothing to dismiss.
    await expect(banner.locator("p")).toHaveText("1 file on disk does not match the copy Blackbox kept under the same name, so it was not indexed. Blackbox keeps its copy until you remove it; the file is indexed after that. Open the kept recording");
    await expect(banner.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
    await expect(page.locator(".session-row")).toHaveCount(1);
    await banner.getByRole("link", { name: "Open the kept recording" }).click();
    await expect(page.locator(".replay-panel-heading h2")).toContainText("Tarnwick plain record verification");
    await expect(page.locator(".recording-kept")).toContainText("A different file now has this recording's name on disk. Blackbox kept its copy.");
    await page.locator(".recording-kept").getByRole("button", { name: "Remove from Blackbox" }).click();
    const dialog = page.locator("dialog.confirm-dialog");
    await expect(dialog.getByRole("heading")).toHaveText("Remove this recording from Blackbox?");
    await expect(dialog).toContainText("Its file is already gone, so this cannot be undone.");
    await expect(dialog).toContainText("The file now on disk under its name will be indexed in its place.");
    await dialog.getByRole("button", { name: "Remove from Blackbox" }).click();
    await expect(page.locator(".toast")).toContainText("Removed the recording from Blackbox");
    await recorder.scan();
    await expect(page.locator(".session-row")).toContainText("Tarnwick replacement recording");
    await expect(banner).toHaveCount(0);
  } finally {
    await rm(file, { force: true });
    await recorder.scan();
    forgetKept();
  }
});
