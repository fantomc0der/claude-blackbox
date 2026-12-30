/**
 * The key that identifies a recorded working directory. Claude Code's clients spell one Windows folder differently,
 * `C:\work\orbit` from one and `c:\work\orbit` from another, so everything that groups, joins, filters, or compares
 * folders uses this key and never the recorded spelling: `sessions.folder` and `group_paths.path` store it, and the
 * client derives it for the paths the catalog and the URL carry.
 *
 * A Windows-shaped path, one that starts with a drive letter and a colon or with the `\\` of a UNC path, is lower-cased,
 * takes `\` for every separator, and loses its trailing separators. Any other path loses only its trailing `/`, and
 * keeps its case, because the path alone cannot say whether its filesystem folds case. A path made of separators alone
 * keeps one, so a filesystem root never becomes the empty key, which stands for a recording that names no folder.
 *
 * The key is computed here and never in SQL: SQLite's `lower()` folds only ASCII letters, so it would disagree with
 * this function about any other letter. Applying the function to a key returns the key.
 */
export function folderKey(path: string): string {
  if (/^[A-Za-z]:/.test(path) || path.startsWith("\\\\")) return path.replaceAll("/", "\\").toLowerCase().replace(/(?!^)\\+$/, "");
  return path.replace(/(?!^)\/+$/, "");
}

/**
 * The worktree `path` is inside, as the repository it belongs to, in the spelling `path` carries, and the worktree's
 * name, or null when `path` is not inside a worktree. Claude Code keeps the worktrees it creates inside the
 * repository, at `<repository>/.claude/worktrees/<name>`, so a path that holds those segments in a row, with a name
 * after them, names a worktree or a folder inside one, and everything before `.claude` is its repository. The first match counts, so a worktree nested in another belongs to
 * the outermost repository. The segment names fold case in a Windows-shaped path, as `folderKey()` folds it, and
 * nowhere else. A worktree kept anywhere else cannot be told from an unrelated folder and is not one here.
 */
export function worktree(path: string): { root: string; name: string } | null {
  const windows = /^[A-Za-z]:/.test(path) || path.startsWith("\\\\");
  const found = (windows ? /^(.*?)[\\/]+\.claude[\\/]+worktrees[\\/]+([^\\/]+)/i : /^(.*?)\/+\.claude\/+worktrees\/+([^/]+)/).exec(path);
  if (!found) return null;
  const [, before, name] = found as unknown as [string, string, string];
  // A drive or the filesystem root keeps its separator, and a path that begins at `.claude` names no repository.
  const root = windows ? (/^[A-Za-z]:$/.test(before) ? `${before}\\` : before) : before || "/";
  return root ? { root, name } : null;
}

/** The repository `path` belongs to when it is inside one of the repository's worktrees, or null. */
export function worktreeRoot(path: string): string | null {
  return worktree(path)?.root ?? null;
}

/**
 * The key of the folder a recording made in `path` is filed under: its repository when `path` is inside one of the
 * repository's worktrees, and `path` itself otherwise. `sessions.root` stores it.
 */
export function rootKey(path: string): string {
  return folderKey(worktreeRoot(path) ?? path);
}

/** Whether two recorded paths are spellings of one folder. */
export function sameFolder(left: string, right: string): boolean {
  return folderKey(left) === folderKey(right);
}
