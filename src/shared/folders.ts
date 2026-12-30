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

/** Whether two recorded paths are spellings of one folder. */
export function sameFolder(left: string, right: string): boolean {
  return folderKey(left) === folderKey(right);
}
