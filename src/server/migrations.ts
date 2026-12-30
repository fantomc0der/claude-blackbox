import type { Database } from "bun:sqlite";
import { recordedVersion, unrecognizedKind } from "../shared/records";
import { folderKey, rootKey } from "../shared/folders";
import { isFacetValue } from "./facets";
import { decidedResults, explicitTitle, normalize, object, requestMessageType } from "./normalize";

/**
 * The versioned upgrade steps of the derived index that run with the first scan, in the order `Recorder.reconcile()`
 * applies them, each gated on the stored `PRAGMA user_version` being below its own. `docs/sqlite-schema.md` describes
 * what every version changed and how to add one.
 *
 * An upgrade has two halves, and the rule for which half a step belongs to is cost. The constructor of `Recorder` runs
 * before `Recorder.open()` returns, which `src/server/cli.ts` awaits before it binds the HTTP port, so it holds only
 * work that is cheap at any index size because it reads no `events` rows: the idempotent shape convergence
 * (`CREATE ... IF NOT EXISTS`, and `ALTER TABLE ... ADD COLUMN` behind `PRAGMA table_info`), the full reset of an
 * index older than version 6, the version 7 step that rewrites `sessions` values from values each row already holds,
 * and the version 21 fill (`keyFolders()`), which does the same and is also listed here, where its version advances
 * in order. A step that reads the `events` table, every event or the stored records of every recording, belongs in this
 * list instead, so a large index upgrades behind a server that is already answering instead of delaying the window.
 *
 * The same rule picks a step's shape here, because the server answers requests on the thread that runs the step, and
 * one statement holds that thread until it returns. A whole-index step `apply`s itself to the index at once, and
 * `reconcile()` runs it and the version advance in one transaction, so an interrupted upgrade leaves either the old
 * version with its rows or the new one with its; it reads no `events` row, as the version 15 step that marks every
 * recording for re-reading (`UPDATE sessions SET mtime=0, identity=''`, which the scan that follows acts on) reads
 * none. A step that reads the events table is a per-recording step: it prepares its statements and returns the fill
 * `Recorder.upgradeEach()` runs for `each` recording not already marked for re-reading, in its own transaction,
 * yielding to the event loop between recordings so the bound server keeps answering and reporting the upgrade's
 * progress; `reconcile()` advances the version only after the last recording, and not at all when a shutdown stopped
 * the step, so the fill's writes must be idempotent for the next scan to repeat the step from the start. A fill
 * rewrites values the stored records already hold, or marks the recordings whose stored rows an earlier build derived
 * differently for re-reading. Versions 18 and 19 were once whole-index steps whose one statement read every event,
 * which kept the page from loading for most of a minute after an upgrade of an index of a few gigabytes.
 *
 * Since version 20 the index keeps a recording whose file is gone (`sessions.missing_since`), and its stored records
 * are then the only copy. Such a recording can never be read again, so marking it for re-reading does nothing: a step
 * that changes what a stored row holds must fill it from the stored records for a kept recording, and
 * `upgradeEach()` passes every kept recording to a fill for that reason. An index at version 20 or above also must
 * never be opened by a build below it, whose scan deletes every recording without a file; the version check in the
 * constructor is what prevents that.
 */

/** The version a fully upgraded index reports in `PRAGMA user_version`; the constructor refuses to open a newer one. */
export const indexVersion = 22;

/** The row a per-recording step fills: a recording's id and `sessions.named`, the rank of its explicit title. */
export interface UpgradeSession { readonly id: string; readonly named: number }

/**
 * A step that marks or rewrites rows across the whole index at once, in one transaction with its version advance. It
 * reads no `events` row, so it costs the same at any index size.
 */
export interface WholeIndexStep { readonly version: number; readonly apply: (db: Database) => void }

/** A step that fills one recording at a time; `each` returns the fill `upgradeEach()` runs for every recording. */
export interface PerRecordingStep { readonly version: number; readonly each: (db: Database) => (session: UpgradeSession) => void }

export type Migration = WholeIndexStep | PerRecordingStep;

// The record types version 16 first indexed as bookkeeping or state. Version 10 kept its own list of the session state
// types it first indexed so, until the collapse into version 15, which re-reads every recording below it.
const version16NoteTypes = [
  "file-history-snapshot", "frame-link", "artifact-comment-monitor", "summary", "custom-title", "ai-title", "pr-link",
  "artifact-autoreact-ledger", "bridge-session",
];
// Parts of the messages version 17 first reads as decisions, as a stored record serializes them. An earlier build
// flagged a result holding one as a failure.
const version17DecisionTexts = [
  "[Request interrupted by user]", "[Tool call did not complete:", "[Tool call interrupted:", "[Tool call result not in this copy:",
  "[Tool call skipped:", "[Tool call not completed:", "Hook PreToolUse", "Permission for this command was denied",
  "Permission for this action ", "auto mode's safety classifier", ", so auto mode cannot determine the safety of ", " was not reviewed",
];
// The record types version 20 first recognizes, which an earlier build counted in `sessions.unrecognized`.
const version20Types = ["data-flow-records", "data-flow-incomplete", "call-started", "derived-from", "session-owner", "api-request-route", "tools-used"];

/**
 * The version 21 fill: gives every recording the key of its folder and turns the path each group holds into that key.
 * It reads `sessions.cwd` and the groups and no recording file or event, so a kept recording is filled like any other,
 * and nothing is marked for re-reading. A second run changes nothing, which lets the constructor of `Recorder` run it
 * before the port binds as well as `reconcile()` in its place in the list below.
 *
 * `group_paths.path` is a primary key, so a folder belongs to one group. Rows whose paths are spellings of one folder
 * collapse to one row: the group created first keeps the folder (`groups.rowid`, and within a group the row stored
 * first), with the spelling that row held, and the other rows are deleted. No recording is lost by that: the
 * recordings of every spelling carry the same key and so follow the folder into the group that kept it. A group that
 * lost a folder to an older group keeps its name and its other folders.
 */
export function keyFolders(db: Database): void {
  const key = db.query("UPDATE sessions SET folder=? WHERE id=?");
  for (const row of db.query<{ id: string; cwd: string; folder: string }, []>("SELECT id, cwd, folder FROM sessions").all()) {
    if (folderKey(row.cwd) !== row.folder) key.run(folderKey(row.cwd), row.id);
  }
  const held = db.query<{ row: number; path: string; spelling: string }, []>(`SELECT gp.rowid AS row, gp.path, gp.spelling FROM group_paths gp
    LEFT JOIN groups g ON g.id=gp.group_id ORDER BY g.rowid IS NULL, g.rowid, gp.rowid`).all();
  const kept = new Map<string, { row: number; path: string; spelling: string }>();
  const drop = db.query("DELETE FROM group_paths WHERE rowid=?");
  for (const row of held) {
    if (kept.has(folderKey(row.path))) drop.run(row.row);
    else kept.set(folderKey(row.path), row);
  }
  // The rows that lost are gone by now, so no kept row's key is still another row's path.
  const rewrite = db.query("UPDATE group_paths SET path=?, spelling=? WHERE rowid=?");
  for (const [folder, row] of kept) {
    const spelling = row.spelling || row.path;
    if (folder !== row.path || spelling !== row.spelling) rewrite.run(folder, spelling, row.row);
  }
}

/**
 * The version 22 fill: gives every recording the key of the folder it is filed under, which is its repository when it
 * was made in one of the repository's worktrees (`rootKey()`). Like the version 21 fill it reads `sessions.cwd` alone,
 * so a kept recording is filled like any other, nothing is marked for re-reading, and a second run changes nothing,
 * which lets the constructor of `Recorder` run it before the port binds as well. Groups are left as they are: a group
 * that names a worktree folder keeps it, and a group that names a repository takes the repository's worktrees with it
 * when its recordings are resolved, not by any row written here.
 */
export function rootFolders(db: Database): void {
  const root = db.query("UPDATE sessions SET root=? WHERE id=?");
  for (const row of db.query<{ id: string; cwd: string; root: string }, []>("SELECT id, cwd, root FROM sessions").all()) {
    if (rootKey(row.cwd) !== row.root) root.run(rootKey(row.cwd), row.id);
  }
}

export const migrations: readonly Migration[] = [
  // Version 15 marks every recording for re-reading. It stands for versions 8 to 15, which each once marked only the
  // recordings whose stored rows an earlier build normalized differently, found by a predicate over every event: the
  // type of an `api-request-blob` or session state record, a `<synthetic>` model, the error flag, a `cost-state` or
  // `relocated` record, a `turn_duration` subtype matched in the serialized record, or a stored title retitled in
  // place. Those predicates encoded how old builds parsed records, which is the fragile part, and no release wrote an
  // index between versions 7 and 17, so every index in use below 17 is a version 7 one that ran all of them in one
  // startup anyway.
  // The index is derived from read-only recordings, so a full re-read is always a correct substitute for a targeted
  // one. It reads no event, but it runs with the first scan like the steps it replaced, after the server has bound its
  // port, so that the steps that follow it, which read every event, keep their order behind it; `docs/sqlite-schema.md`
  // keeps what each version changed and the policy for collapsing a later run.
  {
    version: 15,
    apply: db => {
      db.exec("UPDATE sessions SET mtime=0, identity=''");
    },
  },
  // Version 16 keeps the Claude Code version a recording's records name and counts the records this build does not
  // recognize. The stored records hold both, so each recording is filled where it is instead of being re-read: one
  // statement reads its events' `version` and another their type and subtype, which reads every event.
  // The second also finds a record of a type version 16 first reads as a note but an earlier build read as content,
  // which kept the content in its searchable text, and marks only those recordings for re-reading. So is a recording
  // holding a record these statements need but SQLite's JSON parser rejects, which `JSON.parse` accepts, such as one
  // nested more than 1000 levels deep.
  {
    version: 16,
    each: db => {
      const insertFacet = db.query("INSERT OR IGNORE INTO session_facets(session_id,kind,value) VALUES (?,?,?)");
      const versions = db.query<{ version: unknown; sequence: number; invalid: number }, [string]>(`SELECT
        CASE WHEN json_valid(raw) THEN json_extract(raw,'$.version') END AS version, max(sequence) AS sequence, max(NOT json_valid(raw)) AS invalid
        FROM events WHERE session_id=? AND instr(raw,'"version":')>0 GROUP BY 1`);
      const kinds = db.query<{ type: string; subtype: unknown; records: number; invalid: number; stale: number }, [string, string]>(`SELECT type,
        CASE WHEN type='system' AND json_valid(raw) THEN json_extract(raw,'$.subtype')
          WHEN type='attachment' AND json_valid(raw) THEN json_extract(raw,'$.attachment.type') END AS subtype, count(*) AS records,
        max(CASE WHEN type IN ('system','attachment') OR type IN (SELECT value FROM json_each(?1)) THEN NOT json_valid(raw) ELSE 0 END) AS invalid,
        max(CASE WHEN type IN (SELECT value FROM json_each(?1)) AND json_valid(raw) THEN json_type(raw,'$.message.content') IN ('text','array')
          OR json_type(raw,'$.content') IN ('text','array') OR json_type(raw,'$.summary')='text' ELSE 0 END) AS stale
        FROM events WHERE session_id=?2 GROUP BY type, 2`);
      const notes = JSON.stringify(version16NoteTypes);
      const update = db.query("UPDATE sessions SET version=?, unrecognized=? WHERE id=?");
      const reset = db.query("UPDATE sessions SET mtime=0, identity='' WHERE id=?");
      return ({ id }) => {
        let latest = { version: "", sequence: -1 }, unrecognized = 0, reread = false;
        for (const row of versions.all(id)) {
          reread ||= Boolean(row.invalid);
          const recorded = recordedVersion(row.version);
          if (!isFacetValue(recorded)) continue;
          insertFacet.run(id, "version", recorded);
          if (latest.sequence < row.sequence) latest = { version: recorded, sequence: row.sequence };
        }
        for (const row of kinds.all(notes, id)) {
          reread ||= Boolean(row.invalid || row.stale);
          const kind = unrecognizedKind(row.type, row.subtype);
          if (kind !== null) unrecognized += row.records;
          if (kind) insertFacet.run(id, "unrecognized", kind);
        }
        update.run(latest.version, unrecognized, id);
        if (reread) reset.run(id);
      };
    },
  },
  // Version 17 reads Claude Code's `toolDenialKind` before a result's message, tells its interruptions and
  // cancellations apart from its denials, never counts its API retry banner as an error, counts a recording's API error
  // turns and decided records apart from its errors, and titles a recording by Claude Code's own precedence, agent name
  // first and summary before the first prompt, keeping the rank of the title's kind in `named`, where an earlier build
  // kept 1 for any explicit title. The counts come from the records an earlier build flagged or decided, each decided
  // record parsed to count the results in it that record a decision, so every recording is filled where it is. A
  // recording holding a title record, or titled explicitly by a field on another record, is retitled where it is from
  // those stored records. Finding a title field reads the
  // explicitly titled recordings' events, and finding an `agentName` reads every recording's events, because Claude Code's
  // transcript writer stamps a teammate's name on every record of its session and no earlier build read the field, so a
  // `named` of 0 does not rule it out. One already marked for re-reading gets its title from that read. A
  // decision an earlier build recognized stays a decision, and its label is read from the stored record whenever it is
  // shown, so only three groups of recordings are re-read: those holding a flagged or decided record with a
  // `toolDenialKind`, whose stored results lack the kind `normalize()` now copies onto them; those holding a failure
  // whose record carries part of a message version 17 first reads as a decision; and those holding a flagged `system`
  // record of subtype `api_error`, which no 2.1.302 recording holds. A recording holding an API error record SQLite's
  // JSON parser rejects is re-read too, as in version 16.
  {
    version: 17,
    each: db => {
      const counts = db.query<{ apiErrors: number | null; invalid: number | null }, [string]>(`SELECT
        sum(CASE WHEN error=1 AND instr(raw,'"isApiErrorMessage":true')>0 AND json_valid(raw) THEN json_type(raw,'$.isApiErrorMessage')='true' ELSE 0 END) AS apiErrors,
        max(CASE WHEN error=1 AND instr(raw,'"isApiErrorMessage":true')>0 THEN NOT json_valid(raw) ELSE 0 END) AS invalid
        FROM events WHERE session_id=? AND error=1`);
      const decidedRecords = db.query<{ raw: string }, [string]>("SELECT raw FROM events WHERE session_id=? AND decision=1");
      const titleRecords = db.query<{ type: string; raw: string }, [string, number]>(`SELECT type, raw FROM events WHERE session_id=?1
        AND (type IN ('agent-name','custom-title','ai-title','summary') OR instr(raw,'"agentName":')>0 OR (?2 AND (instr(raw,'"customTitle":')>0 OR instr(raw,'"aiTitle":')>0)))
        ORDER BY sequence`);
      const decided = db.query<{ found: number }, [string, string]>(`SELECT EXISTS (SELECT 1 FROM events WHERE session_id=?1 AND (error=1 OR decision=1)
        AND (instr(raw,'"toolDenialKind":')>0 OR (error=1 AND EXISTS (SELECT 1 FROM json_each(?2) WHERE instr(events.raw,value)>0))
          OR (error=1 AND type='system' AND instr(raw,'"subtype":"api_error"')>0))) AS found`);
      const fill = db.query("UPDATE sessions SET api_errors=?, decisions=? WHERE id=?");
      const retitle = db.query("UPDATE sessions SET title=?, named=? WHERE id=?");
      const reset = db.query("UPDATE sessions SET mtime=0, identity='' WHERE id=?");
      const texts = JSON.stringify(version17DecisionTexts);
      return ({ id, named }) => {
        const count = counts.get(id)!;
        if (count.invalid) { reset.run(id); return; }
        let decisions = 0;
        for (const row of decidedRecords.all(id)) {
          try { decisions += decidedResults(normalize(object(JSON.parse(row.raw)), id, 0, 0).blocks); }
          catch { reset.run(id); return; }
        }
        fill.run(count.apiErrors ?? 0, decisions, id);
        let title: ReturnType<typeof explicitTitle> = null;
        for (const row of titleRecords.all(id, Number(named > 0))) {
          let explicit: ReturnType<typeof explicitTitle> = null;
          try { explicit = explicitTitle(row.type, object(JSON.parse(row.raw))); } catch { continue; }
          if (explicit && explicit.rank >= (title?.rank ?? 0)) title = explicit;
        }
        if (title) retitle.run(title.title, title.rank, id);
        if (decided.get(id, texts)!.found) reset.run(id);
      };
    },
  },
  // Version 18 reads Claude Code's interruption marker, the `user` record it writes itself when a turn is interrupted,
  // as a stand-in like an assistant record it writes in place of a model turn, where earlier builds read it as a prompt
  // and counted it as a message. Only the recordings holding such a record are re-read; finding them reads every
  // event, so each recording is searched apart. A user record's searchable text holds its text blocks, so the marker is
  // matched there, on the records an earlier build read as messages; a prompt that quotes the marker is re-read too and
  // stays a prompt.
  {
    version: 18,
    each: db => {
      const interrupted = db.query<{ found: number }, [string]>(`SELECT EXISTS (SELECT 1 FROM events WHERE session_id=?
        AND role='user' AND category='message' AND instr(text,'[Request interrupted by user')>0) AS found`);
      const reset = db.query("UPDATE sessions SET mtime=0, identity='' WHERE id=?");
      return ({ id }) => { if (interrupted.get(id)!.found) reset.run(id); };
    },
  },
  // Version 19 leaves out of an `api-request-blob` copy's searchable text the text an earlier user or attachment
  // record holds, such as the prompt a copy repeats. Only the recordings holding a copy with searchable text are
  // re-read; finding them reads every event, so each recording is searched apart.
  {
    version: 19,
    each: db => {
      const copied = db.query<{ found: number }, [string, string]>("SELECT EXISTS (SELECT 1 FROM events WHERE session_id=? AND type=? AND text!='') AS found");
      const reset = db.query("UPDATE sessions SET mtime=0, identity='' WHERE id=?");
      return ({ id }) => { if (copied.get(id, requestMessageType)!.found) reset.run(id); };
    },
  },
  // Version 20 keeps a recording whose file is gone and counts the records stored plainly; both are new `sessions`
  // columns the constructor adds, so no stored row changes for them. It also recognizes seven record types Claude Code
  // 2.1.325 to 2.1.353 write, which an earlier build counted as unrecognized. None of them carries a message, a
  // `content`, or a `summary`, so `normalize()` reads each as it did and no recording is re-read: only the count and
  // the `unrecognized` facet rows are stale. A recording holding such a facet row has its records of that type taken
  // off the count and the row deleted, which reads its events' `type`. The facet row is the step's own guard, so a
  // repeated run changes nothing.
  {
    version: 20,
    each: db => {
      const kinds = JSON.stringify(version20Types.map(type => `type:${type}`));
      const stale = "SELECT value FROM session_facets WHERE session_id=?1 AND kind='unrecognized' AND value IN (SELECT value FROM json_each(?2))";
      const listed = db.query<{ value: string }, [string, string]>(`${stale} LIMIT 1`);
      // One pass over the recording's events counts the records of every type its facets still name.
      const records = db.query<{ count: number }, [string, string]>(`SELECT count(*) AS count FROM events WHERE session_id=?1 AND type IN (SELECT substr(value,6) FROM (${stale}))`);
      const lower = db.query("UPDATE sessions SET unrecognized=max(0,unrecognized-?) WHERE id=?");
      const drop = db.query(`DELETE FROM session_facets WHERE session_id=?1 AND kind='unrecognized' AND value IN (SELECT value FROM json_each(?2))`);
      return ({ id }) => {
        if (!listed.get(id, kinds)) return;
        lower.run(records.get(id, kinds)!.count, id);
        drop.run(id, kinds);
      };
    },
  },
  // Version 21 identifies a folder by `folderKey()` of its path instead of by the path as Claude Code recorded it, so
  // `C:\work\orbit` and `c:\work\orbit` are one workspace: `sessions.folder` holds the key of `sessions.cwd`, and
  // `group_paths.path` holds the key of the folder a group took, beside the spelling it took it with. The constructor
  // adds the two columns and has already run this fill, so the step finds nothing left to change. It is listed to
  // advance the version in its order, behind the steps before it.
  { version: 21, apply: keyFolders },
  // Version 22 files a recording made in a repository's worktree under the repository: `sessions.root` holds the key
  // of the repository for such a recording and the key of its own folder for any other. The constructor adds the
  // column and has already run this fill, for the reason version 21 gives.
  { version: 22, apply: rootFolders },
];

/** The step that writes `version`, for a test that applies one step on its own; throws when no step in the list does. */
export function migrationTo(version: number): Migration {
  const step = migrations.find(step => step.version === version);
  if (!step) throw new Error(`No index upgrade step writes version ${version}.`);
  return step;
}
