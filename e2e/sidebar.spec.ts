import type { Page } from "@playwright/test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import packageJson from "../package.json";
import { expect, test } from "./harness";
import { recorder } from "./server";

const measure = (page: Page) => page.locator(".sidebar").evaluate(sidebar => ({
  list: (sidebar.querySelector(".workspace-nav") as HTMLElement).clientHeight,
  scrolls: sidebar.scrollHeight > sidebar.clientHeight,
  footer: Math.round((sidebar.querySelector(".sidebar-footer") as HTMLElement).getBoundingClientRect().height),
}));

test("the sidebar displays the current application version", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".version-label > span")).toHaveText(`V${packageJson.version}`);
});

test("the workspace list keeps a usable height on laptop displays", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const theme = page.getByRole("group", { name: "Theme", exact: true });
  const size = page.getByLabel("Text size");
  const reading = page.getByLabel("Reading width");
  await expect(page.locator(".workspace-nav-item").first()).toBeVisible();
  const wide = await measure(page);
  expect(wide.list).toBeGreaterThanOrEqual(360);
  expect(wide.scrolls).toBe(false);
  expect(wide.footer).toBeLessThanOrEqual(210);
  await expect(page.locator(".sidebar-footer").getByRole("button", { name: /subagents/i })).toHaveCount(0);
  await expect(theme).toBeVisible();
  await expect(size).toBeVisible();
  await expect(reading).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });
  const short = await measure(page);
  expect(short.list).toBeGreaterThanOrEqual(160);
  await expect(theme).toBeVisible();
  await expect(size).toBeVisible();
  await expect(reading).toBeVisible();
  for (const width of [1100, 1000]) {
    await page.setViewportSize({ width, height: 700 });
    const compact = await measure(page);
    expect(compact.scrolls).toBe(false);
    expect(compact.list).toBeGreaterThanOrEqual(168);
    expect(compact.footer).toBeLessThanOrEqual(260);
    for (const control of [theme, size, reading, page.locator(".index-status"), page.locator(".version-label")]) {
      await expect(control).toBeInViewport({ ratio: 1 });
    }
  }
  await page.setViewportSize({ width: 1920, height: 1080 });
  expect((await measure(page)).list).toBeGreaterThan(wide.list);
});

test("appearance controls share aligned edges and stack together when they do not fit", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".workspace-nav-item").first()).toBeVisible();
  const layout = () => page.locator(".sidebar-footer").evaluate(footer => {
    const row = (label: Element, control: Element) => {
      const labelBox = label.getBoundingClientRect(), controlBox = control.getBoundingClientRect();
      return { inline: controlBox.left >= labelBox.right && controlBox.top < labelBox.bottom && controlBox.bottom > labelBox.top, stacked: controlBox.top >= labelBox.bottom - 1, labelHeight: labelBox.height, line: parseFloat(getComputedStyle(label).lineHeight), left: controlBox.left, width: controlBox.width, height: controlBox.height };
    };
    const selects = [...footer.querySelectorAll(".sidebar-select")].map(field => row(field.querySelector("span")!, field.querySelector("select")!));
    return { theme: row(footer.querySelector(".theme-control legend")!, footer.querySelector(".theme-options")!), selects, status: footer.querySelector(".index-status")!.getBoundingClientRect().height, rescan: footer.querySelector(".index-status button")!.getBoundingClientRect().height };
  });
  for (const [width, height, inline] of [[1440, 900, true], [1100, 700, false], [1000, 700, false]] as const) {
    await page.setViewportSize({ width, height });
    const footer = await layout();
    expect(inline ? footer.theme.inline : footer.theme.stacked).toBe(true);
    for (const select of footer.selects) {
      expect(inline ? select.inline : select.stacked).toBe(true);
      expect(select.labelHeight).toBeLessThanOrEqual(select.line + 1);
      expect(select.width).toBeGreaterThanOrEqual(100);
      expect(select.left).toBeCloseTo(footer.theme.left, 0);
      expect(select.width).toBeCloseTo(footer.theme.width, 0);
      expect(select.height).toBe(footer.theme.height);
    }
    expect(footer.status).toBe(36);
    expect(footer.rescan).toBe(36);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open workspace navigation" }).click();
  const drawer = await layout();
  for (const select of drawer.selects) expect(select.height).toBeGreaterThanOrEqual(44);
  for (const button of await page.getByRole("group", { name: "Theme", exact: true }).getByRole("button").all()) {
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  expect(drawer.rescan).toBeGreaterThanOrEqual(44);
});

test("sidebar footer alignment holds across themes, text sizes, and navigation widths", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".index-status")).toHaveClass(/index-idle/);
  for (const theme of ["Dark", "Light"]) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: theme, exact: true }).click();
    for (const size of ["standard", "larger"]) {
      await page.getByLabel("Text size").selectOption(size);
      for (const width of [1920, 1440, 1100, 1000, 390]) {
        await page.setViewportSize({ width, height: 900 });
        if (width === 390) await page.getByRole("button", { name: "Open workspace navigation" }).click();
        const layout = await page.locator(".sidebar-footer").evaluate(footer => {
          const themeBox = footer.querySelector(".theme-options")!.getBoundingClientRect();
          const labelBox = footer.querySelector(".theme-control legend")!.getBoundingClientRect();
          const indexLabel = footer.querySelector(".index-label")!.getBoundingClientRect();
          const indexCount = footer.querySelector(".index-count")!.getBoundingClientRect();
          return {
            aligned: [...footer.querySelectorAll(".sidebar-select select")].every(select => Math.abs(select.getBoundingClientRect().left - themeBox.left) < 1 && Math.abs(select.getBoundingClientRect().width - themeBox.width) < 1),
            statusAligned: indexLabel.left === labelBox.left,
            countInline: Math.abs(indexLabel.top - indexCount.top) < 1,
            overflows: [...footer.querySelectorAll<HTMLElement>(".theme-options, .index-progress, .index-count")].some(element => element.scrollWidth > element.clientWidth),
            separated: getComputedStyle(footer.querySelector(".sidebar-status")!).borderTopStyle === "solid",
          };
        });
        expect(layout.aligned).toBe(true);
        expect(layout.statusAligned).toBe(true);
        expect(layout.overflows).toBe(false);
        expect(layout.separated).toBe(true);
        if (size === "standard" && (width >= 1280 || width === 390)) expect(layout.countInline).toBe(true);
        if (width === 390) await page.locator(".sidebar-mobile-close").click();
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }
  }
});

test("every workspace row stays reachable once the list outgrows the sidebar", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const list = page.locator(".workspace-nav");
  await expect(page.locator(".workspace-nav-item").first()).toBeVisible();
  const crowded = await list.evaluate(nav => {
    const row = nav.querySelector(".workspace-nav-item")!;
    for (let index = 0; index < 20; index++) nav.appendChild(row.cloneNode(true));
    const sidebar = nav.closest(".sidebar") as HTMLElement;
    return { rows: nav.querySelectorAll(".workspace-nav-item").length, listScrolls: nav.scrollHeight > nav.clientHeight, sidebarScrolls: sidebar.scrollHeight > sidebar.clientHeight, visible: Math.floor(nav.clientHeight / 41) };
  });
  expect(crowded.rows).toBeGreaterThan(20);
  expect(crowded.listScrolls).toBe(true);
  expect(crowded.sidebarScrolls).toBe(false);
  expect(crowded.visible).toBeGreaterThanOrEqual(5);
});

test("one canonical grouping action stays available before and after grouping", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const action = page.getByRole("button", { name: "Group workspaces", exact: true });
  await expect(action).toHaveCount(1);
  await expect(action).toBeVisible();
  await expect(page.getByRole("button", { name: "Group worktrees", exact: true })).toHaveCount(0);
  const group = await page.evaluate(async () => {
    const response = await fetch("/api/groups", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Sidebar coverage", paths: ["/synthetic/workspaces/orbit", "/synthetic/workspaces/orbit-auth"] }) });
    return await response.json() as { id: string };
  });
  try {
    await expect(action).toHaveCount(1);
    await expect(action).toBeVisible();
    expect((await measure(page)).list).toBeGreaterThanOrEqual(240);
  } finally {
    const status = await page.evaluate(id => fetch(`/api/groups/${id}`, { method: "DELETE", headers: { "Content-Type": "application/json" } }).then(response => response.status), group.id);
    expect(status).toBe(200);
  }
  await expect(action).toBeVisible();
});

test("the grouping dialog's folder filter narrows the source list without losing selections", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Group workspaces", exact: true }).click();
  const dialog = page.locator("dialog.workspace-dialog");
  const options = dialog.locator(".source-option");
  const filter = dialog.getByLabel("Filter source folders");
  const summary = dialog.locator(".source-label > span:last-child");
  await expect(dialog).toBeVisible();
  await expect(filter).toBeVisible();
  const paths = await options.allTextContents();
  expect(paths.length).toBeGreaterThan(2);
  const matching = paths.filter(path => path.includes("browser-tests"));
  expect(matching.length).toBeGreaterThan(0);
  expect(matching.length).toBeLessThan(paths.length);
  await options.filter({ hasText: "/synthetic/overview-app" }).getByRole("checkbox").check();
  await expect(summary).toHaveText("1 selected");
  // The filter ignores case and keeps only matching folders, while the count keeps selections hidden by the filter.
  await filter.fill(" BROWSER-TESTS ");
  await expect(options).toHaveCount(matching.length);
  await expect(options.first()).toContainText("browser-tests");
  await expect(summary).toHaveText(`${matching.length} of ${paths.length} match · 1 selected`);
  await options.first().getByRole("checkbox").check();
  await expect(summary).toHaveText(`${matching.length} of ${paths.length} match · 2 selected`);
  await filter.fill("no-such-folder");
  await expect(options).toHaveCount(0);
  await expect(dialog.locator(".source-empty")).toContainText("No folders match “no-such-folder”.");
  await dialog.getByRole("button", { name: "Clear filter" }).click();
  await expect(filter).toHaveValue("");
  await expect(filter).toBeFocused();
  await expect(options).toHaveCount(paths.length);
  await expect(options.getByRole("checkbox", { checked: true })).toHaveCount(2);
  await expect(summary).toHaveText("2 selected");
  // Enter in the filter never submits the form, and Escape clears the filter before it closes the dialog.
  await filter.fill("overview");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await expect(options).toHaveCount(paths.filter(path => path.includes("overview")).length);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(filter).toHaveValue("");
  await expect(options).toHaveCount(paths.length);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("the grouping dialog selects or clears every folder in the filtered view at once", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Group workspaces", exact: true }).click();
  const dialog = page.locator("dialog.workspace-dialog");
  const options = dialog.locator(".source-option");
  const filter = dialog.getByLabel("Filter source folders");
  const summary = dialog.locator(".source-label > span:last-child");
  const all = dialog.getByRole("checkbox", { name: "Select all", exact: true });
  const matchingAll = dialog.getByRole("checkbox", { name: "Select all matching", exact: true });
  const checked = options.getByRole("checkbox", { checked: true });
  await expect(all).not.toBeChecked();
  await expect(all).toHaveJSProperty("indeterminate", false);
  const paths = await options.allTextContents();
  const matching = paths.filter(path => path.includes("/workspaces/"));
  expect(matching.length).toBeGreaterThan(1);
  expect(matching.length).toBeLessThan(paths.length - 1);
  // Unfiltered, the control selects and clears the whole list.
  await all.check();
  await expect(checked).toHaveCount(paths.length);
  await expect(summary).toHaveText(`${paths.length} selected`);
  await all.uncheck();
  await expect(checked).toHaveCount(0);
  await expect(summary).toHaveText("0 selected");
  // One folder chosen by hand shows as a partial selection, and survives while the filter hides it.
  await options.filter({ hasText: "/synthetic/overview-app" }).getByRole("checkbox").check();
  await expect(all).toHaveJSProperty("indeterminate", true);
  await filter.fill("/workspaces/");
  await expect(all).toHaveCount(0);
  await expect(matchingAll).not.toBeChecked();
  await expect(matchingAll).toHaveJSProperty("indeterminate", false);
  await matchingAll.check();
  await expect(checked).toHaveCount(matching.length);
  await expect(summary).toHaveText(`${matching.length} of ${paths.length} match · ${matching.length + 1} selected`);
  // Clearing one match makes the filtered view partial; the next click completes it rather than clearing it.
  await options.first().getByRole("checkbox").uncheck();
  await expect(matchingAll).toHaveJSProperty("indeterminate", true);
  await matchingAll.click();
  await expect(matchingAll).toBeChecked();
  await expect(checked).toHaveCount(matching.length);
  await matchingAll.uncheck();
  await expect(checked).toHaveCount(0);
  await expect(summary).toHaveText(`${matching.length} of ${paths.length} match · 1 selected`);
  await filter.fill("no-such-folder");
  await expect(matchingAll).toHaveCount(0);
  await filter.fill("");
  await expect(all).toHaveJSProperty("indeterminate", true);
  await expect(checked).toHaveCount(1);
  // The control stays in view while the list scrolls beneath it.
  await dialog.locator(".source-options").evaluate(list => { list.scrollTop = list.scrollHeight; });
  await expect(all).toBeInViewport();
});

test("selecting all in the grouping dialog skips folders another group already holds", async ({ page }) => {
  await page.goto("/");
  const group = await page.evaluate(async () => {
    const response = await fetch("/api/groups", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Select-all coverage", paths: ["/synthetic/workspaces/orbit", "/synthetic/workspaces/orbit-auth"] }) });
    return await response.json() as { id: string };
  });
  try {
    await page.reload();
    await page.getByRole("button", { name: "Group workspaces", exact: true }).click();
    const dialog = page.locator("dialog.workspace-dialog");
    const options = dialog.locator(".source-option");
    const all = dialog.getByRole("checkbox", { name: "Select all", exact: true });
    await expect(options.filter({ hasText: "Already grouped" })).toHaveCount(2);
    const available = await options.count() - 2;
    await all.check();
    await expect(options.getByRole("checkbox", { checked: true })).toHaveCount(available);
    await expect(options.filter({ hasText: "Already grouped" }).getByRole("checkbox", { checked: true })).toHaveCount(0);
    await expect(dialog.locator(".source-label > span:last-child")).toHaveText(`${available} selected`);
    // A view holding only claimed folders has nothing to select, so the control is disabled instead of hidden.
    await dialog.getByLabel("Filter source folders").fill("/synthetic/workspaces/orbit");
    await expect(options).toHaveCount(2);
    await expect(dialog.getByRole("checkbox", { name: "Select all matching", exact: true })).toBeDisabled();
  } finally {
    const status = await page.evaluate(id => fetch(`/api/groups/${id}`, { method: "DELETE", headers: { "Content-Type": "application/json" } }).then(response => response.status), group.id);
    expect(status).toBe(200);
  }
});

test("the grouping dialog offers the folders the sidebar lists, and subagent-only folders on request", async ({ page }) => {
  const worktree = "/synthetic/delegated-worktree";
  const dialog = page.locator("dialog.workspace-dialog");
  const options = dialog.locator(".source-option");
  const include = dialog.getByRole("checkbox", { name: /only subagent recordings$/ });
  const summary = dialog.locator(".source-label > span:last-child");
  const open = () => page.getByRole("button", { name: "Group workspaces", exact: true }).click();
  // Every sidebar workspace names its folders on the first lines of its title.
  const inSidebar = async () => (await page.locator(".workspace-nav-item").evaluateAll(items => items.flatMap(item => item.getAttribute("title")!.split("\n").slice(0, -1)))).map(path => path || "Unknown source").sort();
  const inDialog = async () => (await options.evaluateAll(rows => rows.map(row => row.querySelector("span")!.firstChild!.textContent!))).sort();
  await page.goto("/");
  await expect(page.locator(".workspace-nav-item").first()).toBeVisible();
  await open();
  await expect(include).not.toBeChecked();
  expect(await inDialog()).toEqual(await inSidebar());
  expect(await inDialog()).not.toContain(worktree);
  // The folders left out are one tick away, and say why the sidebar has no workspace for them.
  await include.check();
  const row = options.filter({ hasText: worktree });
  await expect(row).toContainText("Subagent recordings only");
  await row.getByRole("checkbox").check();
  await expect(summary).toHaveText("1 selected");
  await include.uncheck();
  await expect(row).toHaveCount(0);
  await expect(summary).toHaveText("0 selected");
  await page.keyboard.press("Escape");
  // With Show subagents on, the sidebar lists those workspaces and the dialog opens with their folders.
  await page.locator(".library").getByRole("button", { name: "Show subagents", exact: true }).click();
  await expect(page.locator(".workspace-nav-item").filter({ hasText: "delegated-worktree" })).toBeVisible();
  await open();
  await expect(include).toBeChecked();
  expect(await inDialog()).toEqual(await inSidebar());
  await expect(row).toBeVisible();
});

test("a group's subagent-only folder stays editable in the dialog and out of the main-session source filter", async ({ page }) => {
  const worktree = "/synthetic/delegated-worktree";
  await page.goto("/");
  const group = await page.evaluate(async path => {
    const response = await fetch("/api/groups", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Worktree coverage", paths: ["/synthetic/workspaces/orbit", path] }) });
    return await response.json() as { id: string };
  }, worktree);
  try {
    await page.goto(`/?workspace=${group.id}`);
    const sources = page.locator("select[aria-label='Original source'] option");
    await expect(sources).toHaveText(["All source folders", "/synthetic/workspaces/orbit"]);
    await page.locator(".library").getByRole("button", { name: "Show subagents", exact: true }).click();
    await expect(sources).toHaveText(["All source folders", worktree, "/synthetic/workspaces/orbit"]);
    await page.locator(".library").getByRole("button", { name: "Show subagents", exact: true }).click();
    await page.getByRole("button", { name: "Group workspaces", exact: true }).click();
    const dialog = page.locator("dialog.workspace-dialog");
    const row = dialog.locator(".source-option").filter({ hasText: worktree });
    await expect(row).toHaveCount(0);
    await dialog.locator(".existing-group").filter({ hasText: "Worktree coverage" }).getByRole("button", { name: "Edit" }).click();
    await expect(row).toContainText("Subagent recordings only");
    await expect(row).not.toContainText("Already grouped");
    await expect(row.getByRole("checkbox")).toBeChecked();
    await expect(dialog.locator(".source-label > span:last-child")).toHaveText("2 selected");
  } finally {
    const status = await page.evaluate(id => fetch(`/api/groups/${id}`, { method: "DELETE", headers: { "Content-Type": "application/json" } }).then(response => response.status), group.id);
    expect(status).toBe(200);
  }
});

// Claude Code's clients spell one Windows folder with either case of its drive letter.
test("a folder recorded under two spellings is one workspace, one grouping folder, and one source", async ({ page }) => {
  const folder = resolve(".blackbox/e2e/projects/folder-spellings");
  const upper = "C:\\synthetic\\tidewarren", lower = "c:\\synthetic\\tidewarren";
  const recording = (name: string, cwd: string, hour: number, costUSD: number) => [
    { uuid: `${name}-0`, type: "user", cwd, sessionId: name, timestamp: `2026-01-03T${hour}:00:00Z`, message: { role: "user", content: `Tidewarren spelling verification ${name}` } },
    { uuid: `${name}-1`, type: "assistant", cwd, sessionId: name, requestId: `request-${name}`, costUSD, timestamp: `2026-01-03T${hour}:01:00Z`,
      message: { id: `message-${name}`, role: "assistant", content: "Recorded.", model: "claude-sonnet-4-5", usage: { input_tokens: 1000, output_tokens: 200 } } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n";
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "spelling-upper.jsonl"), recording("spelling-upper", upper, 10, 1.25));
  await writeFile(join(folder, "spelling-lower.jsonl"), recording("spelling-lower", lower, 11, 2.5));
  let group: { id: string } | undefined;
  try {
    await recorder.scan();
    await page.goto("/");
    const row = page.locator(".workspace-nav-item").filter({ hasText: "tidewarren" });
    await expect(row).toHaveCount(1);
    await expect(row.locator(".nav-count")).toHaveText("2");
    // One folder, named by the spelling of its latest recording, with the cost of both.
    await expect(row).toHaveAttribute("title", `${lower}\n2 sessions · All-time cost including subagents (recorded or estimated): $3.75`);
    await row.click();
    await expect(row).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".session-row")).toHaveCount(2);
    // A link written with the other spelling, as one saved before the folders merged is, opens the same workspace.
    await page.goto(`/?workspace=${encodeURIComponent(upper)}`);
    await expect(row).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".breadcrumbs")).toContainText("tidewarren");
    await expect(page.locator(".session-row")).toHaveCount(2);
    await page.getByRole("button", { name: "Group workspaces", exact: true }).click();
    const offered = page.locator("dialog.workspace-dialog .source-option").filter({ hasText: "tidewarren" });
    await expect(offered).toHaveCount(1);
    await expect(offered).toContainText(lower);
    await page.keyboard.press("Escape");
    // A group saved with one spelling holds the folder, and its source filter lists and selects it once.
    group = await page.evaluate(async path => {
      const response = await fetch("/api/groups", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Spelling coverage", paths: ["/synthetic/workspaces/orbit", path] }) });
      return await response.json() as { id: string };
    }, upper);
    await page.goto(`/?workspace=${group.id}&cwd=${encodeURIComponent(upper)}`);
    const source = page.locator("select[aria-label='Original source']");
    await expect(source.locator("option")).toHaveText(["All source folders", "/synthetic/workspaces/orbit", lower]);
    await expect(source).toHaveValue(lower);
    await expect(page.locator(".session-row")).toHaveCount(2);
    await expect(page.locator(".workspace-nav-item").filter({ hasText: "tidewarren" })).toHaveCount(0);
  } finally {
    if (group) expect(await page.evaluate(id => fetch(`/api/groups/${id}`, { method: "DELETE", headers: { "Content-Type": "application/json" } }).then(response => response.status), group.id)).toBe(200);
    // The index keeps a recording whose file is gone, so the two are removed from it as well as from disk.
    await rm(folder, { recursive: true, force: true });
    await recorder.scan();
    for (const { id } of recorder.db.query<{ id: string }, []>("SELECT id FROM sessions WHERE missing_since!=''").all()) recorder.queries.remove(id);
  }
});

// Claude Code keeps a worktree inside its repository, at <repository>/.claude/worktrees/<name>.
test("recordings made in a repository's worktrees are filed under the repository everywhere", async ({ page }) => {
  const folder = resolve(".blackbox/e2e/projects/worktree-rollup");
  const repository = "C:\\synthetic\\marrowgate", agentTree = "c:\\synthetic\\marrowgate\\.claude\\worktrees\\agent-c3", featureTree = "C:\\synthetic\\marrowgate\\.claude\\worktrees\\feature\\src";
  const recording = (name: string, cwd: string, hour: number, costUSD: number) => [
    { uuid: `${name}-0`, type: "user", cwd, sessionId: name, timestamp: `2026-01-04T${hour}:00:00Z`, message: { role: "user", content: `Marrowgate filing verification ${name}` } },
    { uuid: `${name}-1`, type: "assistant", cwd, sessionId: name, requestId: `request-${name}`, costUSD, timestamp: `2026-01-04T${hour}:01:00Z`,
      message: { id: `message-${name}`, role: "assistant", content: "Recorded.", model: "claude-sonnet-4-5", usage: { input_tokens: 1000, output_tokens: 200 } } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n";
  await mkdir(folder, { recursive: true });
  // The repository itself, a subagent and a main session in two of its worktrees, and a repository recorded only in one.
  await writeFile(join(folder, "filing-root.jsonl"), recording("filing-root", repository, 10, 1));
  await writeFile(join(folder, "agent-filing.jsonl"), recording("agent-filing", agentTree, 11, 2));
  await writeFile(join(folder, "filing-feature.jsonl"), recording("filing-feature", featureTree, 12, 4));
  await writeFile(join(folder, "filing-lone.jsonl"), recording("filing-lone", "/synthetic/quillfen/.claude/worktrees/agent-d4", 13, 8));
  try {
    await recorder.scan();
    await page.goto("/");
    const row = page.locator(".workspace-nav-item").filter({ hasText: "marrowgate" });
    const stray = page.locator(".workspace-nav-item").filter({ hasText: /agent-c3|agent-d4|^src|feature/ });
    const toggle = page.locator(".library").getByRole("button", { name: "Show subagents", exact: true });
    // One workspace for the repository, with the main sessions of its worktrees and the cost of every recording.
    await expect(row).toHaveCount(1);
    await expect(row.locator(".nav-count")).toHaveText("2");
    await expect(row).toHaveAttribute("title", `${repository}\n2 sessions · includes 2 worktree folders · All-time cost including subagents (recorded or estimated): $7.00`);
    await expect(stray).toHaveCount(0);
    // A repository recorded only in a worktree is still named for the repository.
    const lone = page.locator(".workspace-nav-item").filter({ hasText: "quillfen" });
    await expect(lone.locator(".nav-count")).toHaveText("1");
    await expect(lone).toHaveAttribute("title", /^\/synthetic\/quillfen\n1 sessions · includes 1 worktree folder · /);
    // The list the workspace opens holds what its count says, and a worktree's recording says which worktree.
    await row.click();
    await expect(page.locator(".session-row")).toHaveCount(2);
    const inTree = page.locator(".session-row").filter({ hasText: "filing-feature" });
    await expect(inTree.locator(".session-group-name")).toHaveText("marrowgate");
    await expect(inTree.locator(".session-folder")).toHaveText("feature");
    await expect(page.locator(".session-row").filter({ hasText: "filing-root" }).locator(".session-folder")).toHaveCount(0);
    await toggle.click();
    await expect(row.locator(".nav-count")).toHaveText("3");
    await expect(page.locator(".session-row")).toHaveCount(3);
    await expect(stray).toHaveCount(0);
    // A link that names a worktree, as one saved before they were filed here does, opens the repository.
    await page.goto(`/?agents=1&workspace=${encodeURIComponent(agentTree)}`);
    await expect(row).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".breadcrumbs")).toContainText("marrowgate");
    await expect(page.locator(".session-row")).toHaveCount(3);
    // The grouping dialog offers the repository once, and says what it stands for.
    await page.getByRole("button", { name: "Group workspaces", exact: true }).click();
    const offered = page.locator("dialog.workspace-dialog .source-option");
    await expect(offered.filter({ hasText: "marrowgate" })).toHaveCount(1);
    await expect(offered.filter({ hasText: "marrowgate" })).toContainText("Includes 2 worktree folders");
    await expect(offered.filter({ hasText: "quillfen" })).toHaveText(/^\/synthetic\/quillfenIncludes 1 worktree folder/);
    await expect(offered.filter({ hasText: ".claude" })).toHaveCount(0);
  } finally {
    await rm(folder, { recursive: true, force: true });
    await recorder.scan();
    for (const { id } of recorder.db.query<{ id: string }, []>("SELECT id FROM sessions WHERE missing_since!=''").all()) recorder.queries.remove(id);
  }
});
