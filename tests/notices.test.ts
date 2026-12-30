import { expect, test } from "bun:test";
import { dismissible, indexNote, indexWarnings, keptNote, plainRecordsNote, removalNotice, removalPrompt } from "../src/client/lib/notices";
import type { Catalog, Session } from "../src/shared/types";

const catalog = (fields: Partial<Catalog>) => ({ sessions: 297, keptRecordings: 0, unrecognizedRecords: 0, unrecognizedKinds: [], malformedLines: 0, malformedRecordings: 0,
  degradedRecords: 0, degradedRecordings: 0, unreadableSources: 0, keptConflicts: [], ...fields }) as unknown as Catalog;
const agent = (missingSince: string) => ({ missingSince }) as Session;

test("the index status describes kept recordings and kinds without a name as information, and says nothing when there are none", () => {
  expect(indexNote(catalog({}))).toBe("");
  expect(indexNote(catalog({ keptRecordings: 96 }))).toBe("297 recordings, of which 96 no longer have a file on disk and are kept in Blackbox's index.");
  expect(indexNote(catalog({ sessions: 1, keptRecordings: 1 }))).toBe("1 recording, of which 1 no longer has a file on disk and is kept in Blackbox's index.");
  expect(indexNote(catalog({ unrecognizedRecords: 5299, unrecognizedKinds: ["type:a", "type:b", "type:c", "type:d", "type:e", "type:f", "type:g"] })))
    .toBe("All records are indexed. 5,299 are of kinds this version of Blackbox has no name for. They appear under All events, where Raw event shows each in full. Kinds: type:a, type:b, type:c, type:d, type:e, and 2 more.");
  expect(indexNote(catalog({ keptRecordings: 2, unrecognizedRecords: 1, unrecognizedKinds: ["type:a"] })))
    .toBe("297 recordings, of which 2 no longer have a file on disk and are kept in Blackbox's index. All records are indexed. 1 is of a kind this version of Blackbox has no name for. It appears under All events, where Raw event shows it in full. Kinds: type:a.");
  // What the banner reports stays here after it is dismissed, and a left-out line is never called indexed.
  expect(indexNote(catalog({ malformedLines: 3, malformedRecordings: 2, degradedRecords: 1, degradedRecordings: 1, unrecognizedRecords: 2, unrecognizedKinds: ["type:a"] })))
    .toBe("3 lines in 2 recordings were not valid records and were left out. 1 record in 1 recording could not be interpreted, so it is stored as a plain record under All events. Every other record is indexed. 2 are of kinds this version of Blackbox has no name for. They appear under All events, where Raw event shows each in full. Kinds: type:a.");
  // "Plain record" names only a record that could not be interpreted.
  for (const text of [indexNote(catalog({ keptRecordings: 2, unrecognizedRecords: 3, unrecognizedKinds: ["type:a"] }))]) expect(text).not.toMatch(/unrecognized|format|plain|newer|Claude Code deleted/i);
});

test("the banner gives one sentence to each way the index differs from the files", () => {
  expect(indexWarnings(catalog({ keptRecordings: 96, unrecognizedRecords: 5299 }))).toEqual([]);
  expect(indexWarnings(catalog({ malformedLines: 3, malformedRecordings: 2, degradedRecords: 5, degradedRecordings: 1, unreadableSources: 1, keptConflicts: ["a"] }))).toEqual([
    "3 lines in 2 recordings were not valid records and were left out.",
    "5 records in 1 recording could not be interpreted, so they are stored as plain records under All events.",
    "1 folder or file could not be read, so its recordings may be missing or out of date.",
    "1 file on disk does not match the copy Blackbox kept under the same name, so it was not indexed. Blackbox keeps its copy until you remove it; the file is indexed after that.",
  ]);
  expect(indexWarnings(catalog({ malformedLines: 1, malformedRecordings: 1, degradedRecords: 1, degradedRecordings: 1, unreadableSources: 2, keptConflicts: ["a", "b"] }))).toEqual([
    "1 line in 1 recording was not a valid record and was left out.",
    "1 record in 1 recording could not be interpreted, so it is stored as a plain record under All events.",
    "2 folders or files could not be read, so their recordings may be missing or out of date.",
    "2 files on disk do not match the copies Blackbox kept under the same names, so they were not indexed. Blackbox keeps each copy until you remove it; its file is indexed after that.",
  ]);
});

test("dismissed counts stay out of the banner until one of them grows, and nothing else can be dismissed", () => {
  const counts = catalog({ malformedLines: 3, malformedRecordings: 2, degradedRecords: 5, degradedRecordings: 1, unreadableSources: 1 });
  expect(dismissible(counts, { lines: 0, plain: 0 })).toBe(true);
  expect(dismissible(counts, { lines: 3, plain: 5 })).toBe(false);
  expect(indexWarnings(counts, { lines: 3, plain: 5 })).toEqual(["1 folder or file could not be read, so its recordings may be missing or out of date."]);
  expect(indexWarnings(catalog({ malformedLines: 3, malformedRecordings: 2 }), { lines: 3, plain: 0 })).toEqual([]);
  // Either count growing brings both sentences back.
  for (const dismissed of [{ lines: 2, plain: 5 }, { lines: 3, plain: 4 }]) {
    expect(dismissible(counts, dismissed)).toBe(true);
    expect(indexWarnings(counts, dismissed)).toHaveLength(3);
  }
  expect(dismissible(catalog({ unreadableSources: 1, keptConflicts: ["a"] }), { lines: 0, plain: 0 })).toBe(false);
});

test("a recording's header and its removal prompt count what they name", () => {
  expect(keptNote(false)).toBe("This recording's file is no longer on disk. Blackbox kept its copy.");
  expect(keptNote(true)).toBe("A different file now has this recording's name on disk. Blackbox kept its copy.");
  expect(plainRecordsNote({ degradedCount: 0 } as Session)).toBe("");
  expect(plainRecordsNote({ degradedCount: 2 } as Session)).toBe("2 records in this recording could not be interpreted, so they are stored as plain records under All events.");
  expect(removalPrompt([])).toEqual({ question: "Remove this recording from Blackbox?", consequence: "Its file is already gone, so this cannot be undone.", staying: "", replacement: "" });
  expect(removalPrompt([agent("2026-12-18T00:00:00.000Z"), agent("2026-12-18T00:00:00.000Z"), agent("2026-12-18T00:00:00.000Z"), agent("2026-12-18T00:00:00.000Z"), agent(""), agent("")])).toEqual({
    question: "Remove this recording and its 4 subagent recordings from Blackbox?", consequence: "Their files are already gone, so this cannot be undone.",
    staying: "2 subagent recordings still have files on disk and will stay.", replacement: "",
  });
  expect(removalPrompt([agent("")], true)).toEqual({ question: "Remove this recording from Blackbox?", consequence: "Its file is already gone, so this cannot be undone.",
    staying: "1 subagent recording still has a file on disk and will stay.", replacement: "The file now on disk under its name will be indexed in its place." });
  expect([removalNotice(1), removalNotice(2), removalNotice(5)]).toEqual(["Removed the recording from Blackbox", "Removed the recording and its 1 subagent recording from Blackbox", "Removed the recording and its 4 subagent recordings from Blackbox"]);
});
