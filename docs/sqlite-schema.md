# SQLite index schema

claude-blackbox keeps one SQLite database, `index.sqlite`, in its state directory. It is the derived index of the Claude Code recordings the server reads, plus the user's bookmarks and workspace groups. Everything below is derived from `src/server/recorder.ts`, which owns the schema, the upgrade steps that complete on open, and the scan that fills the index, from `src/server/queries.ts`, which holds every query the HTTP routes serve and the bookmark and workspace group writes, and from `src/server/migrations.ts`, which lists the versioned upgrade steps that run with the first scan, together with the normalization and usage helpers they call.

## Overview

`src/server/cli.ts` chooses the state directory: `--state-dir` when given, otherwise `~/.cache/claude-blackbox/<source-directory-hash>/`, where the hash is the first 12 hexadecimal characters of the SHA-256 of the absolute Claude data directory path (`--dir`, else `CLAUDE_CONFIG_DIR`, else `~/.claude`) as given, before directory links are resolved. `Recorder.open()` resolves both the data directory and the state directory through existing directory links, refuses a state directory that is the data directory or lies inside it (compared case-insensitively on Windows), creates the state directory with mode `0700`, and opens `index.sqlite` with `create: true`.

The index is derived data with one exception. Every row in `sessions`, `events`, `usage_records`, `session_costs`, `tool_results`, `tool_calls`, `session_facets`, and `event_fts` is written from the JSONL recordings under `<data directory>/projects`, which the server only reads, and can be rebuilt from them for as long as the files exist. Claude Code deletes recordings older than its retention period (`cleanupPeriodDays`, 30 days when unset), so the index keeps a recording whose file is gone (see [Kept recordings](#kept-recordings)): from then on its rows are the only copy, and deleting the state directory loses it. The three user-owned tables, `bookmarks`, `groups`, and `group_paths`, exist nowhere else; deleting the state directory loses them, as the README says.

The index holds sensitive, unencrypted transcript content. `events.raw` stores every recorded record verbatim, `events.text` stores its searchable flattening, and `tool_results.raw` stores recorded tool output. Protect the state directory like the Claude directory itself.

On every open, the constructor runs the `schema` script, which begins with four pragmas:

| Pragma | Scope | Effect |
| --- | --- | --- |
| `journal_mode = WAL` | Persistent in the database file | Readers and the writer do not block each other, so a separate read-only connection can inspect the index while the server writes to it. |
| `secure_delete = ON` | This connection | Deleted rows, and the pages a delete frees, are overwritten with zeros instead of staying readable in the file. A recording the user removes is so erased once the write-ahead log is checkpointed (see [Kept recordings](#kept-recordings)). Content a build without this pragma deleted, or left in unused parts of a page, is not overwritten until SQLite reuses that space, and every earlier re-read of a recording left such copies; no step compacts the file to clear them. `FAST` is not enough: it leaves freed pages as they are, and the full-text index frees pages holding a recording's terms every time it merges segments. |
| `busy_timeout = 5000` | This connection | A locked database waits up to five seconds instead of failing. |
| `foreign_keys = ON` | This connection | `ON DELETE CASCADE` on the derived tables runs; a connection that does not set this pragma (for example a read-only inspection connection) does not inherit it. |

The code sets no other pragma; `synchronous`, `page_size`, and the rest keep SQLite's defaults. Because of WAL mode, `index.sqlite-wal` and `index.sqlite-shm` sit beside `index.sqlite` while a connection is open. A clean close checkpoints and removes them; after a forced exit they can remain and hold committed data, so a backup of the state directory must include all three files.

The schema version lives in `PRAGMA user_version` and is currently 21 (see [Schema versions](#schema-versions)).

## Derived and user-owned data

| Table | Kind | Filled by | Removed by |
| --- | --- | --- | --- |
| `sessions` | Derived | `reconcile()`, one row per recording file | `reconcile()` when the file is gone from a complete scan |
| `events` | Derived | `reconcile()`, one row per complete JSONL record | A re-index of its recording, or the cascade from `sessions` |
| `usage_records` | Derived | `reconcile()` from `readUsage()` in `src/server/usage.ts` | A re-index, or the cascade from `sessions` |
| `session_costs` | Derived | `reconcile()` from `readCostState()` in `src/server/usage.ts`, at most one row per recording | A re-index, or the cascade from `sessions` |
| `tool_results` | Derived | `reconcile()` from `tool_result` blocks | The cascade from `events` or `sessions` |
| `tool_calls` | Derived | `reconcile()` from `tool_use` blocks | The cascade from `events` or `sessions` |
| `session_facets` | Derived | `reconcile()` | A re-index, or the cascade from `sessions` |
| `event_fts` | Derived | The `event_insert` trigger | The `event_delete` trigger |
| `bookmarks` | User-owned | `bookmark()` behind `PUT /api/sessions/:id/bookmark` | `bookmark()` with `false` |
| `groups` | User-owned | `saveGroup()` behind `POST /api/groups` | `deleteGroup()` behind `DELETE /api/groups/:id` |
| `group_paths` | User-owned | `saveGroup()` | `saveGroup()` rewriting a group, or the cascade from `groups` |

Resets and migrations preserve the user-owned tables by construction. No migration drops a table, and none deletes or rewrites a row of a user-owned table but the version 21 step, which turns each `group_paths.path` into the key of the folder it named and deletes a row only when another row already holds that folder (see [Folder keys](#folder-keys)). Every reset is the single statement `UPDATE sessions SET mtime=0, identity=''`, which only marks recordings for re-reading. When the next scan re-reads a marked recording, it deletes that recording's `events`, `usage_records`, `session_costs`, and `session_facets` rows (the `tool_results` and `tool_calls` rows go with their events through `ON DELETE CASCADE`) and zeroes the counters on the `sessions` row, but the `sessions` row itself and its `id` stay. The id is deterministic, the first 24 hexadecimal characters of the SHA-256 of the path relative to the data directory that the recording had when it was first indexed, so a `bookmarks` row keeps matching its recording across any number of re-indexes, and so does a `group_paths` row, which is keyed by the folder rather than by a recording at all. A recording that Claude Code moves to another project folder keeps its row too (see [Incremental indexing](#incremental-indexing)), so its id then no longer equals the hash of its current path.

Neither `bookmarks.session_id` nor `group_paths.path` declares a foreign key to `sessions`. A bookmark of a recording whose file disappears stays in the table as an orphan that no query returns (the catalog counts bookmarks through a join on `sessions`), and matches again if a recording with the same relative path returns. `saveGroup()` checks each path's key against `sessions.folder` only at save time, so a group keeps a folder after the last recording made in it leaves the index.

## Entity relationships

Solid lines are declared foreign keys, all with `ON DELETE CASCADE`. Dotted lines are relationships without a foreign key: `event_fts` follows `events` through its triggers, a call and its result share `(session_id, tool_id)`, a group path matches `sessions.folder`, or for a recording made in a repository's worktree that no group names, `sessions.root`, and a bookmark matches `sessions.id`.

```mermaid
erDiagram
  sessions ||--o{ events : "session_id"
  sessions ||--o{ usage_records : "session_id"
  sessions ||--o| session_costs : "session_id"
  sessions ||--o{ session_facets : "session_id"
  sessions ||--o{ tool_calls : "session_id"
  sessions ||--o{ tool_results : "session_id"
  events ||--o{ tool_calls : "event_row"
  events ||--o{ tool_results : "event_row"
  events ||..|| event_fts : "rowid, by triggers"
  tool_calls |o..o| tool_results : "session_id, tool_id"
  groups ||--o{ group_paths : "group_id"
  group_paths |o..o{ sessions : "path = folder, else root"
  sessions |o..o| bookmarks : "id = session_id"

  sessions {
    TEXT id PK "sha256 of first relative path, 24 hex"
    TEXT session_id
    TEXT source UK "absolute recording path"
    TEXT cwd
    TEXT title
    TEXT branch
    TEXT model
    TEXT started
    TEXT updated
    INTEGER events
    INTEGER messages
    INTEGER tools
    INTEGER errors
    INTEGER edits
    INTEGER agent
    INTEGER size
    REAL mtime "0 marks for re-read"
    INTEGER cursor
    TEXT fingerprint "prefix checkpoint"
    INTEGER warnings
    INTEGER named
    TEXT identity "device:inode"
    TEXT tailprint "tail checkpoint"
    INTEGER turns "turn_duration records"
    INTEGER active_ms "sum of their durationMs"
    TEXT version "last Claude Code version named"
    INTEGER unrecognized "records of unknown kinds"
    INTEGER api_errors "API error turns among errors"
    INTEGER decisions "tool results with a decision"
    TEXT missing_since "when its file was first found gone"
    INTEGER degraded "records stored plainly"
    TEXT folder "folderKey() of cwd"
    TEXT root "rootKey() of cwd"
  }
  events {
    INTEGER rowid PK "reused after a re-index"
    TEXT event_id UK "sessions.id-offset, stable"
    TEXT session_id FK
    INTEGER sequence
    INTEGER offset
    TEXT category
    TEXT type
    INTEGER error
    TEXT tools
    TEXT raw "whole record"
    TEXT text "searchable text"
    TEXT role
    TEXT timestamp
    TEXT model
    TEXT cwd
    INTEGER has_thinking
    INTEGER has_tools
    INTEGER decision
  }
  event_fts {
    INTEGER rowid "events.rowid"
    TEXT text "FTS5 external content"
  }
  usage_records {
    TEXT session_id PK, FK
    TEXT request_key PK
    INTEGER input
    INTEGER output
    INTEGER cache_creation
    INTEGER cache_read
    REAL cost
    INTEGER recorded
    INTEGER sidechain
    TEXT model
    TEXT effort
    TEXT rates
    INTEGER unrated
    TEXT reason
  }
  session_costs {
    TEXT session_id PK, FK
    REAL cost "Claude Code's totalCostUSD"
    TEXT started
    INTEGER unknown_models
    TEXT model_usage "JSON by normalized model"
    REAL api_ms "totalAPIDuration or NULL"
    REAL tool_ms "totalToolDuration or NULL"
  }
  tool_calls {
    TEXT session_id PK, FK
    TEXT tool_id PK
    TEXT name
    INTEGER event_row FK
  }
  tool_results {
    TEXT session_id PK, FK
    TEXT tool_id PK
    TEXT raw "the tool_result block"
    INTEGER event_row FK
  }
  session_facets {
    TEXT session_id PK, FK
    TEXT kind PK "model, cwd, tool, version, or unrecognized"
    TEXT value PK
  }
  bookmarks {
    TEXT session_id PK "no foreign key"
  }
  groups {
    TEXT id PK
    TEXT name
  }
  group_paths {
    TEXT path PK "a folder key, matches sessions.folder"
    TEXT group_id FK
    TEXT spelling "the path the group took the folder with"
  }
```

## Tables

Types, constraints, and defaults below are exactly those in the `CREATE TABLE` statements and the `ALTER TABLE` migrations. A `Since` note marks a column that a later version added through `ALTER TABLE`; the current `CREATE TABLE` statements already include it for new indexes.

### sessions

One row per recording file. `reconcile()` inserts the row with `id`, `session_id`, `source`, and `agent` as soon as it sees a new file, then overwrites the remaining columns after reading the file to its end. The counters are accumulated while reading, so a row whose `events` differs from the number of its `events` rows marks an interrupted import.

| Column | Type and constraints | Meaning and source |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | First 24 hexadecimal characters of the SHA-256 of the path relative to the data directory at insert time. A recording that Claude Code moved to another project folder keeps the id of its first path. The `/api/sessions/:id` routes accept exactly `[a-f0-9]{24}`. |
| `session_id` | `TEXT NOT NULL` | The file name without `.jsonl` at insert time, then replaced by each record's `sessionId` or `session_id` field, so the last record that names one wins. |
| `source` | `TEXT NOT NULL UNIQUE` | Absolute path of the recording, rewritten when the scan finds the recording moved to another project folder. The scan keys its known recordings by this column, and the family queries match subagent recordings by prefixes of it. |
| `cwd` | `TEXT NOT NULL DEFAULT ''` | The first non-empty `cwd` field of any record, as Claude Code wrote it. The recording's row, its replay, and its resume command show it, and the library search matches it as text; folders are grouped, joined, and filtered by `folder` instead. |
| `title` | `TEXT NOT NULL DEFAULT ''` | The explicit title of the highest rank a record gives, the latest of that rank, as `explicitTitle()` in `src/server/normalize.ts` reads it in the order of Claude Code's `--resume` picker: a record's `agentName` (rank 4); else its `customTitle`, or the `title` of a `custom-title` record (3); else its `aiTitle`, or the `title` of an `ai-title` record (2); else the `summary` of a `summary` record (1), which Claude Code 2.1.302 no longer writes. The latest summary wins without a `leafUuid` check: the listing `claude --resume` shows takes its title from Claude Code's lite reader, which reads the last line of the file's tail that holds `"type":"summary"`, and only its full conversation loader keys summaries by `leafUuid`, so a summary whose `leafUuid` names no record in the recording still titles it; the index reads the whole file, so it also takes a summary written before that tail. Each has terminal escape sequences stripped, whitespace collapsed to single spaces, and the ends trimmed, and is cut to 240 characters, and a record's explicit title replaces the stored one when its rank is at least `named`. Otherwise `promptTitle()` of the first user record (role `user`) it titles, cut to 180 characters; otherwise `Session ` plus the first eight characters of `session_id`. `promptTitle()` follows Claude Code's own first-prompt rules on the record's text blocks, with terminal escape sequences stripped and trimmed: a record that starts with `<local-command-stdout>`, `<local-command-caveat>`, `<session-start-hook>`, or `[Request interrupted by user` gives no title; a record that starts with `<command-name>` titles as the command name, a space, and the `<command-args>` text, collapsed to single spaces, or gives no title when that text is missing or blank; a record that starts with `<bash-input>` titles as `! ` and the command, or gives no title when the command is blank; any other record titles as its text with `<system-reminder>`, `<ide_opened_file>`, and `<ide_selection>` blocks removed and then every remaining tag removed, so a record that holds only IDE context gives no title. An explicit title always wins. A prompt sets the title only while it is empty or, with no explicit title recorded, still starts with `Session `, which is how a fallback left by an earlier read, or by records the rules skip, gets replaced. |
| `branch` | `TEXT NOT NULL DEFAULT ''` | The last non-empty `gitBranch` field. |
| `model` | `TEXT NOT NULL DEFAULT ''` | The last `message.model` that is not `<synthetic>`, stored as recorded, not normalized. |
| `started` | `TEXT NOT NULL DEFAULT ''` | Smallest record timestamp as an ISO string; the file's modification time when no record has one. |
| `updated` | `TEXT NOT NULL DEFAULT ''` | Largest record timestamp as an ISO string; the file's modification time when no record has one. |
| `events` | `INTEGER NOT NULL DEFAULT 0` | Number of complete, parseable records read. |
| `messages` | `INTEGER NOT NULL DEFAULT 0` | Records whose category is `message`. |
| `tools` | `INTEGER NOT NULL DEFAULT 0` | Total `tool_use` blocks across all records. |
| `errors` | `INTEGER NOT NULL DEFAULT 0` | Records whose `error` flag is set: failures, not the decisions `events.decision` marks. `api_errors` counts the API error turns among them. |
| `edits` | `INTEGER NOT NULL DEFAULT 0` | 1 when any tool name matches `edit`, `write`, `multiedit`, or `notebookedit` case-insensitively. |
| `agent` | `INTEGER NOT NULL DEFAULT 0` | 1 when the path contains a `subagents` directory segment or the file name starts with `agent-`. |
| `size` | `INTEGER NOT NULL DEFAULT 0` | File size in bytes at the last read. |
| `mtime` | `REAL NOT NULL DEFAULT 0` | File modification time in milliseconds at the last read. 0 marks the recording for re-reading. |
| `cursor` | `INTEGER NOT NULL DEFAULT 0` | Byte offset at which the next read starts: the end of the last complete record. |
| `fingerprint` | `TEXT NOT NULL DEFAULT ''` | SHA-256 of the first `min(size, 256)` bytes, the prefix checkpoint. |
| `warnings` | `INTEGER NOT NULL DEFAULT 0` | Complete lines that did not parse as a JSON object. |
| `named` | `INTEGER NOT NULL DEFAULT 0` | The rank of the explicit title `title` holds (see `title`): 4 for an agent name, 3 for a custom title, 2 for an AI title, 1 for a summary; 0 when `title` came from a prompt or is the fallback. Since version 17 a rank; earlier builds stored 1 for any explicit title, and the version 17 step rewrites the rank of each recording it retitles. |
| `identity` | `TEXT NOT NULL DEFAULT ''` | `<device>:<inode>` from `stat()`, rewritten with `source` when the recording is found moved, unless it is empty. An empty string marks the recording for re-reading. Since version 2. |
| `tailprint` | `TEXT NOT NULL DEFAULT ''` | SHA-256 of the last `min(size, 256)` bytes, the tail checkpoint. Since version 2. |
| `turns` | `INTEGER NOT NULL DEFAULT 0` | Records of type `system` and subtype `turn_duration`, which Claude Code 2.1.27x and later write at the end of each turn. 0 means the recording holds none, and the session's `activeTime` is then null rather than 0. Since version 14. |
| `active_ms` | `INTEGER NOT NULL DEFAULT 0` | Sum of those records' `durationMs`, the recording's active time, from `turnDuration()` in `src/shared/records.ts`: a `durationMs` that is not a safe integer from 0 to 10^15 adds 0, as Claude Code's own loader rewrites it. Accumulated like the counters above. Since version 14. |
| `version` | `TEXT NOT NULL DEFAULT ''` | The last record `version` that `recordedVersion()` in `src/shared/records.ts` accepts: a string in the shape of a semantic version, with major, minor, and patch numbers of at most 4, 5, and 6 digits and an optional prerelease and build of at most 32 letters, digits, `.`, or `-` each. Claude Code's transcript writer stamps the version that wrote a record on every record it appends (`user`, `assistant`, `system`, `attachment`, and the `progress` records older versions persisted), its `api-request` and `api-request-shape` records carry one too, and a resumed or forked copy keeps its original's version. The index reads the field from a record of any type, so this is the version behind the latest record that names one. Empty when no record names one. Since version 16. |
| `unrecognized` | `INTEGER NOT NULL DEFAULT 0` | Records this build does not recognize, as `unrecognizedKind()` in `src/shared/records.ts` decides: a record whose type (as stored in `events.type`) is not in `recordPolicy`, or a `system` record whose `subtype`, or an `attachment` record whose `attachment.type`, is present, not null, and not a string in `systemSubtypes` or `attachmentTypes`. Accumulated like the counters above. Since version 16. |
| `api_errors` | `INTEGER NOT NULL DEFAULT 0` | Records with `isApiErrorMessage: true`, the API error turns Claude Code writes when a request fails for good, every one of which `errors` also counts. Accumulated like the counters above. Since version 17. |
| `missing_since` | `TEXT NOT NULL DEFAULT ''` | Empty while the recording's file is on disk. Otherwise the ISO time of the scan that first found the file gone (`keepMissing()`), which makes the row a kept recording: the only copy of its records. Cleared when a file that still holds everything the row was read from is found again, at the stored path or after a move. Since version 20. |
| `degraded` | `INTEGER NOT NULL DEFAULT 0` | Records stored plainly because their shape could not be followed, each counted once: a record `normalize()` returned through its fallback (`ReplayEvent.degraded`), a record whose additions to this row threw, and a record written bare after the index refused its full write (see [Incremental indexing](#incremental-indexing)). Zeroed by a re-index. Since version 20. |
| `decisions` | `INTEGER NOT NULL DEFAULT 0` | Tool results that record a decision, as `resultDecision()` reads each `tool_result` block of a record, so a record holding two counts two. `errors` never counts them; a record that also holds a failure counts in `errors` for the failure. Accumulated like the counters above. Since version 17. |
| `folder` | `TEXT NOT NULL DEFAULT ''` | `folderKey()` of `cwd`, from `src/shared/folders.ts`: the key that identifies the recording's folder whichever way a client spelled it (see [Folder keys](#folder-keys)). Written with `cwd` whenever the scan writes the row, emptied with it by a re-index, and empty when no record names a working directory. Since version 21. |
| `root` | `TEXT NOT NULL DEFAULT ''` | `rootKey()` of `cwd`, from `src/shared/folders.ts`: the key of the folder the recording is filed under, which is its repository when `cwd` is inside one of the repository's worktrees and `folder` otherwise (see [Worktrees](#worktrees)). Written and emptied with `folder`. Since version 22. |

Indexes: `sessions_folder` on `(folder, updated DESC, id)` serves the `group_paths` join, the workspace and `cwd` filters, the catalog's and the listing's grouping by folder, `saveGroup()`'s check that each path is a known folder, and, through its order, the lookup of the spelling a folder is shown with. It is created in the constructor rather than in the `schema` script because `folder` can arrive through `ALTER TABLE`, and the constructor drops `sessions_cwd`, the index on `(cwd)` that earlier versions created for the same queries. `sessions_root` on `(root, updated DESC, id)`, created beside it, serves the second `group_paths` join, the workspace filter, the grouping of a repository's worktree recordings, and the lookup of the spelling a repository recorded only in its worktrees is shown with. `sessions_updated` on `(updated DESC)` serves the default `recent` ordering and the `days`, `after`, `before`, and `active` filters. The `UNIQUE` constraint on `source` keeps one row per recording file; the scan itself loads every row and matches files by `source` in memory.

### events

One row per complete JSONL record, in file order. `reconcile()` calls `normalize()` in `src/server/normalize.ts` on each record and inserts the result with `INSERT OR IGNORE`, so a record that is already present under its `event_id` is skipped.

| Column | Type and constraints | Meaning and source |
| --- | --- | --- |
| `rowid` | `INTEGER PRIMARY KEY` | SQLite's row number, without `AUTOINCREMENT`. Referenced by `tool_results.event_row`, `tool_calls.event_row`, and `event_fts`. See [Row identity](#row-identity). |
| `event_id` | `TEXT NOT NULL UNIQUE` | `<sessions.id>-<offset>`, built in `normalize()`. The stable identifier the client and the `anchor` parameter use. |
| `session_id` | `TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE` | The recording's `sessions.id`. |
| `sequence` | `INTEGER NOT NULL` | Zero-based position of the record in its recording. Every page, position, and timeline query orders by it. |
| `offset` | `INTEGER NOT NULL` | Byte offset of the record's line in the file. |
| `category` | `TEXT NOT NULL` | `system` when the role is system; `synthetic` when an `assistant` record is Claude Code's own stand-in for a model turn, that is, its `message.model` is `<synthetic>` or it has `isApiErrorMessage: true`, or when a `user` record is Claude Code's own interruption marker, that is, its only content block is a text block whose trimmed text is exactly `[Request interrupted by user]` or `[Request interrupted by user for tool use]` (`isInterruptionMarker()` in `src/server/normalize.ts`; a prompt that quotes the marker is a message); `hidden` when every block is reasoning the API did not return; `message` when a text block has content; `tool` when a `tool_use` or `tool_result` block is present; otherwise `thinking`. |
| `type` | `TEXT NOT NULL` | The record's `type` field, or `unknown`. |
| `error` | `INTEGER NOT NULL` | 1 when a block has `is_error: true` without recording a decision (see `decision`), the record has `is_error: true` or `isApiErrorMessage: true`, or its `level` is `error` and it is not a `system` record of subtype `api_error`, the banner Claude Code shows while it waits to retry a request (`apiRetry()` in `src/shared/records.ts`), which 2.1.302 never writes. Since version 12 for the decision rule and version 17 for the retry banner. |
| `tools` | `TEXT NOT NULL` | Names of the record's `tool_use` blocks (`Unknown tool` for a missing name) that pass `isFacetValue()`, joined by newlines. The tool filters test this column with `instr()`. |
| `raw` | `TEXT NOT NULL` | `JSON.stringify` of the whole record. Replay, export, and the summary parse it back. |
| `text` | `TEXT NOT NULL` | The searchable text (see [Full-text search](#full-text-search)). |
| `role` | `TEXT NOT NULL DEFAULT ''` | `user` or `assistant` when the type is one of those and the record is neither `isMeta` nor `isCompactSummary`; otherwise `system`. Since version 5. |
| `timestamp` | `TEXT NOT NULL DEFAULT ''` | The record's `timestamp` as an ISO string, or empty when missing or unparseable. Since version 5. |
| `model` | `TEXT NOT NULL DEFAULT ''` | `message.model` as recorded, including `<synthetic>`, not normalized. Since version 5. |
| `cwd` | `TEXT NOT NULL DEFAULT ''` | The record's `cwd` field, or for a `relocated` record, which has none, its `relocatedCwd`: the working directory Claude Code moved the session to (version 15). Since version 5. |
| `has_thinking` | `INTEGER NOT NULL DEFAULT 0` | 1 when a `thinking` block has non-empty `thinking` or `text`. Since version 5. |
| `has_tools` | `INTEGER NOT NULL DEFAULT 0` | 1 when a `tool_use` or `tool_result` block is present. Since version 5. |
| `decision` | `INTEGER NOT NULL DEFAULT 0` | 1 when a `tool_result` block with `is_error: true` records a decision rather than a failure, as `resultDecision()` in `src/shared/decisions.ts` reads it. The block's `toolDenialKind`, which `normalize()` copies from the record that holds the block (as `interrupted` when the record's kind is `user-rejected` and it is marked `interruptedByShutdown: true`, which Claude Code itself files as an interruption when it loads the record), decides when it is one of the seven kinds Claude Code 2.1.30x writes (`user-rejected`, `permission-rule`, `automode-blocked`, `automode-unavailable`, `automode-parsing-error`, `interrupted`, or `cancelled`); otherwise Claude Code's own message at the start of the result does: one for a permission that the user, a permission rule, a non-interactive mode, or a safety check refused, for a PreToolUse hook that stopped the call, for a call the auto mode classifier refused or could not review, for an interruption, or for a cancellation. The column keeps no kind: the replay reads the decision, and its label, from the stored record whenever it shows it. The `errors=1` replay filter selects these records with the errors; nothing counts them as errors. Since version 12. Since version 17 the kind is read first, the message that the user "doesn't want to take this action right now" reads as a cancellation rather than a denial, and the messages for a safety check's denial, a hook's denial, the auto mode classifier, and a call Claude Code interrupted, skipped, or left uncompleted are recognized. |

Indexes: `events_session` on `(session_id, sequence)` serves every per-recording query: paging and anchors in `events()`, `matches()`, `timeline()`, `summary()`, the export route, and the interrupted-import check. `events_model`, `events_timestamp`, `events_cwd`, and `events_tools`, each on `(session_id, <column>)`, serve the replay filters of the same name and the model and tool filters of the library listing, which test a session's events with `EXISTS`; `events_cwd` also serves the summary's first record per working directory. These four are created in the constructor rather than in the `schema` script because their columns were added by `ALTER TABLE` in version 5. `decision` has no index: the filter that reads it always runs within one recording through `events_session`. The `UNIQUE` constraint on `event_id` serves the `anchor` lookup and makes `INSERT OR IGNORE` idempotent.

### usage_records

One row per API request. `readUsage()` in `src/server/usage.ts` returns a record for an `assistant` record whose `message.model` is not `<synthetic>` and that carries at least one non-negative token count or a `costUSD`.

| Column | Type and constraints | Meaning and source |
| --- | --- | --- |
| `session_id` | `TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE` | The recording's `sessions.id`. |
| `request_key` | `TEXT NOT NULL` | A JSON array string: `["message", <message.id>, <requestId or request_id, else sessionId, else the session id>]` when the message has an id, otherwise `["event", <sessionId or session id>, <uuid or event_id>]`. The same key can appear in several recordings, and the library totals count each key once. |
| `input` | `INTEGER NOT NULL` | `usage.input_tokens`, or as [Iterations](#iterations) describes when `usage.iterations` is an array. |
| `output` | `INTEGER NOT NULL` | `usage.output_tokens`, or as [Iterations](#iterations) describes. |
| `cache_creation` | `INTEGER NOT NULL` | The larger of `usage.cache_creation_input_tokens` and `cache_creation.ephemeral_5m_input_tokens + cache_creation.ephemeral_1h_input_tokens`, or as [Iterations](#iterations) describes. |
| `cache_read` | `INTEGER NOT NULL` | `usage.cache_read_input_tokens`, or as [Iterations](#iterations) describes. |
| `cost` | `REAL` | The record's `costUSD` when present; otherwise the sum of the request's shares, each computed from the bundled rates of its model; `NULL` when `reason` is set. |
| `recorded` | `INTEGER NOT NULL` | 1 when `cost` came from `costUSD`. |
| `sidechain` | `INTEGER NOT NULL` | 1 when the record has `isSidechain: true`. |
| `model` | `TEXT NOT NULL DEFAULT ''` | `normalizeModel(message.model)`, the bundled rate table's key. Since version 4. |
| `effort` | `TEXT` | The first value among `message.effort`, `effort`, `message.output_config.effort`, and `output_config.effort` that, trimmed and lowercased, passes `isFacetValue()` with an 80-character limit; `NULL` when none. Since version 4. |
| `rates` | `TEXT NOT NULL DEFAULT ''` | `rateStamp(model)`: 16 hexadecimal characters identifying the rate entry and formula revision the row was priced with. When a share of the request is at another model, priced or not, the stamp is instead the same length of hash over the formula revision and the whole rate table, so any rate edit changes it. Added without a version bump, see [Schema versions](#schema-versions). |
| `unrated` | `INTEGER NOT NULL DEFAULT 0` | 1 when `reason` is `model`. Added with `rates`. |
| `reason` | `TEXT` | Why `cost` is `NULL`, and `NULL` when it is not. A request without a `costUSD` takes the first of these that applies: `unnamed` when a charged share is at `model` and `model` is empty; `model` when a charged share is at `model` and the rate table has no entry for it; `credit` when `usage.fallback_credit` is neither `null` nor absent; `tier` when `usage.service_tier` is a string other than `standard`; `iteration` when a charged share is at another model with no entry, or at an empty one, which only an advisor's can be; `fast` when `usage.speed` or the record's `speed` is `fast` and the model of a charged share other than an advisor's has no fast rate. A request without iterations is one charged share at `model`. Added without a version bump, see [Schema versions](#schema-versions). |

The primary key is `(session_id, request_key)`. Before the insert, a record that names no model is read again with the `model` already stored for its key in the same recording, so a later copy without a model is priced and explained as the copy that named it. The insert is an upsert: a conflicting row is replaced only when the new row has a lower `sidechain`, or the same `sidechain` and more total tokens, or the same tokens and a recorded cost over a computed one, or the same again and a higher cost. `model` and `rates` keep their stored values when the new row still has an empty model, `reason` and `unrated` follow the new row, and `effort` is taken from whichever row has one. A copy without a model that is read before any copy naming the model is stored with an empty model, and stays so unless a later copy that names it replaces the row by those rules. A second statement fills `effort` on an existing row that lacked it.

Indexes: `usage_efforts` on `(effort)` serves the catalog's distinct effort list and the `effort` and `effortMissing` filters.

#### Iterations

When `usage.iterations` is an array, `readUsage()` splits the request into the shares that Claude Code 2.1.302's cost tracker charges; an entry that is not an object counts nothing. The token columns are the top-level counts plus the counts of every entry whose `type` is `advisor_message`. When no entry has `type` `fallback_message`, each top-level count is first raised to its sum over the entries whose `type` is not `advisor_message`, if that is larger, which Claude Code's tracker does not do. The request's own share is at `model` with those top-level counts, unless an entry has `type` `fallback_message` and a non-empty `model`: then the request is a server-side fallback, and each such entry is a share at `normalizeModel()` of its own `model` instead, counted from its `input_tokens`, `output_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens` alone, so all its cache writes are priced at the 5-minute rate. When `message.stop_reason` is `refusal`, the entry with the highest index whose `type` is `fallback_message` is left out. An entry whose `type` is `fallback_message` and that has no `model` is never a share, wherever it falls, because the tracker's reducer charges only hops with a model. Each `advisor_message` entry is a further share at `normalizeModel()` of its `model`, counted by the rules of the top-level usage, its own `cache_creation` split included. A share's cost uses the formula of a request without iterations, with its long-context tier judged on the share's own prompt and the request's `inference_geo` applied. The request's fast mode applies to its own share and to fallback hops, never to an advisor's.

### session_costs

At most one row per recording: Claude Code's own running total for the session, from the last `cost-state` record in the file. `readCostState()` in `src/server/usage.ts` returns a total for a record whose `type` is `cost-state` and whose `totalCostUSD` is a finite non-negative number; `reconcile()` keeps the last one it reads and writes it with `INSERT OR REPLACE` after the recording's events, so an incremental read that appends a newer record replaces the row and one that appends none keeps it. Claude Code writes the record at the end of each turn and on resume, files the type as last-wins, and restores its tracker from it, so the total spans the whole session, including its subagents and the requests Claude Code bills but never writes to a recording (prompt suggestions, compaction, summaries, memory extraction, hook evaluations). The listing sums `cost` over the recordings in a selection and counts the rows, and each session carries its row as `recordedCost`.

| Column | Type and constraints | Meaning and source |
| --- | --- | --- |
| `session_id` | `TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE` | The recording's `sessions.id`. |
| `cost` | `REAL NOT NULL` | The record's `totalCostUSD`. |
| `started` | `TEXT NOT NULL DEFAULT ''` | The record's `startTime`, a millisecond epoch number or a date string, as an ISO string; empty when missing or unparseable. |
| `unknown_models` | `INTEGER NOT NULL DEFAULT 0` | 1 when the record has `hasUnknownModelCost: true`. |
| `model_usage` | `TEXT NOT NULL DEFAULT '{}'` | `JSON.stringify` of an object keyed by `normalizeModel()` of each `modelUsage` key (Claude Code records the requested model string, such as `claude-opus-5[1m]` or `claude-haiku-4-5-20251001`; a key that does not pass `isFacetValue()` is dropped). Each value holds `inputTokens`, `outputTokens`, `thinkingTokens`, `cacheCreationTokens` (from `cacheCreationInputTokens`), `cacheReadTokens` (from `cacheReadInputTokens`), `webSearchRequests`, and `costUSD`, summed over the keys that normalize to the same model; a missing or malformed count is 0. |
| `api_ms` | `REAL` | The record's `totalAPIDuration`, milliseconds spent in API requests including retries, when it is a finite number from 0 to 10^15 (`recordedDuration()` in `src/shared/records.ts`, Claude Code's own bound); otherwise NULL. Since version 14. |
| `tool_ms` | `REAL` | The record's `totalToolDuration`, milliseconds spent running tools, under the same rule; otherwise NULL. The record's `totalDuration` is not stored: the clock behind it is restored across resumes, so it measures process time rather than the recording. Since version 14. |

Indexes: none beyond the primary key, which also serves the cascade from `sessions` and the join in `columns`.

### tool_results

One row per `tool_result` block, so a recorded result can be fetched by the id of the call it answers.

| Column | Type and constraints | Meaning and source |
| --- | --- | --- |
| `session_id` | `TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE` | The recording's `sessions.id`. |
| `tool_id` | `TEXT NOT NULL` | The block's `tool_use_id`. Only blocks with a string `tool_use_id` are stored. |
| `raw` | `TEXT NOT NULL` | `JSON.stringify` of the `tool_result` block alone, not of the record that holds it, except that a block with `is_error: true` also carries the record's `toolDenialKind` when the record has a string one, `interrupted` in place of a `user-rejected` kind on a record marked `interruptedByShutdown: true`, so a result shown inside its call's card keeps the kind its record filed (version 17). |
| `event_row` | `INTEGER NOT NULL REFERENCES events(rowid) ON DELETE CASCADE` | The `rowid` of the event the block came from. |

The primary key is `(session_id, tool_id)` and the insert is `INSERT OR REPLACE`, so the last indexed block for a tool id wins. Indexes: `tool_results_event` on `(event_row)` lets the cascade from `events` find the dependent rows and serves the `EXISTS` subqueries on `result.event_row=e.rowid` in the edits and tool filters. Lookups by call, such as the summary's and the family's launch evidence, use the primary key and join `events` by its `rowid`. Since version 2.

### tool_calls

One row per `tool_use` block, so a result shown on its own can name the tool and the call that produced it.

| Column | Type and constraints | Meaning and source |
| --- | --- | --- |
| `session_id` | `TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE` | The recording's `sessions.id`. |
| `tool_id` | `TEXT NOT NULL` | The block's `id`. Only blocks with a string `id` and a name that passes `isFacetValue()` are stored. |
| `name` | `TEXT NOT NULL` | The block's `name`, or `Unknown tool`. |
| `event_row` | `INTEGER NOT NULL REFERENCES events(rowid) ON DELETE CASCADE` | The `rowid` of the event the block came from. |

The primary key is `(session_id, tool_id)` with `INSERT OR REPLACE`. Indexes: `tool_calls_event` on `(event_row)` serves the cascade from `events` and the edits filter's `EXISTS` subquery on `call.event_row=e.rowid`. The summary, `calls()`, and `launchRows()` find calls through the primary key (by session, or by session and tool id) and join `events` by its `rowid`. Since version 5.

### session_facets

The distinct filter values of each recording, and the kinds of its unrecognized records, written only when an event insert actually added a row or by the version 16 step. The version 20 step deletes the `unrecognized` rows of the record types it lists.

| Column | Type and constraints | Meaning and source |
| --- | --- | --- |
| `session_id` | `TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE` | The recording's `sessions.id`. |
| `kind` | `TEXT NOT NULL` | `model` (the event's `message.model`, excluding `<synthetic>`, at most 256 characters), `cwd` (the event's `cwd` as stored in `events.cwd`, so a `relocated` record's `relocatedCwd` counts, at most 2048 characters), `tool` (each name in `events.tools`), `version` (the record's `version` when `recordedVersion()` accepts it; since version 16), or `unrecognized` (the kind `unrecognizedKind()` names for a record this build does not recognize: `type:<type>`, `system:<subtype>`, or `attachment:<type>`, written only when the name is 1 to 40 lowercase letters, digits, `_`, `.`, or `-`, so recorded content never becomes a value; since version 16). |
| `value` | `TEXT NOT NULL` | The facet value. |

The primary key is `(session_id, kind, value)` with `INSERT OR IGNORE`. Indexes: `facet_values` on `(kind, value)` serves `facetValues()`, which lists distinct values of one kind in order for the catalog; the primary key serves the same query scoped to one recording, and the library's `version` filter, which tests each session for its `version` value with `EXISTS`. Since version 5.

### event_fts

An FTS5 virtual table over `events.text`; see [Full-text search](#full-text-search). SQLite stores it as the shadow tables `event_fts_config`, `event_fts_data`, `event_fts_docsize`, and `event_fts_idx`. There is no `event_fts_content` table because the content lives in `events`.

### bookmarks

| Column | Type and constraints | Meaning and source |
| --- | --- | --- |
| `session_id` | `TEXT PRIMARY KEY` | The `sessions.id` of a bookmarked recording. `bookmark()` checks that the recording exists before inserting. No foreign key. |

### groups

| Column | Type and constraints | Meaning and source |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | The id the request supplies, which updates that group's name and paths, or else a random UUID from `saveGroup()`. |
| `name` | `TEXT NOT NULL` | The trimmed group name, 1 to 80 characters. |

### group_paths

| Column | Type and constraints | Meaning and source |
| --- | --- | --- |
| `path` | `TEXT PRIMARY KEY` | The key of a folder (`folderKey()`), matched against `sessions.folder` and then against `sessions.root` (see [Worktrees](#worktrees)). Before version 21 it held a working directory as recorded, matched against `sessions.cwd`. A folder belongs to at most one group, whichever way it is spelled. |
| `group_id` | `TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE` | The owning group. Deleting a group removes its paths. |
| `spelling` | `TEXT NOT NULL DEFAULT ''` | A path that spells the folder: the spelling the folder was shown with when the group was saved, or for a row the version 21 step rewrote, the path the row held. The group lists the folder by it only once no recording names the folder. Since version 21. |

`saveGroup()` takes paths in any spelling and tells them apart by key. It requires 2 to 100 distinct folders, each either the `folder` or the `root` of at least one indexed recording or a folder the group already holds, and none in another group, and rewrites the group's rows in one transaction. `groups()` lists each folder by the spelling it is shown with (see [Folder keys](#folder-keys)), in order of that spelling.

## Folder keys

Claude Code's clients spell one Windows folder differently: the CLI records `C:\work\orbit` where some editors and SDK hosts record `c:\work\orbit`. A folder is therefore identified by a key and never by a recorded spelling. `folderKey()` in `src/shared/folders.ts` is the one definition, shared by the server and the client:

- A Windows-shaped path, one that starts with a drive letter and a colon or with the `\\` of a UNC path, is lower-cased with JavaScript's `toLowerCase()`, takes `\` for every separator, and loses its trailing separators.
- Any other path loses only its trailing `/`. Its case stays significant, because the path alone cannot say whether its filesystem folds case.
- A path made of separators alone keeps one, so a root never becomes the empty key. The empty key stands for a recording that names no working directory.

The key is always computed in JavaScript. SQLite's `lower()` folds only ASCII letters, so an SQL expression would disagree with the client about any other letter.

`sessions.folder`, `sessions.root`, and `group_paths.path` store keys, and every grouping, join, and filter of folders compares those columns: the `group_paths` join (`groupJoin` in `src/server/queries.ts`), the workspace a recording belongs to (`workspaceId`, see [Worktrees](#worktrees)), the catalog's workspaces and per-folder counts, the listing's per-folder usage, and the `workspace` and `cwd` parameters of `list()`, which pass through `folderKey()` first, so a URL written with any spelling of a folder selects the same recordings. A workspace that is a folder outside every group has the key as its id (`unknown` for the empty key).

What Claude Code recorded is untouched: `sessions.cwd`, `events.cwd`, the `cwd` rows of `session_facets`, and `events.raw` keep each spelling. A folder is shown with one of them, chosen the same way everywhere (`shownPath` in `src/server/queries.ts`): the `cwd` of the folder's most recently updated recording, and among recordings with the same `updated` the one with the lowest `id`. `Catalog.workspaces[].paths`, `Catalog.folders[].path`, `Catalog.groups[].paths`, and the listing's `directories[].cwd` all carry that spelling. A group's folder that no recording names any more is shown with `group_paths.spelling`.

Inside one recording the records keep their own working directories, and `events.cwd` has no key column. A recording that two clients appended to can so hold two spellings of one folder. The replay's working directory filter offers the folder once, by the first spelling in the order of the `cwd` facet, and the `cwd` parameter of `events()` selects the records of every spelling among the recording's `cwd` facet values whose key equals the parameter's.

### Worktrees

Claude Code keeps the worktrees it creates inside the repository, at `<repository>/.claude/worktrees/<name>`, and a recording made there carries the worktree's folder as its `cwd`. Such a recording is filed under its repository, so one repository is one workspace however many worktrees its subagents and sessions ran in. `worktree()` in `src/shared/folders.ts` is the one definition of the rule, and `rootKey()` the key it gives:

- A path holds a worktree when the segments `.claude`, `worktrees`, and a non-empty name follow one another in it. Everything before `.claude` is the repository, and a path deeper inside the worktree belongs to the same one.
- The first match counts, so a worktree nested in another belongs to the outermost repository.
- Separators and case follow the folder key: either separator and any case of the two segment names in a Windows-shaped path, `/` and exact case in any other.
- A worktree kept anywhere else, such as one `git worktree add` put beside the repository, is not recognized. An ordinary record carries only its `cwd` and branch, which cannot tell such a folder from an unrelated one.

`sessions.root` stores `rootKey(cwd)`: the repository's key for a recording inside a worktree, and the recording's own folder key for any other. Where a recording is filed is said once, in the fragments at the top of `src/server/queries.ts`, and it is the first of these that applies:

1. The group that names the recording's own folder (`gp`, joined on `sessions.folder`). A worktree someone grouped on purpose stays where they put it, and is then a source folder of its own.
2. The group that names its root (`gr`, joined on `sessions.root`), so a worktree follows its repository into a group.
3. Its root, as a workspace of its own.

`groupId` is the group of the first two, `workspaceId` adds the third, and `sourceFolder` (`coalesce(gp.path, s.root)`) is the folder the recording is listed under: the catalog's per-folder counts, the listing's per-folder usage, and the `cwd` filter all group by it. The catalog counts, for each source folder, the distinct folders inside worktrees that are filed under it (`Catalog.folders[].worktrees`), which is how the sidebar and the grouping dialog say what a repository stands for. Nothing is written to `group_paths` for any of this: a group's rows are the folders someone chose.

The `workspace` parameter of `list()` selects a group by id, or the recordings outside every group whose root is `rootKey()` of the value, so a URL that names a worktree opens its repository and a workspace's list holds exactly what its count says. The `cwd` parameter selects the recordings listed under the source folder it names, a repository's worktrees included, and also the recordings made in exactly that folder, so a worktree named outright selects its own.

A repository recorded only in its worktrees has no recording to take its spelling from. It is shown with the repository part of the `cwd` of the latest recording filed under it (`rootedPath` and `folderPath` in `src/server/queries.ts`), and its name is that path's last segment.

## Full-text search

`event_fts` is declared as `fts5(text, content='events', content_rowid='rowid', tokenize='unicode61')`. It is an external-content table: it indexes `events.text` by `events.rowid` and stores no copy of the text, so `snippet()` and `highlight()` read the text back from `events`. Two triggers keep it in step with `events`: `event_insert` runs after each insert and adds `(new.rowid, new.text)`; `event_delete` runs after each delete and issues the FTS5 `'delete'` command with `old.rowid` and `old.text`. There is no update trigger. A re-index deletes and re-inserts rows, and the one update the scan makes, rewriting the `text` of an `api-request-blob` record (see below), issues the `'delete'` command with the old text and inserts the new text itself, in the same transaction. An `INSERT OR IGNORE` that is ignored fires no trigger.

`normalize()` builds `events.text`. For an ordinary record it is `searchable(blocks)` when the record has content blocks (from `message.content`, `content`, or as a fallback a string `summary`), otherwise `searchable(raw)`, the flattening of the whole record. `searchable()` returns a string as is, joins an array with newlines, and renders an object as `key: value` lines, skipping the keys `signature` and `encrypted_content` and the `data` key of a `type: "base64"` object, so signatures and image bytes are never indexed.

An `api-request-blob` record is Claude Code's stored copy of one message of an API request body. Its assistant turns, tool calls and results, and reasoning repeat other records, so `normalize()` gives it no blocks and `requestMessageText()` decides its text: an assistant message contributes nothing; a user or system message with string content contributes that string; one with block content contributes `searchable()` of the blocks that are not `tool_use`, `tool_result`, `thinking`, or `redacted_thinking`. Either way, text that a transcript record of the same recording holds is left out: the scan passes `normalize()` a `TranscriptTexts` that collects the trimmed text of each `user` record without `tool_use` or `tool_result` blocks (its string content, or the strings and `text` blocks of its content) and of the messages in each `attachment` record's `rendered` and `renderedInHumanTurn`, and a string content, string entry, or `text` block whose trimmed text it holds contributes nothing. Claude Code writes a copy only for a message that no run of transcript records holds whole, but the message it sends for a prompt merges the prompt with the context composed for it, so the prompt stays searchable on its user record alone. Claude Code writes some of those records after the request, such as an `instructions` or `session_context` attachment, so `TranscriptTexts` lists each copy under the texts it keeps, and a record that holds one of them later rewrites that copy's `text`: in the batch not yet written, or in `events` and `event_fts` when the copy is already stored. A read that resumes at the cursor where the previous read of the same recording by this process ended continues that read's collection, which the recorder keeps in memory for the 32 recordings read most recently. Any other read that resumes at a stored cursor first loads, once a record or copy asks, the records in `events` with a `type` of `user` and a `has_tools` of 0 or a `type` of `attachment`, and the copies whose `text` is not empty. Only the context Claude Code composed for the request that no other record holds, such as hook output and reminders, stays searchable, while `events.raw` keeps the whole message. Because that text depends on the other records, the events endpoint returns a copy's stored `text` instead of deriving it again.

`recordPolicy` in `src/shared/records.ts` files every record type Claude Code 2.1.302 writes the way Claude Code's own pruner files it, but one: `transcript` (`user`, `assistant`, `system`, `attachment`, and `progress`, which the pruner files as boundary-cleared and 2.1.302 never writes, but which older versions wrote beside the conversation, so the table deliberately reads it as transcript), `bookkeeping` (its boundary-cleared and accumulating types: `file-history-snapshot`, `file-history-delta`, `last-prompt`, `continued-in`, `api-request-shape`, `api-request-blob`, `api-request`, `content-replacement`, `fork-context-ref`, `frame-link`, `artifact-comment-monitor`, and `memory-mode`), or `state` (its last-wins types: `summary`, `custom-title`, `ended-by-model`, `ai-title`, `tag`, `relocated`, `agent-name`, `agent-color`, `agent-setting`, `pr-link`, `artifact-autoreact-ledger`, `bridge-session`, `history-suppression`, `attribution-snapshot`, `mode`, `permission-mode`, `isolation-latch`, `dev-mods`, `atis-latch`, `worktree-state`, `cost-state`, `queue-operation`, and `observer-ref`). Every bookkeeping and state record but `api-request` and `api-request-blob` is one Claude Code keeps for itself rather than a transcript record, as `noteFiling()` reports. `normalize()` gives it no blocks, not even from a string `summary`, and `noteText()` decides its text: `searchable()` of the whole record without the fields that copy a prompt a user record holds, `lastPrompt` of `last-prompt` and `content` of `queue-operation`. The rest of the record, such as a permission mode, a worktree path, or the text of a `summary`, stays searchable, and `events.raw` keeps the whole record. An `api-request` record, and a record of a type absent from the table, is read as an ordinary record.

Queries never splice user input into FTS syntax. The library search in `list()` passes each term as a bound parameter to `event_fts MATCH ?` after `ftsPhrase()` wraps it in double quotes (doubling any quotes inside), so every term is a phrase and FTS operators in the input are inert. A term with no letters or digits cannot be tokenized and is matched with `instr(lower(text), lower(?))` instead. `parseSearch()` keeps at most 12 terms from the first 1000 characters of the query, and a leading `-` excludes a term. The best snippet per recording comes from `snippet(event_fts, 0, '', '', ' … ', 28)` ordered by `rank`. Inside a recording, the `q` filter and the `find` stepping use the same `instr()` substring test on `events.text` rather than FTS.

## Row identity

`events.rowid` is `INTEGER PRIMARY KEY` without `AUTOINCREMENT`. SQLite assigns a new row the current maximum rowid plus one, so when a recording is deleted and re-indexed, its new rows reuse the highest rowids that were freed. Rowids therefore identify a row only within one indexed state, never across a re-index, and nothing outside the database should hold one. The stable identifier is `events.event_id`, `<sessions.id>-<offset>`, which depends only on the recording's relative path and the record's byte offset, so it survives a re-index and even a fresh state directory. Each `events()` page carries it as the item `id`, and the `anchor` parameter looks it up with `WHERE session_id=? AND event_id=?`.

`tool_calls.event_row` and `tool_results.event_row` hold the `rowid` of the event their block came from, taken from `lastInsertRowid` inside the same transaction, and `ON DELETE CASCADE` on both removes them when that event goes. Because a re-index rewrites the recording's events and dependent rows together, a reused rowid never leaves a stale link behind. Both tables use `INSERT OR REPLACE` on the primary key `(session_id, tool_id)`, so if a recording holds two blocks with the same tool id, the one indexed last wins. An `api-request-blob` record produces no blocks, so its copies of calls and results never replace the originals.

## Incremental indexing

A scan (`reconcile()`) walks `<data directory>/projects` up to six directories deep and collects every `.jsonl` file, then compares each file with its `sessions` row:

1. Unchanged: `size`, `mtime`, and `identity` all match the file's `stat()`. The recording is skipped without reading it.
2. Append: the file grew (`size` is larger), `identity` is unchanged, the SHA-256 of its first 256 bytes still equals `fingerprint`, and the SHA-256 of the 256 bytes ending at the old `size` still equals `tailprint`. Reading starts at `cursor` and runs to the new size, so only the new records are normalized and inserted.
3. Re-index: the file is the same size or smaller, has a different device and inode, or fails either checkpoint. The recording's `events`, `usage_records`, `session_costs`, and `session_facets` rows are deleted (`tool_results` and `tool_calls` cascade), the counters, `cursor`, and descriptive columns on the `sessions` row are zeroed, and the file is read from the beginning. A recording marked with `mtime=0, identity=''` takes this path because its identity no longer matches.
4. Move: a file with no `sessions` row is first matched against the rows whose files the walk did not find, kept recordings included, by its path inside its project folder (`<session id>.jsonl`, or `<session id>/subagents/agent-<id>.jsonl` for a subagent), the part a relocation keeps. Claude Code 2.1.30x moves a session's recording and its subagent directory to the project folder of a new working directory, as `EnterWorktree` and `ExitWorktree` do, and appends a `relocated` record. A candidate row counts only when `stat()` of its old path reports `ENOENT`, so a walk that could not read every directory still tells a move from a file it did not reach; with its file gone, a candidate's row is the only copy of its recording, whether or not an earlier scan already stamped it, so only a candidate the new file still holds in full is taken (`holds()`: the file is at least the row's `size` and passes both `fingerprint` and `tailprint`), and none otherwise. Two copies of one session id in cloned folders so cannot claim each other's row, an unrelated file at that path is indexed afresh, and a file moved and rewritten within one scan interval is indexed as a new recording beside the kept one instead of replacing it. The row's `source` is rewritten to the new path, with `identity` unless it is empty, and `missing_since` is cleared; when the row is a main recording, the stored paths of its kept subagent recordings, whose files cannot be found again, are rewritten to the new project folder in the same step (`UPDATE OR IGNORE`), which keeps them in its family. The row then goes through steps 1 to 3 as the file's own, keeping its `id`, its `cursor`, and so its bookmark and event ids; a moved file of the same size as its row is not a re-index, since a move keeps the bytes, but the checkpoints still decide.
5. Keep: a `sessions` row whose file the walk did not find is never deleted for that reason. Unless the scan was interrupted by `close()`, `keepMissing()` confirms each such row with `stat()` (`ENOENT`), and stamps `missing_since` with the scan's time; a row that holds no event is deleted instead, since there is nothing to keep. Nothing is stamped while `<data directory>/projects` is not a directory, so an unplugged drive or a renamed data directory marks nothing. See [Kept recordings](#kept-recordings).

A file found at a kept recording's own stored path is checked before anything else: unless it is at least the row's `size` and passes both checkpoints (`holds()`), it is a different file, so it is not read, the row is left as it is with its mark, and the row's id is reported in the catalog's `keptConflicts` until the user removes the kept recording, after which the file is indexed as a new recording. A file that does hold the kept records clears the mark: with unchanged `size`, `mtime`, and `identity` nothing is read, and otherwise reading resumes at `cursor` and never starts over, even when the row was marked for re-reading (see [Kept recordings](#kept-recordings)). A new recording's `id` is the first 24 hexadecimal characters of the SHA-256 of its path relative to the data directory; when a row that moved away still holds that id, `freshId()` hashes the path followed by a newline and an attempt number instead.

Reading uses `readJsonLines()` in `src/server/jsonl.ts`, which yields one entry per newline-terminated line with its byte offset and the offset after it. A line that is not a JSON object counts as a warning and is skipped. Every other line becomes an event, whatever its shape. `normalize()` cannot throw: when reading a record fails, it returns the record as a plain one (role `system`, category `system`, no blocks, the stored type, the searchable text when the record can be walked) with `degraded` set. What a record adds to its `sessions` row is computed under one guard, and a batch whose transaction fails is written again one record at a time; a record whose own write fails is stored bare, as an `events` row only, with no usage, tool, or facet rows of its own (a `cost-state` record's total is read under the guard before the write, so it still reaches `session_costs`). The bare write is not guarded: a record the index refuses even bare stops its file for that scan. `recordFault()` decides which failures are verdicts on a record: any error that is not a `SQLiteError`, and a `SQLiteError` whose code begins with `SQLITE_CONSTRAINT`, `SQLITE_MISMATCH`, `SQLITE_TOOBIG`, or `SQLITE_RANGE`. Any other database error (a busy or full database, an I/O failure) abandons the file for this scan with its stored `cursor` unchanged, so the next scan reads it again and nothing is stored plainly because the database was busy. An error that is not a `SQLiteError` is always read as a verdict on the record, including one that is not, such as memory running out while a large record is serialized, and that record stays plain until its recording is re-read. Each record stored plainly counts once in `sessions.degraded`, and every record takes its `sequence` number either way. Trailing bytes without a newline are yielded only when they already parse as a JSON object; otherwise `cursor` stays at the start of that partial line and the next scan picks it up once the writer finishes it. Events are inserted in transactions of 250 records, with a yield to the event loop between batches, and the `sessions` row is written once the whole file has been read, including the new `size`, `mtime`, `cursor`, `fingerprint`, `tailprint`, and `identity`. During a long first index, the changed ids are published to live clients about once a second.

Interrupted imports are repaired at the next open. The constructor selects every `sessions` row whose `events` counter differs from `count(*)` of its `events` rows (the counter is written last, so a process killed mid-file leaves them apart) and marks each with `UPDATE sessions SET mtime=0, identity='' WHERE id=?`, kept recordings excepted, since there is no file to read them from again. The constructor also compares each distinct `(model, rates)` pair in `usage_records` with `rateStamp(model)` and with the whole table's stamp (`currentRates()` in `src/server/usage.ts`) and marks the recordings that hold requests priced under other rates, again leaving kept recordings as they are, so every total follows the bundled rates without re-reading unchanged recordings, and a kept recording keeps the estimates of the rates it was last read with. The same reset idiom is how migrations invalidate derived rows.

## Kept recordings

A kept recording is a `sessions` row with a non-empty `missing_since`. It lists, searches, replays, exports, and counts in every total exactly as before, because every query reads the index and none reads the file; `Session.missingSince` carries the mark to the client, and the catalog counts the rows as `keptRecordings`. The scan cannot tell Claude Code's retention sweep from a deletion the user meant, so it never deletes a kept recording. The user does, one recording at a time: `DELETE /api/sessions/:id` answers 409 unless the row is kept, and otherwise calls `RecordingQueries.remove()`, which deletes, in one transaction, the row and its `bookmarks` row together with those of each of its subagent recordings that is kept too (`subagentRows()`), with every derived row cascading. Subagent recordings whose files are on disk stay, and the response counts them as `remaining`.

A kept recording cannot be read again, so it keeps the rows its last read wrote. Before the pending version steps run, `reconcile()` stamps every row whose file is already gone (`keepMissing()` over every unstamped row, one `stat()` each), so a step that fills recordings in place reaches them: `upgradeEach()` visits every row that is not marked for re-reading and every kept row. A step that marks recordings for re-reading sets `mtime=0, identity=''` on a kept row too. The mark does nothing while the file is gone. The scan that finds a file holding the kept records at the row's path reads on from its `cursor` instead of starting over, which would delete the kept rows first and, if the read then failed, leave the only copy short. It then writes the mark back, so the next scan re-reads the row as it does any marked recording whose file is on disk. When the projects directory is missing at that moment nothing is stamped, the version still advances, and a row whose file later proves gone is kept without what the steps would have filled.

`remove()` erases as well as deletes. The connection's `secure_delete` pragma overwrites the deleted rows and the pages they free, the full-text index's own `secure-delete` option is switched on for the transaction so the recording's terms leave its segments, and `PRAGMA wal_checkpoint(TRUNCATE)` then folds the write-ahead log, which still holds the pages as they were, into the database file and empties it. Two limits apply. FTS5's option needs SQLite 3.42, and on macOS Bun uses the system library, which can be older: `remove()` then deletes without it, and the recording's terms stay in the full-text segments until later writes merge them. And while another connection reads the index the checkpoint reports busy instead of emptying the log, which the next checkpoint or a clean close does.

Opening the index with a build older than version 20 fails on the version check, as for every newer index, which is what protects kept recordings from a build that deletes rows whose files are gone.

## Schema versions

`PRAGMA user_version` records which normalization the derived rows were written with. The constructor reads it first and throws `This index was created by a newer version. Choose a different state directory.` when it is greater than 21 (`indexVersion` in `src/server/migrations.ts`), so after an upgrade an older installed build cannot open the index. It then runs the `schema` script (its pragmas, then `CREATE ... IF NOT EXISTS` statements), adds any column that `PRAGMA table_info` reports missing, creates the indexes of versions 5 and 21, applies the version steps up to 7 in order, and runs the version 21 fill without setting its version; `reconcile()` applies the later steps, the `migrations` list in `src/server/migrations.ts`, in order when the first scan begins. Versions 1 and 3 were never written by any build: the gate started at 2 and later moved from 2 to 4 directly.

| Version | Introduced | What changed | Upgrade |
| --- | --- | --- | --- |
| 0 | 2026-09-19 | The first index: `sessions`, `events`, `event_fts` with its triggers, `bookmarks`, `groups`, `group_paths`, and the indexes `events_session`, `sessions_cwd`, and `sessions_updated`. No `user_version` was set. | Full reset on open, like every version below 6. |
| 2 | 2026-09-19 | `tool_results`, `sessions.identity`, and `sessions.tailprint`; replaced recordings are detected by inode and tail checkpoint. | Full reset on open. |
| 4 | 2026-09-23 | `usage_records` with per-request `model` and `effort`. | Full reset on open. |
| 5 | 2026-09-23 | `tool_calls`, `session_facets`, the `events` columns `role`, `timestamp`, `model`, `cwd`, `has_thinking`, and `has_tools`, and the indexes `events_model`, `events_timestamp`, `events_cwd`, `events_tools`, `usage_efforts`, `tool_calls_event`, and `facet_values`. | Full reset on open. |
| 6 | 2026-10-10 | Reasoning the API did not return is classified as `hidden` instead of `thinking`. | Full reset on open. |
| 7 | 2026-10-15 | Terminal escape sequences are stripped from `sessions.title`. | In place on open: a transaction rewrites each title that `stripAnsi()` changes and sets the version; nothing is re-read. |
| 8 | 2026-10-16 | An `api-request-blob` record indexes as a system record with no blocks, no tool links, and only its composed text searchable. | Targeted reset at the start of the first scan after open: recordings with an event of type `api-request-blob` are marked for re-reading and the version is set in the same transaction. Collapsed into the version 15 step (see below): an index at this version now re-reads every recording instead. |
| 9 | 2026-10-17 | `sessions.title` follows Claude Code's first-prompt rules: slash command, local command output, hook, interruption, and IDE context records no longer title a recording, a slash command with arguments titles as `/name args`, and a shell command as `! command`. | In place at the start of the first scan after open, in one transaction with the version: each `sessions` row with `named=0` and `mtime!=0` has its `events` rows with `role='user'` read in `sequence` order, 50 at a time, until `promptTitle()` of a row's `raw` gives a title (a row whose `raw` does not parse is skipped), and its `title` rewritten when that title, or the `Session ` fallback when none does, differs from the stored one. Nothing is re-read; a recording already marked for re-reading (`mtime=0`) is left to that read, which derives its title afresh. Collapsed into the version 15 step (see below): an index at this version now re-reads every recording instead. |
| 10 | 2026-10-17 | A session state record (`last-prompt`, `atis-latch`, `queue-operation`, `cost-state`, and the other session state types the version 10 step listed until the collapse) indexes as a system record with no blocks, with the prompt copies in `last-prompt.lastPrompt` and `queue-operation.content` left out of its searchable text. | Targeted reset at the start of the first scan after open: recordings with an event of one of those types are marked for re-reading and the version is set in the same transaction. Collapsed into the version 15 step (see below): an index at this version now re-reads every recording instead. |
| 11 | 2026-10-17 | An `assistant` record that Claude Code wrote itself in place of a model turn (`message.model` of `<synthetic>`, or `isApiErrorMessage: true`) is classified as `synthetic` instead of `message`, and an API error sets the error flag. | Targeted reset at the start of the first scan after open: recordings with an `assistant` event whose `model` column is `<synthetic>` are marked for re-reading and the version is set in the same transaction. Collapsed into the version 15 step (see below): an index at this version now re-reads every recording instead. |
| 12 | 2026-10-17 | `events.decision`; a `tool_result` that records a permission denial, a hook stop, or an interruption sets `decision` instead of `error`. | Targeted reset at the start of the first scan after open: recordings with an event whose `error` is 1 are marked for re-reading and the version is set in the same transaction. Every result an earlier build flagged is in that group. Collapsed into the version 15 step (see below): an index at this version now re-reads every recording instead. |
| 13 | 2026-10-17 | `session_costs`: Claude Code's own running total from the last `cost-state` record of a recording, with `modelUsage` keyed by normalized model. | Targeted reset at the start of the first scan after open: recordings with an event of type `cost-state` are marked for re-reading and the version is set in the same transaction. The table itself is created by the `schema` script on open. Collapsed into the version 15 step (see below): an index at this version now re-reads every recording instead. |
| 14 | 2026-10-17 | `sessions.turns` and `sessions.active_ms`: the count and summed `durationMs` of a recording's `turn_duration` system records, its active time; `session_costs.api_ms` and `session_costs.tool_ms`: the `totalAPIDuration` and `totalToolDuration` of its last `cost-state` record. | Targeted reset at the start of the first scan after open: recordings with an event of type `cost-state`, or of type `system` whose stored raw record contains `"subtype":"turn_duration"`, are marked for re-reading and the version is set in the same transaction. The columns are added through the `PRAGMA table_info` checks on open, with 0 and NULL defaults. Collapsed into the version 15 step (see below): an index at this version now re-reads every recording instead. |
| 15 | 2026-10-17 | `events.cwd` of a `relocated` record is its `relocatedCwd`, the working directory Claude Code moved the session to, so the replay marks the move and the record joins the `cwd` facet; a recording Claude Code moved to another project folder keeps its `sessions` row (the Move step under [Incremental indexing](#incremental-indexing)), which needs no stored change. | Full reset at the start of the first scan after open: `UPDATE sessions SET mtime=0, identity=''` marks every recording for re-reading and the version is set in the same transaction. The step stands for versions 8 to 15, whose targeted resets and in-place retitle it replaced once no released index could sit between 7 and 17 (v1.3.1 wrote 7, v1.3.2 wrote 17): the eight predicates over every event that found the recordings each version had to re-read are gone, and an index below 15 pays one longer first scan instead. Before the collapse, this version marked only the recordings with an event of type `relocated`. |
| 16 | 2026-10-17 | `sessions.version` and the `version` facet: the Claude Code version a recording's records name; `sessions.unrecognized` and the `unrecognized` facet: its records whose type, `system` subtype, or `attachment` type this build does not recognize. Record types are filed by `recordPolicy`, so `file-history-snapshot`, `frame-link`, `artifact-comment-monitor`, `summary`, `custom-title`, `ai-title`, `pr-link`, `artifact-autoreact-ledger`, and `bridge-session` records (`version16NoteTypes` in `src/server/migrations.ts`) also index with no blocks. | In place at the start of the first scan after open, one recording at a time (see below). For each recording not already marked for re-reading, one statement reads its events that contain `"version":`, grouped by `json_extract(raw,'$.version')` with the highest `sequence` of each group; each value `recordedVersion()` accepts joins the `version` facet, and the one with the highest sequence becomes `sessions.version`. A second statement reads all its events, grouped by `type` and the `json_extract()` of `subtype` for a `system` record or of `attachment.type` for an `attachment` record; `unrecognizedKind()` of each group fills `sessions.unrecognized` and the `unrecognized` facet. Both values are written, empty and 0 when it has none. The recording is also marked for re-reading when it holds a record of one of the `version16NoteTypes` whose `message.content` or `content` is a string or an array or whose `summary` is a string, because an earlier build kept that content in the record's searchable text, or when a record either statement needs fails `json_valid()`, as one nested more than 1000 levels deep does although `JSON.parse` accepts it; neither statement passes such a record to another JSON function, which would throw. No other recording is re-read. The columns are added through the `PRAGMA table_info` checks on open, with empty and 0 defaults. |
| 17 | 2026-10-17 | A flagged tool result is read by the `toolDenialKind` Claude Code 2.1.30x writes beside it before its message, and `tool_results.raw` keeps that kind on the result. Claude Code's cancellations and interruptions are told apart from its denials, and the messages for a safety check's denial, a hook's denial, the auto mode classifier, and a call Claude Code interrupted, skipped, or left uncompleted read as decisions. A `user-rejected` kind on a record marked `interruptedByShutdown: true` reads as an interruption. A `system` record of subtype `api_error`, Claude Code's retry banner, no longer sets the error flag. `sessions.api_errors` and `sessions.decisions` count a recording's API error turns and its tool results that record a decision apart from its errors. `sessions.title` follows Claude Code's title precedence, agent name first and summary before the first prompt, and `sessions.named` keeps the rank of the title's kind. | In place and targeted, at the start of the first scan after open, one recording at a time (see below). For each recording not already marked for re-reading, four statements walk all of its events through `events_session`. The first tests each event's `error` and reads the stored raw record of each whose `error` is 1: one that contains `"isApiErrorMessage":true` and whose `json_type()` of that field is `true` counts toward `api_errors`, and when such a record fails `json_valid()` the recording is marked for re-reading instead and the step moves on to the next recording. The second reads the stored raw record of each event whose `decision` is 1, parses it with `JSON.parse`, and counts toward `decisions` the `tool_result` blocks `normalize()` and `resultDecision()` read as decisions; a record that does not parse marks the recording for re-reading instead. Both counts are then written, 0 when it has none. The third reads, in `sequence` order, its events whose `type` is `agent-name`, `custom-title`, `ai-title`, or `summary`, and the stored raw record of every one of its events, keeping those that contain `"agentName":` and, when its `named` is above 0, those that contain `"customTitle":` or `"aiTitle":` (an earlier build read the two title fields on every record, so a `named` of 0 rules them out, but none read `agentName`, which Claude Code's transcript writer stamps on every record of a teammate's session); when `explicitTitle()` of a parsed record gives a title, `title` and `named` are rewritten with the latest title of the highest rank. The fourth reads the stored raw record of each event whose `error` or `decision` is 1 and marks the recording for re-reading when one contains `"toolDenialKind":`, one whose `error` is 1 contains one of the `version17DecisionTexts` in `src/server/migrations.ts`, or a `system` one whose `error` is 1 contains `"subtype":"api_error"`; the re-read derives its counts and title afresh. A decision an earlier build recognized stays a decision, and its new label is read from the stored record whenever it is shown, so no other recording is re-read. The columns are added through the `PRAGMA table_info` checks on open, with 0 defaults. |
| 18 | 2026-10-17 | A `user` record that is Claude Code's interruption marker, the record it writes itself when a turn is interrupted, is classified as `synthetic` instead of `message`, so it no longer counts in `sessions.messages` or lists as a prompt. | Targeted reset at the start of the first scan after open, one recording at a time (see below): each recording not already marked for re-reading that holds an event whose `role` is `user`, whose `category` is `message`, and whose searchable `text` contains `[Request interrupted by user` is marked for re-reading, and the version is set after the last recording. A user record's searchable text holds its text blocks, so every marker an earlier build read as a message is in that group; a prompt that quotes the marker is re-read too and stays a message, and a tool result that holds the message is a `tool` record, so it is not. Earlier builds marked the same recordings with one statement over every event, in one transaction with the version. |
| 19 | 2026-10-17 | `events.text` of an `api-request-blob` record leaves out the text a `user` or `attachment` record of the recording holds, such as the prompt that a copy of the message sent for it repeats, whether that record comes before the copy or after it. | Targeted reset at the start of the first scan after open, one recording at a time (see below): each recording not already marked for re-reading that holds an event of type `api-request-blob` whose `text` is not empty is marked for re-reading, and the version is set after the last recording. Earlier builds marked the same recordings with one statement over every event, in one transaction with the version. |
| 20 | 2026-12-18 | `sessions.missing_since`: a recording whose file is gone is kept instead of deleted (the Keep step under [Incremental indexing](#incremental-indexing)). `sessions.degraded`: records of a shape that could not be followed are stored plainly instead of stopping their recording. `recordPolicy` files `data-flow-records`, `data-flow-incomplete`, `call-started`, `derived-from`, `session-owner`, `api-request-route`, and `tools-used` (`version20Types` in `src/server/migrations.ts`), which Claude Code 2.1.32x and later write, so they no longer count as unrecognized. | In place at the start of the first scan after open, one recording at a time (see below), kept recordings included. For each `unrecognized` facet row of a recording whose value is `type:` followed by one of the `version20Types`, `sessions.unrecognized` is lowered by the number of its events of that type and the facet row is deleted, so a second run finds nothing to lower. No recording is re-read: none of the seven types carries a field `normalize()` reads differently once it is listed. The two columns are added through the `PRAGMA table_info` checks on open, with empty and 0 defaults, and rows marked for re-reading whose files are already gone are stamped before the step runs. |
| 21 | 2026-12-30 | `sessions.folder` and the index `sessions_folder`: a folder is identified by `folderKey()` of its path instead of by the path as a recording spelled it, so the spellings of one Windows folder are one workspace, one folder of a group, and one source (see [Folder keys](#folder-keys)). `group_paths.path` holds that key, and `group_paths.spelling` a path that spells the folder. The id of a workspace that is a folder outside every group is the key. The index `sessions_cwd` is dropped. | In place on open and again at the start of the first scan, without reading a recording file or an event and without marking a recording for re-reading, so kept recordings are covered like any other. `keyFolders()` in `src/server/migrations.ts` writes `folderKey(cwd)` to `folder` on every `sessions` row that does not hold it, then rewrites `group_paths`: the rows are read in the order their groups were created (`groups.rowid`, then the row's own `rowid`), the first row for each key is kept, with `path` set to the key and `spelling` to the path the row held, and every later row for that key is deleted. Two rows of one group that spell one folder so become one. When two groups each held a spelling of one folder, the group created first keeps it: the recordings of both spellings carry the same key, so all of them list under that group and none is lost, and the other group keeps its name and its other folders, even when fewer than two remain. The constructor adds the two columns through the `PRAGMA table_info` checks, creates the index, and runs the fill in one transaction whenever the stored version is below 21, so a request answered before the first scan already reads keys. The step in the `migrations` list runs the fill again, which changes nothing, and sets the version in the same transaction, at its place behind the steps before it. |
| 22 | 2026-12-30 | `sessions.root` and the index `sessions_root`: a recording made in a repository's worktree (`<repository>/.claude/worktrees/<name>`) is filed under the repository, so its workspace, its source folder, and its share of the repository's count and cost are the repository's (see [Worktrees](#worktrees)). A worktree folder is no longer a workspace of its own unless a group names it. | In place on open and again at the start of the first scan, as version 21 is and for the same reason: `rootFolders()` in `src/server/migrations.ts` writes `rootKey(cwd)` to `root` on every `sessions` row that does not hold it, without reading a recording file or an event and without marking a recording for re-reading, so kept recordings are covered like any other. `group_paths` is not touched: a group that names a worktree's folder keeps it, and a group that names a repository takes the repository's other worktrees through the join, not through a row. |

"Full reset on open" is `UPDATE sessions SET mtime=0, identity=''; PRAGMA user_version=6;`, which runs whenever the version is below 6, or whenever the `tool_results` or `session_facets` table did not exist before the `schema` script ran, so any index older than version 6 is re-read in full and then passes through the version 7 to 22 steps. Versions up to 7 complete inside the constructor, before `Recorder.open()` returns. Versions 8 to 20 are different: version 15, the one step that stands for the collapsed versions 8 to 15, marks every recording for re-reading, version 16 reads every event twice, once for its version and once for its type and subtype, version 17 walks every event and reads the stored records an earlier build flagged or decided, the title records, and every stored record of an explicitly titled recording, version 18 reads every user record's searchable text to find the recordings holding Claude Code's interruption marker, version 19 reads every event to find the recordings holding an `api-request-blob` record with searchable text, and version 20 counts the events of each type it takes off the unrecognized total, so `reconcile()` performs all six, the first entries of the `migrations` list in `src/server/migrations.ts`, in that order, when the first scan begins. Versions 21 and 22 follow them as whole-index steps that read no event: the constructor has already run their fills, and the list carries them so that their versions are written in order. An index below 15 so reaches the version 16 to 20 steps with every recording whose file exists already marked, which they leave to the re-read without reading an event; the scan that follows re-reads each of them. The recordings stamped as kept before the steps are filled by each step instead. Versions 16 to 20 go one recording at a time through `upgradeEach()`: each recording not already marked for re-reading, whose next read derives the same values afresh, and each kept recording, which has no next read, is filled or searched in its own transaction through `events_session`, the step yields to the event loop after every 20 ms of that work, and the version is set only after the last recording, so a shutdown midway leaves the stored version and the next scan repeats the step, whose writes are idempotent. `src/server/cli.ts` opens the recorder with `scan: false`, binds the HTTP port, and only then starts that scan, so a large index does not delay the desktop window, and since no step holds the server's thread for longer than one recording, the page loads and answers while the index upgrades. Live clients see the steps as the `upgrading` phase: its `total` is the recordings already done plus the recordings the current step reads times the per-recording steps left, which no later step exceeds, so the share it reports never falls. Until that scan runs, the version stays at the stored 7 to 20 and the derived rows are those of that version; the `decision`, `turns`, `active_ms`, `api_ms`, `tool_ms`, `version`, `unrecognized`, `api_errors`, `decisions`, `missing_since`, `degraded`, `folder`, `root`, and `spelling` columns already exist by then, added through the `PRAGMA table_info` checks with their defaults, and `folder`, `root`, and `group_paths.path` already hold keys.

The `rates` and `unrated` columns of `usage_records` were added after version 7 without a version bump. They arrive through the `PRAGMA table_info` check like every other added column, and the rate-stamp comparison described above re-indexes the rows that lack a current stamp, so no version step was needed. The `reason` column was added later in the same way, together with revision 2 of the rate stamp, which changes every stamp and so re-indexes every recording that holds a usage row. On every open, the constructor fills it for the rows whose `cost` and `reason` are both `NULL` by the rules they were priced with, and sets `unrated` to match: `unnamed` when `model` is empty; `model` when `unrated` is 1, or when `rates` is empty and the current rate table has no entry for `model`, since a build before `rates` never set `unrated`; and `fast` otherwise. The usage notes so account for every unpriced request until the scan re-reads the recordings.

## Safe inspection

`Recorder.open()` and server startup are not inspection tools. Even with `scan: false` the constructor can add columns, reset recordings, and advance `user_version`, which an older installed build then refuses to open. Inspect an index only through a genuinely read-only connection, and never point one at the installed cache under `~/.cache/claude-blackbox` while working on the code; index synthetic recordings into an isolated `--state-dir` instead, as the repository guidance requires:

```sh
bun scripts/demo.ts
bun run dev --dir .blackbox/demo --state-dir .blackbox/demo-dev-state
sqlite3 -readonly .blackbox/demo-dev-state/index.sqlite
```

The same from Bun:

```ts
import { Database } from "bun:sqlite";
const db = new Database(".blackbox/demo-dev-state/index.sqlite", { readonly: true });
```

A read-only connection does not set `foreign_keys` or `busy_timeout`, which does not matter for reading. In WAL mode it can read while the server is running and writing.

Useful queries against the real schema:

```sql
-- Which recordings are indexed, newest first.
SELECT id, session_id, title, cwd, events, started, updated FROM sessions ORDER BY updated DESC LIMIT 20;

-- The records of one recording in order.
SELECT sequence, offset, event_id, type, role, category, has_tools, error, decision, timestamp
FROM events WHERE session_id = '0123456789abcdef01234567' ORDER BY sequence;

-- Every tool call with the result that answered it, if any.
SELECT call.name, call.tool_id, ce.sequence AS call_sequence, re.sequence AS result_sequence, substr(result.raw, 1, 80) AS result
FROM tool_calls call JOIN events ce ON ce.rowid = call.event_row
LEFT JOIN tool_results result ON result.session_id = call.session_id AND result.tool_id = call.tool_id
LEFT JOIN events re ON re.rowid = result.event_row
WHERE call.session_id = '0123456789abcdef01234567' ORDER BY ce.sequence;

-- Full-text search as list() issues it: a quoted phrase, joined back to events by rowid.
SELECT e.session_id, e.sequence, snippet(event_fts, 0, '[', ']', ' … ', 12) AS snippet
FROM event_fts JOIN events e ON e.rowid = event_fts.rowid
WHERE event_fts MATCH '"synthetic project"' ORDER BY rank LIMIT 10;

-- Cost per model under the bundled rates.
SELECT model, count(*) AS requests, sum(input + output + cache_creation + cache_read) AS tokens, sum(cost) AS cost, sum(unrated) AS unrated
FROM usage_records GROUP BY model ORDER BY cost DESC;

-- Why requests have no estimate.
SELECT reason, count(*) AS requests FROM usage_records WHERE cost IS NULL GROUP BY reason ORDER BY requests DESC;

-- Recordings the next scan will re-read, and the schema version.
SELECT id, source FROM sessions WHERE mtime = 0 OR identity = '';
PRAGMA user_version;
```

## Changing the schema

The existing migrations follow one pattern; a change should follow it too.

- Decide whether the derived rows change. A new column with a default, filled only for new records, needs the `PRAGMA table_info` check and `ALTER TABLE ... ADD COLUMN` in the constructor, and nothing else, as `rates` and `unrated` show. A change in how `normalize()`, `readUsage()`, or the facet rules read a record needs a version bump, because unchanged recordings are never re-read. A change in how `readUsage()` counts or prices a request it already returns a row for can instead raise `revision` in `src/server/usage.ts`, which re-indexes every recording that holds a usage row, as revision 2 did for `reason`.
- Bump the version and the gate together: raise `indexVersion` in `src/server/migrations.ts` to the new number, and let the step that completes the upgrade write it. A step appended to the `migrations` list names the number in its `version` field; `reconcile()` skips the step when the stored version is not below it and writes `PRAGMA user_version` when it completes. A step in the constructor sets `PRAGMA user_version=N` itself and must run only when the stored version is below the new one. A fill that reads no event but must be in place before the first request, while steps before it still wait for the first scan, runs in the constructor without setting the version and is listed in `migrations` as well, as version 21 is; such a fill must change nothing on a second run.
- Choose the smallest reset. A targeted `UPDATE sessions SET mtime=0, identity='' WHERE id=?` for each recording a per-recording step finds re-reads only the affected recordings (versions 17, 18, and 19, the recordings version 16 cannot fill in place, and versions 8, 10, 11, 12, 13, 14, and 15 until they were collapsed, which marked theirs with one `WHERE id IN (...)` statement over every event); an in-place `UPDATE` fixes stored values without re-reading anything (versions 7, 16, 21, and 22, the counts and titles of 17, and version 9 until the collapse); the full reset is for changes that touch every record (versions 2 to 6) and for a collapsed run of targeted steps (version 15). Never delete rows directly; the scan's own reset path deletes and rebuilds them.
- Lean on a later collapse rather than on predicates that must stay right forever. A targeted step's predicate encodes how an earlier build parsed records, which is the fragile part of the chain, and the index is derived from read-only recordings, so a full re-read is always a correct substitute for a targeted one for every recording whose file exists. A kept recording is never re-read, so a step whose change must reach kept recordings has to fill them in place from `events.raw`. Once a run of targeted steps has shipped and the indexes written before it are rare, replace the run with one whole-index step at the run's last version that marks every recording, as version 15 does for versions 8 to 15: delete the predicates and their comments, keep every in-place fill that saves a re-read of every recording (versions 16 and 17), keep the rows of the version table with a note that the collapse replaced them, and consolidate their tests into one that sets `user_version` to each collapsed number and asserts that every recording is re-read. The trigger is the next time a step would otherwise join the chain, after the release carrying the run has been out long enough. A new step so chooses between a targeted re-read, when the predicate is simple and the recordings are few, and a full one, knowing that a run of targeted steps is collapsed later.
- Leave `bookmarks`, `groups`, and `group_paths` alone, and keep `sessions.id` deterministic, so bookmarks and groups keep matching their recordings. Version 21 is the one step that rewrites `group_paths`, because the key a group holds its folders by changed. A step that must touch a user-owned table again states, as that one does, which row wins when two collapse into one, and loses no recording.
- Put an index on any new column that joins or filters, in the constructor if the column can arrive through `ALTER TABLE`, and remember that a foreign key with `ON DELETE CASCADE` needs an index on the child column for the cascade to stay fast.
- Keep heavy work out of the constructor when it would delay port binding. Anything that reads every event, or stored records of every recording, belongs in the `migrations` list in `src/server/migrations.ts`, which `reconcile()` applies at the start of the first scan, gated on the stored version like the version 15 to 22 steps, so `cli.ts` can bind the port first; the module header states the rule. A whole-index step gives `apply`, which `reconcile()` runs in one transaction with the version advance; it must read no `events` row, because one statement holds the thread that serves the page until it returns, and `tests/migrations.test.ts` applies each one with the `events` table renamed away to hold the rule. A step that reads events, even only to choose the recordings to re-read, gives `each`, which prepares its statements and returns the fill `upgradeEach()` runs for every recording, as versions 16 to 20 do, so the bound server keeps answering while a large index upgrades. Guard every JSON function on `events.raw` with `json_valid()`, since SQLite's parser rejects records `JSON.parse` accepted.
- Add a migration test in `tests/discovery.test.ts` next to the existing `version N indexes ...` tests: index synthetic recordings into a fresh state directory, rewrite the database into the older shape (drop the new table or columns, write the old values, set `PRAGMA user_version` to the old number), close, reopen, and assert the upgraded rows, the final `user_version`, and that bookmarks and the source files are untouched. For a step that runs at scan time, open with `scan: false`, assert the version is still the old one, then call `scan()`; `migrationTo(N)` in `src/server/migrations.ts` returns one such step for a test that applies it on its own, as `tests/migrations.test.ts` does.
- Update this document, including its entity relationship diagram, and the data flow paragraph in `docs/architecture.md`.
