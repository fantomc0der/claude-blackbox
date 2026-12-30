import { describe, expect, test } from "bun:test";
import type { FolderCount, Workspace } from "../src/shared/types";
import { emptyUsage } from "../src/server/usage";
import { findWorkspace, selectFolders, shownCount, shownPaths, sourceFolders, visibleWorkspaces, workspaceSort, worktreeFolders } from "../src/client/lib/workspaces";

function workspace(name: string, count: number, costUSD: number): Workspace {
  return { id: `/work/${name}`, name, paths: [`/work/${name}`], count, grouped: false, usage: { ...emptyUsage(), requests: 1, costUSD } };
}

describe("workspace navigation", () => {
  const entries = [workspace("orbit-10", 12, 1), workspace("Zeta", 20, 0), workspace("Orbit-2", 3, 10), workspace("alpha", 3, 10)];
  const names = (sort: "sessions" | "cost" | "name", filter = "") => visibleWorkspaces(entries, sort, filter).map(entry => entry.name);

  test("defaults safely and validates saved preferences", () => {
    for (const value of [null, "", "invalid", "sessions", "__proto__"]) expect(workspaceSort(value)).toBe("sessions");
    expect(workspaceSort("cost")).toBe("cost");
    expect(workspaceSort("name")).toBe("name");
  });

  test("sorts by count, all-time cost or natural folder name without mutating the catalog", () => {
    const original = entries.slice();
    expect(names("sessions")).toEqual(["Zeta", "orbit-10", "alpha", "Orbit-2"]);
    expect(names("cost")).toEqual(["alpha", "Orbit-2", "orbit-10", "Zeta"]);
    expect(names("name")).toEqual(["alpha", "Orbit-2", "orbit-10", "Zeta"]);
    expect(entries).toEqual(original);
  });

  test("matches names and any grouped path, case-insensitively with either path separator", () => {
    expect(names("name", " ORBIT- ")).toEqual(["Orbit-2", "orbit-10"]);
    const group = { ...workspace("Shared project", 4, 50), grouped: true, paths: ["C:\\work\\orbit-main", "/work/orbit-clone"] };
    for (const filter of ["shared", "C:/WORK/orbit", "\\work\\orbit-clone"]) {
      expect(visibleWorkspaces([group], "name", filter)).toEqual([group]);
    }
    expect(visibleWorkspaces([group], "cost", "absent")).toEqual([]);
    expect(visibleWorkspaces([], "name", "")).toEqual([]);
  });

  test("offers recorded folders for grouping, narrowed by a path filter that ignores case and separators", () => {
    const group = { ...workspace("Shared project", 4, 50), id: "group:shared", grouped: true, paths: ["C:\\work\\orbit-main", "/work/orbit-clone"] };
    const folders: FolderCount[] = [{ path: "/work/orbit-10", count: 12, mainCount: 12, worktrees: 0 }, { path: "/work/orbit-clone", count: 1, mainCount: 1, worktrees: 0 }, { path: "C:\\work\\orbit-main", count: 3, mainCount: 2, worktrees: 0 }];
    const catalog = { workspaces: [group, entries[0]!], folders };
    const paths = (filter?: string) => sourceFolders(catalog, { agents: false, filter }).map(source => source.path);
    expect(sourceFolders(catalog, { agents: false })).toEqual([
      { path: "/work/orbit-10", group: "", count: 12, mainCount: 12, worktrees: 0 }, { path: "/work/orbit-clone", group: "group:shared", count: 1, mainCount: 1, worktrees: 0 },
      { path: "C:\\work\\orbit-main", group: "group:shared", count: 3, mainCount: 2, worktrees: 0 },
    ]);
    expect(paths(" c:/WORK ")).toEqual(["C:\\work\\orbit-main"]);
    expect(paths("\\orbit-")).toHaveLength(3);
    expect(paths("absent")).toEqual([]);
    expect(sourceFolders({ workspaces: [], folders: [] }, { agents: true, filter: "orbit" })).toEqual([]);
  });

  test("lists the folders the sidebar lists as workspaces, keeping the edited group's own", () => {
    const main = workspace("orbit", 6, 1), worktree = { ...workspace("agent-a1", 1, 1), mainCount: 0 };
    const group = { ...workspace("Courses", 2, 1), id: "group:courses", grouped: true, mainCount: 2, paths: ["/work/course", "/work/course/.claude/worktrees/agent-b2", "/work/removed"] };
    const folders: FolderCount[] = [
      { path: "/work/orbit", count: 11, mainCount: 6, worktrees: 0 }, { path: "/work/agent-a1", count: 1, mainCount: 0, worktrees: 0 },
      { path: "/work/course", count: 2, mainCount: 2, worktrees: 0 }, { path: "/work/course/.claude/worktrees/agent-b2", count: 1, mainCount: 0, worktrees: 0 },
    ];
    const catalog = { workspaces: [main, worktree, group], folders };
    const paths = (agents: boolean, keep?: string[]) => sourceFolders(catalog, { agents, keep }).map(source => source.path);
    // Hidden subagents hide the folders that hold nothing else, exactly as the sidebar hides their workspaces.
    expect(paths(false)).toEqual(["/work/course", "/work/orbit"]);
    expect(paths(false)).toEqual([main, worktree, group].filter(entry => shownCount(entry, false) > 0).flatMap(entry => shownPaths(entry, folders, false)).sort());
    expect(paths(true)).toEqual(["/work/agent-a1", "/work/course", "/work/course/.claude/worktrees/agent-b2", "/work/orbit"]);
    // A group's folder whose recordings are all gone is never offered to another group.
    expect(paths(true)).not.toContain("/work/removed");
    // The group being edited keeps every folder it holds, with the counts that say why the sidebar leaves it out.
    expect(sourceFolders(catalog, { agents: false, keep: group.paths }).filter(source => source.group)).toEqual([
      { path: "/work/course", group: "group:courses", count: 2, mainCount: 2, worktrees: 0 },
      { path: "/work/course/.claude/worktrees/agent-b2", group: "group:courses", count: 1, mainCount: 0, worktrees: 0 },
      { path: "/work/removed", group: "group:courses", count: 0, mainCount: 0, worktrees: 0 },
    ]);
    expect(sourceFolders(catalog, { agents: false, keep: group.paths, filter: "worktrees" })).toHaveLength(1);
  });

  test("counts main sessions alone while subagents are hidden, and offers a source filter only folders with recordings", () => {
    expect(shownCount({ count: 5, mainCount: 2 }, false)).toBe(2);
    expect(shownCount({ count: 5, mainCount: 2 }, true)).toBe(5);
    expect(shownCount({ count: 5 }, false)).toBe(5);
    const group = { ...workspace("Shared", 4, 1), grouped: true, paths: ["/work/a", "/work/agent", "/work/removed"] };
    const folders: FolderCount[] = [{ path: "/work/a", count: 3, mainCount: 3, worktrees: 0 }, { path: "/work/agent", count: 1, mainCount: 0, worktrees: 0 }];
    expect(shownPaths(group, folders, false)).toEqual(["/work/a"]);
    expect(shownPaths(group, folders, true)).toEqual(["/work/a", "/work/agent"]);
    expect(shownPaths(group, folders, false, "/work/agent")).toEqual(["/work/a", "/work/agent"]);
    expect(shownPaths(group, [], false, "/work/removed")).toEqual(["/work/removed"]);
  });

  test("selects or clears only the folders in view, keeping hidden selections and their order", () => {
    const selected = ["/work/hidden", "/work/b"];
    expect(selectFolders(selected, ["/work/a", "/work/b", "/work/c"], true)).toEqual(["/work/hidden", "/work/b", "/work/a", "/work/c"]);
    expect(selectFolders(selected, ["/work/a", "/work/b", "/work/c"], false)).toEqual(["/work/hidden"]);
    expect(selectFolders([], ["/work/a"], true)).toEqual(["/work/a"]);
    expect(selectFolders(selected, [], true)).toEqual(selected);
    expect(selectFolders(selected, [], false)).toEqual(selected);
    expect(selected).toEqual(["/work/hidden", "/work/b"]);
  });

  test("finds the workspace a URL names by a group's id or by any spelling of a folder", () => {
    const folder = { ...workspace("orbit", 3, 1), id: "c:\\work\\orbit", paths: ["C:\\work\\orbit"] };
    const group = { ...workspace("Shared", 4, 1), id: "group:shared", grouped: true, paths: ["C:\\work\\clone", "/work/clone"] };
    const unknown = { ...workspace("Unknown workspace", 1, 0), id: "unknown", paths: [""] };
    const all = [group, folder, unknown, entries[0]!];
    for (const value of ["c:\\work\\orbit", "C:\\work\\orbit", "C:/Work/Orbit/"]) expect(findWorkspace(all, value)).toBe(folder);
    expect(findWorkspace(all, "group:shared")).toBe(group);
    expect(findWorkspace(all, "unknown")).toBe(unknown);
    expect(findWorkspace(all, "/work/orbit-10/")).toBe(entries[0]);
    // A group is named by its id alone, a grouped folder has no workspace of its own, and POSIX case stays significant.
    for (const value of ["GROUP:SHARED", "C:\\work\\clone", "/work/Orbit-10", "", null]) expect(findWorkspace(all, value)).toBeUndefined();
  });

  test("finds a repository's workspace from a link that names one of its worktrees, and counts the worktrees it stands for", () => {
    const folder = { ...workspace("orbit", 3, 1), id: "c:\\work\\orbit", paths: ["C:\\work\\orbit"] };
    const group = { ...workspace("Shared", 4, 1), id: "group:shared", grouped: true, paths: ["/work/clone", "/work/clone/.claude/worktrees/kept"] };
    for (const value of ["C:\\work\\orbit\\.claude\\worktrees\\agent-a1", "c:/work/orbit/.claude/worktrees/feature/src"]) expect(findWorkspace([group, folder], value)).toBe(folder);
    // A repository inside a group has no workspace of its own, so neither does its worktree.
    expect(findWorkspace([group, folder], "/work/clone/.claude/worktrees/agent-b2")).toBeUndefined();
    const folders: FolderCount[] = [
      { path: "c:\\work\\orbit", count: 5, mainCount: 2, worktrees: 3 }, { path: "/work/clone", count: 2, mainCount: 2, worktrees: 1 },
      { path: "/work/clone/.claude/worktrees/kept", count: 1, mainCount: 0, worktrees: 0 },
    ];
    expect([worktreeFolders(folder, folders), worktreeFolders(group, folders), worktreeFolders(folder, [])]).toEqual([3, 1, 0]);
    // The grouping dialog lists a repository once, with the worktrees filed under it, and a worktree only where a group names it.
    expect(sourceFolders({ workspaces: [group, folder], folders }, { agents: true })).toEqual([
      { path: "/work/clone", group: "group:shared", count: 2, mainCount: 2, worktrees: 1 },
      { path: "/work/clone/.claude/worktrees/kept", group: "group:shared", count: 1, mainCount: 0, worktrees: 0 },
      { path: "C:\\work\\orbit", group: "", count: 5, mainCount: 2, worktrees: 3 },
    ]);
  });

  test("matches folders by key between the catalog's lists and across spellings", () => {
    const group = { ...workspace("Shared", 4, 1), id: "group:shared", grouped: true, paths: ["c:\\work\\orbit", "/work/agent"] };
    const folders: FolderCount[] = [{ path: "C:\\work\\orbit", count: 3, mainCount: 2, worktrees: 0 }, { path: "/work/agent/", count: 1, mainCount: 0, worktrees: 0 }];
    expect(sourceFolders({ workspaces: [group], folders }, { agents: false })).toEqual([{ path: "c:\\work\\orbit", group: "group:shared", count: 3, mainCount: 2, worktrees: 0 }]);
    expect(sourceFolders({ workspaces: [group], folders }, { agents: false, keep: ["/work/agent/"] }).map(source => source.path)).toEqual(["/work/agent", "c:\\work\\orbit"]);
    expect(shownPaths(group, folders, false)).toEqual(["c:\\work\\orbit"]);
    expect(shownPaths(group, folders, false, "/work/agent/")).toEqual(group.paths);
    expect(shownPaths(group, [], false, "C:/WORK/ORBIT")).toEqual(["c:\\work\\orbit"]);
    // A folder selected under one spelling is the folder in view under another.
    expect(selectFolders(["C:\\work\\orbit"], ["c:\\work\\orbit", "/work/agent"], true)).toEqual(["C:\\work\\orbit", "/work/agent"]);
    expect(selectFolders(["C:\\work\\orbit", "/work/agent"], ["c:/work/orbit"], false)).toEqual(["/work/agent"]);
  });

  test("sorts real zero cost before unknown costs and uses deterministic tie breakers", () => {
    const missing = { ...workspace("A missing", 1, 0), usage: emptyUsage() };
    const unpriced = { ...workspace("B unpriced", 1, 0), usage: { ...emptyUsage(), requests: 1, unpricedRequests: 1 } };
    const zero = workspace("C zero", 1, 0);
    const partial = { ...workspace("D partial", 1, 2), usage: { ...emptyUsage(), requests: 2, unpricedRequests: 1, costUSD: 2 } };
    expect(visibleWorkspaces([missing, unpriced, zero, partial], "cost", "")).toEqual([partial, zero, missing, unpriced]);
    const first = { ...zero, id: "/clone-a" }, second = { ...zero, id: "/clone-b" };
    for (const sort of ["sessions", "cost", "name"] as const) {
      expect(visibleWorkspaces([second, first], sort, "")).toEqual([first, second]);
    }
  });
});
