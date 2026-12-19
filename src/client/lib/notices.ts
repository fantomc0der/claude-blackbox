import type { Catalog, Session } from "../../shared/types";
import { tokenCount } from "./format";

const shownKinds = 5;
const counted = (count: number, one: string, many = `${one}s`) => `${tokenCount(count)} ${count === 1 ? one : many}`;

/** What the index holds beyond a plain mirror of the files on disk, for the index status tooltip. None of it is a
 *  fault: every record named here is indexed. Empty when there is nothing to say. */
export function indexNote(catalog: Catalog): string {
  const kept = catalog.keptRecordings, newer = catalog.unrecognizedRecords, kinds = catalog.unrecognizedKinds;
  return [
    kept ? `${counted(catalog.sessions, "recording")}, of which ${tokenCount(kept)} no longer ${kept === 1 ? "has" : "have"} a file on disk and ${kept === 1 ? "is" : "are"} kept in Blackbox's index.` : "",
    newer ? `All records are indexed. ${tokenCount(newer)} ${newer === 1 ? "is of a kind" : "are of kinds"} newer than this version of Blackbox, so ${newer === 1 ? "it appears as a plain record" : "they appear as plain records"} under All events.` : "",
    newer && kinds.length ? `Kinds: ${kinds.slice(0, shownKinds).join(", ")}${kinds.length > shownKinds ? `, and ${kinds.length - shownKinds} more` : ""}.` : "",
  ].filter(Boolean).join(" ");
}

/** One sentence for each way the index differs from what the files hold, for the banner above the library. */
export function indexWarnings(catalog: Catalog): string[] {
  const lines = catalog.malformedLines, plain = catalog.degradedRecords, unreadable = catalog.unreadableSources, conflicts = catalog.keptConflicts.length;
  return [
    lines ? `${counted(lines, "line")} in ${counted(catalog.malformedRecordings, "recording")} ${lines === 1 ? "was not a valid record and was" : "were not valid records and were"} left out.` : "",
    plain ? `${counted(plain, "record")} in ${counted(catalog.degradedRecordings, "recording")} could not be interpreted, so ${plain === 1 ? "it is stored as a plain record" : "they are stored as plain records"} under All events.` : "",
    unreadable ? `${counted(unreadable, "folder or file", "folders or files")} could not be read, so ${unreadable === 1 ? "its" : "their"} recordings may be missing or out of date.` : "",
    conflicts === 1 ? "1 file on disk does not match the copy Blackbox kept under the same name, so it was not indexed. Remove the kept recording to index the file." : "",
    conflicts > 1 ? `${tokenCount(conflicts)} files on disk do not match the copies Blackbox kept under the same names, so they were not indexed. Remove a kept recording to index its file.` : "",
  ].filter(Boolean);
}

/** The lines a recording's replay header carries about how it is stored. */
export function plainRecordsNote(session: Session): string {
  const plain = session.degradedCount;
  return plain ? `${counted(plain, "record")} in this recording could not be interpreted, so ${plain === 1 ? "it is stored as a plain record" : "they are stored as plain records"} under All events.` : "";
}

/** The question and consequences shown before a kept recording is removed. `subagents` are the recording's own. */
export function removalPrompt(subagents: readonly Session[]): { question: string; consequence: string; staying: string } {
  const kept = subagents.filter(agent => agent.missingSince).length, staying = subagents.length - kept;
  return {
    question: kept ? `Remove this recording and its ${counted(kept, "subagent recording")} from Blackbox?` : "Remove this recording from Blackbox?",
    consequence: kept ? "Their files are already gone, so this cannot be undone." : "Its file is already gone, so this cannot be undone.",
    staying: staying ? `${counted(staying, "subagent recording")} still ${staying === 1 ? "has a file" : "have files"} on disk and will stay.` : "",
  };
}

/** What the toast says once a kept recording and the kept subagent recordings that went with it are removed. */
export function removalNotice(removed: number): string {
  return removed > 1 ? `Removed the recording and its ${counted(removed - 1, "subagent recording")} from Blackbox` : "Removed the recording from Blackbox";
}
