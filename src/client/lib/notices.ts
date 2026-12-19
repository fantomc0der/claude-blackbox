import type { Catalog, Session } from "../../shared/types";
import { tokenCount } from "./format";

const shownKinds = 5;
const counted = (count: number, one: string, many = `${one}s`) => `${tokenCount(count)} ${count === 1 ? one : many}`;

/** The counts of left-out lines and plainly stored records the reader last dismissed from the banner. */
export type DismissedWarnings = { lines: number; plain: number };

const leftOut = (catalog: Catalog) => catalog.malformedLines
  ? `${counted(catalog.malformedLines, "line")} in ${counted(catalog.malformedRecordings, "recording")} ${catalog.malformedLines === 1 ? "was not a valid record and was" : "were not valid records and were"} left out.` : "";
const storedPlainly = (catalog: Catalog) => catalog.degradedRecords
  ? `${counted(catalog.degradedRecords, "record")} in ${counted(catalog.degradedRecordings, "recording")} could not be interpreted, so ${catalog.degradedRecords === 1 ? "it is stored as a plain record" : "they are stored as plain records"} under All events.` : "";

/** Everything the index holds beyond a plain mirror of the files on disk, for the index status tooltip: the kept
 *  recordings, what the banner reported even after it is dismissed, and the records of kinds this build has no name
 *  for, which are indexed like any other. Empty when there is nothing to say. */
export function indexNote(catalog: Catalog): string {
  const kept = catalog.keptRecordings, unnamed = catalog.unrecognizedRecords, kinds = catalog.unrecognizedKinds;
  return [
    kept ? `${counted(catalog.sessions, "recording")}, of which ${tokenCount(kept)} no longer ${kept === 1 ? "has" : "have"} a file on disk and ${kept === 1 ? "is" : "are"} kept in Blackbox's index.` : "",
    leftOut(catalog), storedPlainly(catalog),
    unnamed ? `${catalog.malformedLines ? "Every other record is indexed." : "All records are indexed."} ${tokenCount(unnamed)} ${unnamed === 1 ? "is of a kind" : "are of kinds"} this version of Blackbox has no name for. ${unnamed === 1 ? "It appears" : "They appear"} under All events, where Raw event shows ${unnamed === 1 ? "it" : "each"} in full.` : "",
    unnamed && kinds.length ? `Kinds: ${kinds.slice(0, shownKinds).join(", ")}${kinds.length > shownKinds ? `, and ${kinds.length - shownKinds} more` : ""}.` : "",
  ].filter(Boolean).join(" ");
}

/** Whether the banner still has left-out lines or plainly stored records to report: some exist, and more than the
 *  reader dismissed. Nothing clears either count while a recording's file is gone, so the reader can. */
export function dismissible(catalog: Catalog, dismissed: DismissedWarnings): boolean {
  return (catalog.malformedLines > 0 || catalog.degradedRecords > 0) && (catalog.malformedLines > dismissed.lines || catalog.degradedRecords > dismissed.plain);
}

/** One sentence for each way the index differs from what the files hold, for the banner above the library. The two
 *  that can be dismissed return when either count grows; an unreadable source and a file that was not indexed always show. */
export function indexWarnings(catalog: Catalog, dismissed: DismissedWarnings = { lines: 0, plain: 0 }): string[] {
  const unreadable = catalog.unreadableSources, conflicts = catalog.keptConflicts.length, counts = dismissible(catalog, dismissed);
  return [
    counts ? leftOut(catalog) : "", counts ? storedPlainly(catalog) : "",
    unreadable ? `${counted(unreadable, "folder or file", "folders or files")} could not be read, so ${unreadable === 1 ? "its" : "their"} recordings may be missing or out of date.` : "",
    conflicts === 1 ? "1 file on disk does not match the copy Blackbox kept under the same name, so it was not indexed. Blackbox keeps its copy until you remove it; the file is indexed after that." : "",
    conflicts > 1 ? `${tokenCount(conflicts)} files on disk do not match the copies Blackbox kept under the same names, so they were not indexed. Blackbox keeps each copy until you remove it; its file is indexed after that.` : "",
  ].filter(Boolean);
}

/** What a kept recording's replay header says, and when another file has taken its place on disk. */
export function keptNote(conflict: boolean): string {
  return conflict ? "A different file now has this recording's name on disk. Blackbox kept its copy." : "This recording's file is no longer on disk. Blackbox kept its copy.";
}

/** The line a recording's replay header carries about the records it stores plainly. */
export function plainRecordsNote(session: Session): string {
  const plain = session.degradedCount;
  return plain ? `${counted(plain, "record")} in this recording could not be interpreted, so ${plain === 1 ? "it is stored as a plain record" : "they are stored as plain records"} under All events.` : "";
}

/** The question and consequences shown before a kept recording is removed. `subagents` are the recording's own, and
 *  `conflict` says that a different file waits at its path. */
export function removalPrompt(subagents: readonly Session[], conflict = false): { question: string; consequence: string; staying: string; replacement: string } {
  const kept = subagents.filter(agent => agent.missingSince).length, staying = subagents.length - kept;
  return {
    question: kept ? `Remove this recording and its ${counted(kept, "subagent recording")} from Blackbox?` : "Remove this recording from Blackbox?",
    consequence: kept ? "Their files are already gone, so this cannot be undone." : "Its file is already gone, so this cannot be undone.",
    staying: staying ? `${counted(staying, "subagent recording")} still ${staying === 1 ? "has a file" : "have files"} on disk and will stay.` : "",
    replacement: conflict ? "The file now on disk under its name will be indexed in its place." : "",
  };
}

/** What the toast says once a kept recording and the kept subagent recordings that went with it are removed. */
export function removalNotice(removed: number): string {
  return removed > 1 ? `Removed the recording and its ${counted(removed - 1, "subagent recording")} from Blackbox` : "Removed the recording from Blackbox";
}
