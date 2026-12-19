import { expect, test } from "bun:test";
import { indexNote, indexWarnings, plainRecordsNote, removalNotice, removalPrompt } from "../src/client/lib/notices";
import type { Catalog, Session } from "../src/shared/types";

const catalog = (fields: Partial<Catalog>) => ({ sessions: 297, keptRecordings: 0, unrecognizedRecords: 0, unrecognizedKinds: [], malformedLines: 0, malformedRecordings: 0,
  degradedRecords: 0, degradedRecordings: 0, unreadableSources: 0, keptConflicts: [], ...fields }) as unknown as Catalog;
const agent = (missingSince: string) => ({ missingSince }) as Session;

test("the index status describes kept recordings and newer kinds as information, and says nothing when there are none", () => {
  expect(indexNote(catalog({}))).toBe("");
  expect(indexNote(catalog({ keptRecordings: 96 }))).toBe("297 recordings, of which 96 no longer have a file on disk and are kept in Blackbox's index.");
  expect(indexNote(catalog({ sessions: 1, keptRecordings: 1 }))).toBe("1 recording, of which 1 no longer has a file on disk and is kept in Blackbox's index.");
  expect(indexNote(catalog({ unrecognizedRecords: 5299, unrecognizedKinds: ["type:a", "type:b", "type:c", "type:d", "type:e", "type:f", "type:g"] })))
    .toBe("All records are indexed. 5,299 are of kinds newer than this version of Blackbox, so they appear as plain records under All events. Kinds: type:a, type:b, type:c, type:d, type:e, and 2 more.");
  expect(indexNote(catalog({ keptRecordings: 2, unrecognizedRecords: 1, unrecognizedKinds: ["type:a"] })))
    .toBe("297 recordings, of which 2 no longer have a file on disk and are kept in Blackbox's index. All records are indexed. 1 is of a kind newer than this version of Blackbox, so it appears as a plain record under All events. Kinds: type:a.");
  for (const text of [indexNote(catalog({ keptRecordings: 2, unrecognizedRecords: 3, unrecognizedKinds: ["type:a"] }))]) expect(text).not.toMatch(/unrecognized|format|Claude Code deleted/i);
});

test("the banner gives one sentence to each way the index differs from the files", () => {
  expect(indexWarnings(catalog({ keptRecordings: 96, unrecognizedRecords: 5299 }))).toEqual([]);
  expect(indexWarnings(catalog({ malformedLines: 3, malformedRecordings: 2, degradedRecords: 5, degradedRecordings: 1, unreadableSources: 1, keptConflicts: ["a"] }))).toEqual([
    "3 lines in 2 recordings were not valid records and were left out.",
    "5 records in 1 recording could not be interpreted, so they are stored as plain records under All events.",
    "1 folder or file could not be read, so its recordings may be missing or out of date.",
    "1 file on disk does not match the copy Blackbox kept under the same name, so it was not indexed. Remove the kept recording to index the file.",
  ]);
  expect(indexWarnings(catalog({ malformedLines: 1, malformedRecordings: 1, degradedRecords: 1, degradedRecordings: 1, unreadableSources: 2, keptConflicts: ["a", "b"] }))).toEqual([
    "1 line in 1 recording was not a valid record and was left out.",
    "1 record in 1 recording could not be interpreted, so it is stored as a plain record under All events.",
    "2 folders or files could not be read, so their recordings may be missing or out of date.",
    "2 files on disk do not match the copies Blackbox kept under the same names, so they were not indexed. Remove a kept recording to index its file.",
  ]);
});

test("a recording's header and its removal prompt count what they name", () => {
  expect(plainRecordsNote({ degradedCount: 0 } as Session)).toBe("");
  expect(plainRecordsNote({ degradedCount: 2 } as Session)).toBe("2 records in this recording could not be interpreted, so they are stored as plain records under All events.");
  expect(removalPrompt([])).toEqual({ question: "Remove this recording from Blackbox?", consequence: "Its file is already gone, so this cannot be undone.", staying: "" });
  expect(removalPrompt([agent("2026-12-18T00:00:00.000Z"), agent("2026-12-18T00:00:00.000Z"), agent("2026-12-18T00:00:00.000Z"), agent("2026-12-18T00:00:00.000Z"), agent(""), agent("")])).toEqual({
    question: "Remove this recording and its 4 subagent recordings from Blackbox?", consequence: "Their files are already gone, so this cannot be undone.",
    staying: "2 subagent recordings still have files on disk and will stay.",
  });
  expect(removalPrompt([agent("")])).toEqual({ question: "Remove this recording from Blackbox?", consequence: "Its file is already gone, so this cannot be undone.", staying: "1 subagent recording still has a file on disk and will stay." });
  expect([removalNotice(1), removalNotice(2), removalNotice(5)]).toEqual(["Removed the recording from Blackbox", "Removed the recording and its 1 subagent recording from Blackbox", "Removed the recording and its 4 subagent recordings from Blackbox"]);
});
