import type { Catalog, FolderCount, Workspace } from "../../shared/types";
import { folderKey, rootKey, sameFolder } from "../../shared/folders";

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

/**
 * The workspace a `workspace` URL value names. A group is named by its id, and a folder outside every group by its
 * folder key, so a URL that carries any spelling of the folder, as one written before folders had keys does, still
 * names its workspace. A folder inside a repository's worktree is filed under the repository, so a URL that names
 * the worktree, as one written before worktrees were filed there does, names the repository's workspace.
 */
export function findWorkspace(workspaces: readonly Workspace[], value: string | null): Workspace | undefined {
  if (!value) return undefined;
  return workspaces.find(workspace => workspace.id === value) ?? workspaces.find(workspace => !workspace.grouped && workspace.id === rootKey(value));
}

export interface SourceFolder { path: string; group: string; count: number; mainCount: number; worktrees: number }

/** How many folders inside worktrees are filed under a workspace's folders, which its count and cost include. */
export function worktreeFolders(workspace: Workspace, folders: FolderCount[]): number {
  const paths = new Set(workspace.paths.map(folderKey));
  return folders.reduce((sum, folder) => sum + (paths.has(folderKey(folder.path)) ? folder.worktrees : 0), 0);
}

/**
 * The folders the grouping dialog offers, sorted by path, each with the group that already claims it. These are the
 * catalog's source folders, so a repository stands for the worktrees filed under it and a worktree is listed on its
 * own only where a group names it. A folder is
 * listed when it has recordings to show under `agents`, as the sidebar lists its workspace, or when `keep` names it:
 * the folders of the group being edited stay listed, so one that holds only subagent recordings, or none any more,
 * can still be taken out of the group. `filter` narrows the list by path. Folders are matched by key, so a path
 * written with another spelling of a folder names that folder.
 */
export function sourceFolders(catalog: Pick<Catalog, "workspaces" | "folders">, options: { agents: boolean; keep?: readonly string[]; filter?: string }): SourceFolder[] {
  const counts = new Map(catalog.folders.map(folder => [folderKey(folder.path), folder]));
  const keep = new Set(options.keep?.map(folderKey)), matches = folderMatcher(options.filter || "");
  return catalog.workspaces.flatMap(workspace => workspace.paths.map(path => { const folder = counts.get(folderKey(path)); return { path, group: workspace.grouped ? workspace.id : "", count: folder?.count ?? 0, mainCount: folder?.mainCount ?? 0, worktrees: folder?.worktrees ?? 0 }; }))
    .filter(source => (keep.has(folderKey(source.path)) || shownCount(source, options.agents) > 0) && matches(source.path))
    .sort((left, right) => left.path.localeCompare(right.path));
}

/** A workspace's folders that have recordings to show under `agents`, and `keep`, the folder a filter already names. */
export function shownPaths(workspace: Workspace, folders: FolderCount[], agents: boolean, keep: string | null = null): string[] {
  const counts = new Map(folders.map(folder => [folderKey(folder.path), folder]));
  return workspace.paths.filter(path => (keep !== null && sameFolder(path, keep)) || shownCount(counts.get(folderKey(path)) || { count: 0 }, agents) > 0);
}

/**
 * The grouping dialog's selection after its select-all control acts on the folders in view. Only those are added or
 * removed, so a folder the filter hides keeps its state, and the folders already selected keep their order. A folder
 * selected under one spelling is not added again under another.
 */
export function selectFolders(selected: string[], inView: string[], select: boolean): string[] {
  const current = new Set(selected.map(folderKey));
  if (select) return [...selected, ...inView.filter(path => !current.has(folderKey(path)))];
  const cleared = new Set(inView.map(folderKey));
  return selected.filter(path => !cleared.has(folderKey(path)));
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
