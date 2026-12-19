import { expect, test } from "./harness";

// The fixture's records name Claude Code 2.1.296 and then 2.1.302, and its last record is of a type this build does not
// know. The demo recordings name 1.0.0.
test("the library filters by Claude Code version and the index status counts records of kinds it has no name for", async ({ page }) => {
  const catalog = await (await page.request.get("/api/catalog")).json();
  expect([catalog.unrecognizedRecords, catalog.unrecognizedKinds]).toEqual([1, ["type:future-record"]]);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("/");
  // The record is indexed, so the status carries it as information and no warning shows.
  const note = page.locator(".index-note");
  await expect(note).toBeVisible();
  await expect(note).toHaveAttribute("title", "All records are indexed. 1 is of a kind this version of Blackbox has no name for. It appears under All events, where Raw event shows it in full. Kinds: type:future-record.");
  await expect(note).toContainText("All records are indexed. 1 is of a kind this version of Blackbox has no name for.");
  await expect(page.locator(".warning-banner")).toHaveCount(0);

  await page.locator(".filter-popover > summary").click();
  const versions = page.getByRole("combobox", { name: "Claude Code version" });
  await expect(versions.locator("option")).toHaveText(["Any version", "2.1.302", "2.1.296", "1.0.0"]);
  await versions.selectOption("2.1.296");
  await expect(page).toHaveURL(/[?&]version=2\.1\.296/);
  await expect(page.locator(".filter-chip")).toHaveText("Claude Code 2.1.296");
  await expect(page.locator(".session-row")).toHaveCount(1);
  await expect(page.locator(".session-row")).toContainText("Quillmere format verification");
  await page.keyboard.press("Escape");

  // A wide header names the last version the records name, and a narrow one leaves it to Session details; the
  // unrecognized record keeps its system card under All events.
  await page.locator(".session-row").click();
  const version = page.locator(".provenance-version");
  await expect(version).toHaveText("Claude Code 2.1.302");
  await expect(version).toHaveAttribute("title", /^The Claude Code version that wrote this recording/);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(version).toBeHidden();
  await page.locator(".session-details > summary").click();
  await expect(page.getByRole("region", { name: "Session details" }).locator("xpath=.//dt[normalize-space()='Claude Code version']/following-sibling::dd[1]")).toHaveText("2.1.302");
  await page.locator(".session-details > summary").click();
  await page.getByRole("button", { name: "All events", exact: true }).click();
  await expect(page.locator(".replay-event")).toHaveCount(3);
  await expect(page.locator(".replay-event").last().locator(".replay-role")).toHaveText("system");
  await expect(page.locator(".replay-event").last()).toContainText("future-record record");

  await page.locator(".filter-chip").click();
  await expect(page).not.toHaveURL(/[?&]version=/);
  await expect(page.locator(".session-row").first()).toBeVisible();
  expect(await page.locator(".session-row").count()).toBeGreaterThan(1);
});
