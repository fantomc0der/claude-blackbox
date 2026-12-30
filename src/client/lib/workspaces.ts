import type { Catalog, FolderCount, Workspace } from "../../shared/types";

export type WorkspaceSort = "sessions" | "cost" | "name";
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function workspaceSort(value: string | null): WorkspaceSort {
  return value === "cost" || value === "name" ? value : "sessions";
}

/** A case-insensitive substring test that treats both path separators alike, so a filter typed either way finds the folder. */
export function folderMatcher(filter: string): (value: string) => boolean {
  const query = filter.trim().toLocaleLowerCase().replaceAll("\\", "/");
  return value => value.toLocaleLowerCase().replaceAll("\\", "/").includes(query);
}

/**
 * The recordings a workspace or folder has to show: all of them while subagents are listed, otherwise its main
 * sessions. Every list of workspaces or folders leaves out an entry that has none, so the sidebar, the source folder
 * filter and the grouping dialog agree on what the library holds.
 */
export function shownCount(entry: { count: number; mainCount?: number }, agents: boolean): number {
  return agents ? entry.count : entry.mainCount ?? entry.count;
}

export interface SourceFolder { path: string; group: string; count: number; mainCount: number }

/**
 * The folders the grouping dialog offers, sorted by path, each with the group that already claims it. A folder is
 * listed when it has recordings to show under `agents`, as the sidebar lists its workspace, or when `keep` names it:
 * the folders of the group being edited stay listed, so one that holds only subagent recordings, or none any more,
 * can still be taken out of the group. `filter` narrows the list by path.
 */
export function sourceFolders(catalog: Pick<Catalog, "workspaces" | "folders">, options: { agents: boolean; keep?: readonly string[]; filter?: string }): SourceFolder[] {
  const counts = new Map(catalog.folders.map(folder => [folder.path, folder]));
  const keep = new Set(options.keep), matches = folderMatcher(options.filter || "");
  return catalog.workspaces.flatMap(workspace => workspace.paths.map(path => ({ path, group: workspace.grouped ? workspace.id : "", count: counts.get(path)?.count ?? 0, mainCount: counts.get(path)?.mainCount ?? 0 })))
    .filter(source => (keep.has(source.path) || shownCount(source, options.agents) > 0) && matches(source.path))
    .sort((left, right) => left.path.localeCompare(right.path));
}

/** A workspace's folders that have recordings to show under `agents`, and `keep`, the folder a filter already names. */
export function shownPaths(workspace: Workspace, folders: FolderCount[], agents: boolean, keep: string | null = null): string[] {
  const counts = new Map(folders.map(folder => [folder.path, folder]));
  return workspace.paths.filter(path => path === keep || shownCount(counts.get(path) || { count: 0 }, agents) > 0);
}

/**
 * The grouping dialog's selection after its select-all control acts on the folders in view. Only those are added or
 * removed, so a folder the filter hides keeps its state, and the folders already selected keep their order.
 */
export function selectFolders(selected: string[], inView: string[], select: boolean): string[] {
  const current = new Set(selected);
  if (select) return [...selected, ...inView.filter(path => !current.has(path))];
  const cleared = new Set(inView);
  return selected.filter(path => !cleared.has(path));
}

export function visibleWorkspaces(workspaces: Workspace[], sort: WorkspaceSort, filter: string): Workspace[] {
  const matches = folderMatcher(filter);
  return workspaces.filter(workspace => matches(workspace.name) || workspace.paths.some(matches)).sort((left, right) => {
    const byName = names.compare(left.name, right.name) || names.compare(left.id, right.id) || left.id.localeCompare(right.id);
    if (sort === "sessions") return right.count - left.count || byName;
    if (sort === "cost") {
      const leftPriced = left.usage.requests > left.usage.unpricedRequests;
      const rightPriced = right.usage.requests > right.usage.unpricedRequests;
      return Number(rightPriced) - Number(leftPriced) || right.usage.costUSD - left.usage.costUSD || byName;
    }
    return byName;
  });
}
