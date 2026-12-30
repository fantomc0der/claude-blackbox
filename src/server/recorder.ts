import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdir, readdir, realpath, stat, open } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { IndexProgress, RecordedCost, ReplayEvent } from "../shared/types";
import { stripAnsi } from "../shared/ansi";
import { recordedVersion, recordSubtype, turnDuration, unrecognizedKind } from "../shared/records";
import { folderKey, rootKey } from "../shared/folders";
import { readJsonLines } from "./jsonl";
import { decidedResults, explicitTitle, hasReadableThinking, isApiError, normalize, object, promptTitle, requestMessageType, string, syntheticModel, TranscriptTexts } from "./normalize";
import { currentRates, hasRates, readCostState, readUsage } from "./usage";
import { isFacetValue } from "./facets";
import { indexVersion, keyFolders, migrations, rootFolders } from "./migrations";
import { RecordingQueries, type SourceRow } from "./queries";

const schema = `
  PRAGMA journal_mode = WAL;
  PRAGMA secure_delete = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, source TEXT NOT NULL UNIQUE,
    cwd TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '', started TEXT NOT NULL DEFAULT '', updated TEXT NOT NULL DEFAULT '',
    events INTEGER NOT NULL DEFAULT 0, messages INTEGER NOT NULL DEFAULT 0, tools INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0, edits INTEGER NOT NULL DEFAULT 0, agent INTEGER NOT NULL DEFAULT 0,
    size INTEGER NOT NULL DEFAULT 0, mtime REAL NOT NULL DEFAULT 0, cursor INTEGER NOT NULL DEFAULT 0,
    fingerprint TEXT NOT NULL DEFAULT '', warnings INTEGER NOT NULL DEFAULT 0, named INTEGER NOT NULL DEFAULT 0,
    identity TEXT NOT NULL DEFAULT '', tailprint TEXT NOT NULL DEFAULT '',
    turns INTEGER NOT NULL DEFAULT 0, active_ms INTEGER NOT NULL DEFAULT 0,
    version TEXT NOT NULL DEFAULT '', unrecognized INTEGER NOT NULL DEFAULT 0,
    api_errors INTEGER NOT NULL DEFAULT 0, decisions INTEGER NOT NULL DEFAULT 0,
    missing_since TEXT NOT NULL DEFAULT '', degraded INTEGER NOT NULL DEFAULT 0,
    folder TEXT NOT NULL DEFAULT '', root TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS events (
    rowid INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL, offset INTEGER NOT NULL, category TEXT NOT NULL, type TEXT NOT NULL,
    error INTEGER NOT NULL, tools TEXT NOT NULL, raw TEXT NOT NULL, text TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT '', timestamp TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '',
    has_thinking INTEGER NOT NULL DEFAULT 0, has_tools INTEGER NOT NULL DEFAULT 0, decision INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS events_session ON events(session_id, sequence);
  CREATE TABLE IF NOT EXISTS usage_records (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    request_key TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
    cache_creation INTEGER NOT NULL, cache_read INTEGER NOT NULL, cost REAL,
    recorded INTEGER NOT NULL, sidechain INTEGER NOT NULL,
    model TEXT NOT NULL DEFAULT '', effort TEXT, rates TEXT NOT NULL DEFAULT '', unrated INTEGER NOT NULL DEFAULT 0, reason TEXT,
    PRIMARY KEY(session_id, request_key)
  );
  CREATE TABLE IF NOT EXISTS session_costs (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    cost REAL NOT NULL, started TEXT NOT NULL DEFAULT '', unknown_models INTEGER NOT NULL DEFAULT 0,
    model_usage TEXT NOT NULL DEFAULT '{}', api_ms REAL, tool_ms REAL
  );
  CREATE TABLE IF NOT EXISTS tool_results (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    tool_id TEXT NOT NULL, raw TEXT NOT NULL,
    event_row INTEGER NOT NULL REFERENCES events(rowid) ON DELETE CASCADE,
    PRIMARY KEY(session_id, tool_id)
  );
  CREATE INDEX IF NOT EXISTS tool_results_event ON tool_results(event_row);
  CREATE TABLE IF NOT EXISTS tool_calls (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    tool_id TEXT NOT NULL, name TEXT NOT NULL,
    event_row INTEGER NOT NULL REFERENCES events(rowid) ON DELETE CASCADE,
    PRIMARY KEY(session_id,tool_id)
  );
  CREATE INDEX IF NOT EXISTS tool_calls_event ON tool_calls(event_row);
  CREATE TABLE IF NOT EXISTS session_facets (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY(session_id,kind,value)
  );
  CREATE INDEX IF NOT EXISTS facet_values ON session_facets(kind,value);
  CREATE INDEX IF NOT EXISTS sessions_updated ON sessions(updated DESC);
  CREATE VIRTUAL TABLE IF NOT EXISTS event_fts USING fts5(text, content='events', content_rowid='rowid', tokenize='unicode61');
  CREATE TRIGGER IF NOT EXISTS event_insert AFTER INSERT ON events BEGIN
    INSERT INTO event_fts(rowid, text) VALUES (new.rowid, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS event_delete AFTER DELETE ON events BEGIN
    INSERT INTO event_fts(event_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  END;
  CREATE TABLE IF NOT EXISTS bookmarks (session_id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS group_paths (
    path TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, spelling TEXT NOT NULL DEFAULT ''
  );
`;

async function physicalPath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if (object(error).code !== "ENOENT") throw error;
    const parent = dirname(path);
    return parent === path ? path : join(await physicalPath(parent), basename(path));
  }
}

// Whether an error raised while one record was derived or written is a verdict on that record, so the record is stored
// plainly and the read goes on. A database error that says nothing of the values bound (a busy or full database, a
// failed read or write) is none: the file is abandoned as it stands, and the next scan reads it again from its stored
// cursor.
function recordFault(error: unknown): boolean {
  const fault = object(error);
  return fault.name !== "SQLiteError" || /^SQLITE_(CONSTRAINT|MISMATCH|TOOBIG|RANGE)/.test(string(fault.code));
}

function subagentFolder(source: string): string {
  return join(dirname(source), basename(source, ".jsonl"), "subagents") + sep;
}

/**
 * Maintains the index of the recordings under `dataDir`: walks the projects directory, tells a moved recording from a
 * new one, reads what each appended since its last read, keeps a recording whose file is gone, runs the versioned
 * upgrade steps, and publishes each change to live clients. Everything the HTTP routes read is served by `queries`,
 * over the same connection.
 */
export class Recorder {
  readonly db: Database;
  readonly dataDir: string;
  readonly stateDir: string;
  /** The read side of the index, whose caches `publish()` drops as recordings change. */
  readonly queries: RecordingQueries;
  readonly listeners = new Set<(ids: string[]) => void>();
  readonly progressListeners = new Set<(progress: IndexProgress) => void>();
  indexing: IndexProgress = { phase: "idle", checked: 0, total: 0 };
  indexedAt = "";
  /**
   * How many changes `emit()` has announced. Change notices and the responses to mutations carry it, so a client can tell
   * that a refresh it began after either already covers a notice, whichever of the two connections delivers first.
   */
  changes = 0;
  /** The directories the last scan could not read and the recordings it could not index, which the catalog reports. */
  scanWarnings = 0;
  /**
   * The kept recordings whose path held a file in the last scan that does not hold what was kept. The file is not
   * indexed, because it would replace the only copy; removing the kept recording lets the next scan index it.
   */
  keptConflicts: string[] = [];
  private scanning: Promise<string[]> | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private transcripts = new Map<string, { cursor: number; texts: TranscriptTexts }>();

  private constructor(dataDir: string, stateDir: string, db: Database) {
    this.dataDir = resolve(dataDir);
    this.stateDir = resolve(stateDir);
    this.db = db;
    this.queries = new RecordingQueries(this);
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
    if (version > indexVersion) throw new Error("This index was created by a newer version. Choose a different state directory.");
    const hasResults = db.query("SELECT name FROM sqlite_master WHERE name='tool_results'").get();
    const hasFacets = db.query("SELECT name FROM sqlite_master WHERE name='session_facets'").get();
    db.exec(schema);
    const fields = new Set(db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all().map(row => row.name));
    if (!fields.has("identity")) db.exec("ALTER TABLE sessions ADD COLUMN identity TEXT NOT NULL DEFAULT ''");
    if (!fields.has("tailprint")) db.exec("ALTER TABLE sessions ADD COLUMN tailprint TEXT NOT NULL DEFAULT ''");
    if (!fields.has("turns")) db.exec("ALTER TABLE sessions ADD COLUMN turns INTEGER NOT NULL DEFAULT 0");
    if (!fields.has("active_ms")) db.exec("ALTER TABLE sessions ADD COLUMN active_ms INTEGER NOT NULL DEFAULT 0");
    if (!fields.has("version")) db.exec("ALTER TABLE sessions ADD COLUMN version TEXT NOT NULL DEFAULT ''");
    if (!fields.has("unrecognized")) db.exec("ALTER TABLE sessions ADD COLUMN unrecognized INTEGER NOT NULL DEFAULT 0");
    if (!fields.has("api_errors")) db.exec("ALTER TABLE sessions ADD COLUMN api_errors INTEGER NOT NULL DEFAULT 0");
    if (!fields.has("decisions")) db.exec("ALTER TABLE sessions ADD COLUMN decisions INTEGER NOT NULL DEFAULT 0");
    if (!fields.has("missing_since")) db.exec("ALTER TABLE sessions ADD COLUMN missing_since TEXT NOT NULL DEFAULT ''");
    if (!fields.has("degraded")) db.exec("ALTER TABLE sessions ADD COLUMN degraded INTEGER NOT NULL DEFAULT 0");
    if (!fields.has("folder")) db.exec("ALTER TABLE sessions ADD COLUMN folder TEXT NOT NULL DEFAULT ''");
    if (!fields.has("root")) db.exec("ALTER TABLE sessions ADD COLUMN root TEXT NOT NULL DEFAULT ''");
    const groupFields = new Set(db.query<{ name: string }, []>("PRAGMA table_info(group_paths)").all().map(row => row.name));
    if (!groupFields.has("spelling")) db.exec("ALTER TABLE group_paths ADD COLUMN spelling TEXT NOT NULL DEFAULT ''");
    // Every grouping, join, and filter of folders reads `sessions.folder`, in the order that also finds the spelling a
    // folder is shown with, so the index on the recorded `cwd` an earlier build created serves nothing.
    db.exec("CREATE INDEX IF NOT EXISTS sessions_folder ON sessions(folder, updated DESC, id); DROP INDEX IF EXISTS sessions_cwd;");
    // A recording is filed under `sessions.root`, and a repository with recordings only in its worktrees is shown with
    // the spelling of the latest of them, which this index finds in the same order.
    db.exec("CREATE INDEX IF NOT EXISTS sessions_root ON sessions(root, updated DESC, id)");
    const costFields = new Set(db.query<{ name: string }, []>("PRAGMA table_info(session_costs)").all().map(row => row.name));
    if (!costFields.has("api_ms")) db.exec("ALTER TABLE session_costs ADD COLUMN api_ms REAL");
    if (!costFields.has("tool_ms")) db.exec("ALTER TABLE session_costs ADD COLUMN tool_ms REAL");
    const usageFields = new Set(db.query<{ name: string }, []>("PRAGMA table_info(usage_records)").all().map(row => row.name));
    if (!usageFields.has("model")) db.exec("ALTER TABLE usage_records ADD COLUMN model TEXT NOT NULL DEFAULT ''");
    if (!usageFields.has("effort")) db.exec("ALTER TABLE usage_records ADD COLUMN effort TEXT");
    if (!usageFields.has("rates")) db.exec("ALTER TABLE usage_records ADD COLUMN rates TEXT NOT NULL DEFAULT ''");
    if (!usageFields.has("unrated")) db.exec("ALTER TABLE usage_records ADD COLUMN unrated INTEGER NOT NULL DEFAULT 0");
    if (!usageFields.has("reason")) db.exec("ALTER TABLE usage_records ADD COLUMN reason TEXT");
    // An unpriced row an earlier build wrote without a reason gets the one its rules gave: no model, a model without
    // rates, or else fast mode. A build before `rates` never marked a model without rates, so the current table decides
    // for its rows. Each keeps that reason until the re-read that the rate-stamp check below schedules.
    const unexplained = db.query<{ model: string; rates: string; unrated: number }, []>(
      "SELECT DISTINCT model, rates, unrated FROM usage_records WHERE cost IS NULL AND reason IS NULL").all();
    const explain = db.query("UPDATE usage_records SET reason=?, unrated=? WHERE cost IS NULL AND reason IS NULL AND model=? AND rates=? AND unrated=?");
    for (const row of unexplained) {
      const reason = !row.model ? "unnamed" : row.unrated || (!row.rates && !hasRates(row.model)) ? "model" : "fast";
      explain.run(reason, Number(reason === "model"), row.model, row.rates, row.unrated);
    }
    const eventFields = new Set(db.query<{ name: string }, []>("PRAGMA table_info(events)").all().map(row => row.name));
    for (const field of ["role", "timestamp", "model", "cwd"]) {
      if (!eventFields.has(field)) db.exec(`ALTER TABLE events ADD COLUMN ${field} TEXT NOT NULL DEFAULT ''`);
    }
    for (const field of ["has_thinking", "has_tools", "decision"]) {
      if (!eventFields.has(field)) db.exec(`ALTER TABLE events ADD COLUMN ${field} INTEGER NOT NULL DEFAULT 0`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS events_model ON events(session_id,model);
      CREATE INDEX IF NOT EXISTS events_timestamp ON events(session_id,timestamp);
      CREATE INDEX IF NOT EXISTS events_cwd ON events(session_id,cwd);
      CREATE INDEX IF NOT EXISTS events_tools ON events(session_id,tools);
      CREATE INDEX IF NOT EXISTS usage_efforts ON usage_records(effort);`);
    // The steps up to version 7 complete here, before the port binds, because none reads the events table; the ones that
    // do are listed in `./migrations`, whose header states the rule, and run with the first scan.
    if (!hasResults || !hasFacets || version < 6) db.exec("UPDATE sessions SET mtime=0, identity=''; PRAGMA user_version=6;");
    // Version 7 keeps terminal escape sequences out of titles. Unchanged recordings are never rescanned, so titles
    // derived earlier are cleaned where they are instead of re-indexing every recording for a few bytes of styling.
    if (version < 7) db.transaction(() => {
      const update = db.query("UPDATE sessions SET title=? WHERE id=?");
      for (const row of db.query<{ id: string; title: string }, []>("SELECT id, title FROM sessions").all()) {
        if (stripAnsi(row.title) !== row.title) update.run(stripAnsi(row.title).replace(/\s+/g, " ").trim(), row.id);
      }
      db.exec("PRAGMA user_version=7");
    })();
    // Version 21 keys every folder, and its fill reads no event and changes nothing on a second run. It runs here as
    // well as in its place in `./migrations`, so that a request answered before the first scan already finds a key on
    // every recording and group; the step in the list repeats the fill and advances the version in its order.
    if (version < 21) db.transaction(() => keyFolders(db))();
    // Version 22 files worktree recordings under their repository, with a fill of the same kind, run here for the
    // same reason.
    if (version < 22) db.transaction(() => rootFolders(db))();
    // A recording kept without its file (`missing_since`) has nothing to be read again from, so neither mark below
    // applies to it: it keeps the records and the estimates its last read stored.
    const interrupted = db.query<{ id: string }, []>("SELECT id FROM sessions WHERE missing_since='' AND events != (SELECT count(*) FROM events WHERE session_id=sessions.id)").all();
    for (const row of interrupted) db.query("UPDATE sessions SET mtime=0, identity='' WHERE id=?").run(row.id);
    // Unchanged recordings are never rescanned, so requests indexed with other rates or rules (or by a build that did
    // not stamp them) are re-indexed to keep every total on the bundled rates.
    const stale = db.query<{ model: string; rates: string }, []>("SELECT DISTINCT model, rates FROM usage_records").all()
      .filter(row => !currentRates(row.model, row.rates));
    if (stale.length) db.query(`UPDATE sessions SET mtime=0, identity='' WHERE missing_since='' AND id IN (SELECT session_id FROM usage_records
      WHERE (model, rates) IN (VALUES ${stale.map(() => "(?,?)").join(",")}))`).run(...stale.flatMap(row => [row.model, row.rates]));
  }

  /**
   * Opens or creates the derived index. The initial scan runs before this
   * resolves unless `scan` is false, which lets the HTTP server bind first and
   * index in the background while listeners watch the recordings arrive.
   */
  static async open(dataDir: string, stateDir: string, options: { scan?: boolean } = {}): Promise<Recorder> {
    const [root, state] = await Promise.all([physicalPath(resolve(dataDir)), physicalPath(resolve(stateDir))]);
    const compareRoot = process.platform === "win32" ? root.toLowerCase() : root;
    const compareState = process.platform === "win32" ? state.toLowerCase() : state;
    if (compareState === compareRoot || compareState.startsWith(compareRoot + sep)) throw new Error("The state directory must be outside the Claude data directory.");
    await mkdir(state, { recursive: true, mode: 0o700 });
    const database = new Database(join(state, "index.sqlite"), { create: true });
    try {
      const recorder = new Recorder(root, state, database);
      if (options.scan !== false) await recorder.scan();
      return recorder;
    } catch (error) { database.close(); throw error; }
  }

  watch(interval = 2500): void {
    this.timer = setInterval(() => { void this.scan().catch(error => console.error("Index refresh failed:", error.message)); }, interval);
    this.timer.unref();
  }

  async close(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.scanning;
    this.listeners.clear();
    this.progressListeners.clear();
    this.db.close();
  }

  scan(): Promise<string[]> {
    if (this.stopped) return Promise.resolve([]);
    if (this.scanning) return this.scanning;
    this.scanning = this.reconcile().then(ids => {
      this.reportProgress({ ...this.indexing, phase: "idle" });
      return ids;
    }, error => {
      this.reportProgress({ ...this.indexing, phase: "error" });
      throw error;
    }).finally(() => { this.scanning = null; });
    return this.scanning;
  }

  private reportProgress(progress: IndexProgress): void {
    this.indexing = progress;
    for (const listener of this.progressListeners) listener(progress);
  }

  private async discover(directory: string, files: string[], depth = 0): Promise<void> {
    if (depth > 6) return;
    try {
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await this.discover(path, files, depth + 1);
        else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
      }
    } catch (error) {
      if (object(error).code !== "ENOENT") this.scanWarnings++;
    }
  }

  private async fingerprint(path: string, size: number, tail = false): Promise<string> {
    const file = await open(path, "r");
    try {
      const buffer = Buffer.alloc(Math.min(size, 256));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, tail ? Math.max(0, size - buffer.length) : 0);
      return createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex");
    } finally { await file.close(); }
  }

  /**
   * A recording's path inside its project folder, `<session id>.jsonl` or `<session id>/subagents/agent-<id>.jsonl`,
   * which is what a relocation to another project folder keeps; empty for a file outside any project folder.
   */
  private projectPath(path: string): string {
    const parts = relative(join(this.dataDir, "projects"), path).split(sep);
    return parts.length > 1 ? parts.slice(1).join(sep) : "";
  }

  /**
   * Keeps the recordings among `rows` whose file is gone, and returns the ids of the rows it changed. Claude Code
   * deletes recordings older than its retention period, the index holds every record of one in full, and nothing here
   * can tell that sweep from a deletion the user meant. So a scan only stamps the row with the time it first found the
   * file gone, which the replay shows, and the user removes the recording there (`RecordingQueries.remove()`). A walk
   * cannot tell a deleted file from one it did not reach, so `stat()` confirms each, and nothing is stamped while the
   * projects directory itself is missing, as when its drive is unplugged. A row that holds no record is dropped, since
   * there is nothing to keep.
   */
  private async keepMissing(rows: Iterable<SourceRow>): Promise<string[]> {
    if (!await stat(join(this.dataDir, "projects")).then(info => info.isDirectory(), () => false)) return [];
    const stamp = new Date().toISOString();
    const changed: string[] = [];
    for (const row of rows) {
      if (row.missing_since || !await stat(row.source).then(() => false, error => object(error).code === "ENOENT")) continue;
      if (this.db.query("SELECT 1 FROM events WHERE session_id=? LIMIT 1").get(row.id)) this.db.query("UPDATE sessions SET missing_since=? WHERE id=?").run(stamp, row.id);
      else this.db.query("DELETE FROM sessions WHERE id=?").run(row.id);
      changed.push(row.id);
    }
    return changed;
  }

  /** Whether the file at `path` still begins with everything `row` was read from: its size and both checkpoints. */
  private async holds(path: string, size: number, row: SourceRow): Promise<boolean> {
    return row.size <= size && row.fingerprint === await this.fingerprint(path, row.size) && row.tailprint === await this.fingerprint(path, row.size, true);
  }

  // A recording's id is derived from its path, and a recording that moved away keeps the id its first path gave it, so
  // a different file that later appears at that path takes the next id the path derives.
  private freshId(path: string): string {
    const name = relative(this.dataDir, path);
    const taken = this.db.query("SELECT 1 FROM sessions WHERE id=?");
    for (let attempt = 0; ; attempt++) {
      const id = createHash("sha256").update(attempt ? `${name}\n${attempt}` : name).digest("hex").slice(0, 24);
      if (!taken.get(id)) return id;
    }
  }

  /**
   * The row of a known recording whose file is gone and whose path inside its project folder is this new file's, moved
   * to the new path, or undefined when no such row exists. A candidate's file is confirmed gone with `stat()`, so a walk
   * that could not read every directory still tells a move from a file it did not reach. With its file gone, a
   * candidate's row holds the only copy of its recording, whether an earlier scan already stamped it as kept or this
   * one is the first to miss the file. So only a candidate the new file still holds in full is taken, by its size and
   * both checkpoints, and none otherwise: two copies of one session id in cloned folders cannot claim each other's
   * row, an unrelated file cannot claim either, and a file moved and rewritten at once is indexed as a new recording
   * beside the kept one instead of replacing it. A kept recording stays a candidate for as long as it is kept. The
   * new `identity` is stored with the path because a move across volumes changes it without changing a byte.
   */
  private async relocated(path: string, size: number, identity: string, displaced: Map<string, SourceRow[]>, known: Map<string, SourceRow>): Promise<SourceRow | undefined> {
    let row: SourceRow | undefined;
    for (const candidate of displaced.get(this.projectPath(path)) ?? []) {
      if (!known.has(candidate.source) || !await stat(candidate.source).then(() => false, error => object(error).code === "ENOENT")) continue;
      if (await this.holds(path, size, candidate)) { row = candidate; break; }
    }
    if (!row) return undefined;
    known.delete(row.source);
    // An empty identity marks the row for re-reading and must stay empty.
    const stored = row.identity ? identity : row.identity;
    this.db.query("UPDATE sessions SET source=?, identity=?, missing_since='' WHERE id=?").run(path, stored, row.id);
    // The files of its subagent recordings move with it and are each found the same way. A subagent recording kept
    // without its file cannot be, so its stored path follows the parent here, which keeps it in the parent's family.
    if (!row.agent) this.db.query("UPDATE OR IGNORE sessions SET source=?2||substr(source,length(?1)+1) WHERE agent=1 AND missing_since!='' AND substr(source,1,length(?1))=?1")
      .run(subagentFolder(row.source), subagentFolder(path));
    return { ...row, source: path, identity: stored };
  }

  // The transcript text a recording's indexed user and attachment records hold, and the message copies whose searchable
  // text keeps some text, for a read that resumes at the cursor.
  private indexedTranscript(id: string, texts: TranscriptTexts): void {
    for (const row of this.db.query<{ raw: string }, [string]>("SELECT raw FROM events WHERE session_id=? AND ((type='user' AND has_tools=0) OR type='attachment')").all(id)) {
      texts.note(object(JSON.parse(row.raw)));
    }
    for (const row of this.db.query<{ raw: string; sequence: number }, [string, string]>("SELECT raw, sequence FROM events WHERE session_id=? AND type=? AND text!=''").all(id, requestMessageType)) {
      normalize(object(JSON.parse(row.raw)), id, 0, row.sequence, texts);
    }
  }

  // The full-text index reads `events.text` only through the insert and delete triggers, so a rewrite replaces its row.
  private reviseText(rowid: number, before: string, after: string): void {
    this.db.transaction(() => {
      this.db.query("INSERT INTO event_fts(event_fts, rowid, text) VALUES ('delete', ?, ?)").run(rowid, before);
      this.db.query("UPDATE events SET text=? WHERE rowid=?").run(after, rowid);
      this.db.query("INSERT INTO event_fts(rowid, text) VALUES (?, ?)").run(rowid, after);
    })();
  }

  /**
   * Runs one upgrade step's `fill` for every recording not already marked for re-reading, whose next read derives the
   * same values afresh, each recording in its own transaction through `events_session`. The scan runs after the server
   * has bound its port, so the step yields to the event loop after every 20 ms of work to keep the server answering;
   * yielding after every recording would add over a millisecond each on Windows. `steps` counts this step and the
   * per-recording steps after it, none of which fills more recordings than this one, so the progress it reports never
   * runs backwards. False when a shutdown stopped it; its writes are idempotent, so the next scan repeats the step from
   * the start.
   */
  private async upgradeEach(fill: (session: { id: string; named: number }) => void, steps: number): Promise<boolean> {
    const step = this.db.transaction(fill);
    const sessions = this.db.query<{ id: string; named: number }, []>("SELECT id, named FROM sessions WHERE mtime!=0 OR missing_since!=''").all();
    this.reportProgress({ phase: "upgrading", checked: this.indexing.checked, total: this.indexing.checked + steps * sessions.length });
    let slice = performance.now();
    let progressAt = slice;
    for (const session of sessions) {
      if (this.stopped) return false;
      step(session);
      this.indexing = { ...this.indexing, checked: this.indexing.checked + 1 };
      if (performance.now() - slice >= 20) {
        if (performance.now() - progressAt >= 250) { this.reportProgress(this.indexing); progressAt = performance.now(); }
        await Bun.sleep(0);
        slice = performance.now();
      }
    }
    return true;
  }

  private async reconcile(): Promise<string[]> {
    // The versioned upgrade steps that read the events table run here, with the first scan after the server has bound
    // its port, and before the recordings are compared with what was indexed; `./migrations` lists them in order and
    // states which steps belong there and which in the constructor. A whole-index step and its version advance are one
    // transaction. A per-recording step advances the version only after its last recording, and a shutdown that stops
    // it leaves the version where it was, so the next scan repeats the step. Live clients see the upgrade as its own
    // phase, so a long one reads as progress rather than as a library that stopped changing.
    const version = this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
    const pending = migrations.filter(migration => version < migration.version);
    if (pending.length) this.reportProgress({ phase: "upgrading", checked: 0, total: 0 });
    // A recording whose file is already gone will never be read again, so it is stamped as kept before the steps run,
    // which then fill it where it is like any other kept recording. Left for the end of the scan, it would be marked
    // for re-reading by one step, skipped by the steps after it, and then kept without what they fill.
    if (pending.length) await this.keepMissing(this.db.query<SourceRow, []>("SELECT * FROM sessions WHERE missing_since=''").all());
    for (const [index, migration] of pending.entries()) {
      const advance = () => this.db.exec(`PRAGMA user_version=${migration.version}`);
      if ("each" in migration) {
        if (!await this.upgradeEach(migration.each(this.db), pending.slice(index).filter(step => "each" in step).length)) return [];
        advance();
      } else this.db.transaction(() => { migration.apply(this.db); advance(); })();
    }
    // A step may rewrite the facets the catalog caches, and a catalog may have been served while it ran.
    if (pending.length) this.queries.forget([]);
    this.scanWarnings = 0;
    const conflicts: string[] = [];
    this.reportProgress({ phase: "discovering", checked: 0, total: 0 });
    const files: string[] = [];
    await this.discover(join(this.dataDir, "projects"), files);
    this.reportProgress({ phase: "indexing", checked: 0, total: files.length });
    let progressAt = performance.now();
    const known = new Map(this.db.query<SourceRow, []>("SELECT * FROM sessions").all().map(row => [row.source, row]));
    // Claude Code 2.1.30x moves a session's recording, with its subagent directory, to the project folder of a new
    // working directory (EnterWorktree and ExitWorktree do this) and appends a `relocated` record. The path inside the
    // project folder is unchanged, so a known recording whose file the walk did not find and a new file at that path in
    // another project folder are one recording, which keeps its row: its id, and with it its bookmark and replay URLs,
    // and its cursor, so only the records appended since are read.
    const present = new Set(files);
    const displaced = new Map<string, SourceRow[]>();
    for (const row of known.values()) {
      const key = this.projectPath(row.source);
      if (key && !present.has(row.source)) displaced.set(key, [...displaced.get(key) ?? [], row]);
    }
    const changed: string[] = [];
    let published = 0;
    let publishedAt = performance.now();
    let interrupted = false;
    for (const path of files) {
      // A shutdown must not wait for a long first index to finish; the rows an
      // aborted file leaves behind are detected and re-indexed on the next open.
      if (this.stopped) { interrupted = true; break; }
      const indexed = known.get(path);
      known.delete(path);
      try {
        const info = await stat(path);
        const identity = `${info.dev}:${info.ino}`;
        const moved = indexed ? undefined : await this.relocated(path, info.size, identity, displaced, known);
        const previous = indexed ?? moved;
        // A kept recording has a file again. At its own path that file must still hold what the row was read from, as
        // `relocated()` requires of one it moves; otherwise it is another file, and the row, the only copy of the
        // recording, is left as it is, mark included, so the user can still remove it and let the file be indexed.
        const returned = Boolean(previous?.missing_since);
        if (indexed && returned && !await this.holds(path, info.size, indexed)) { conflicts.push(indexed.id); continue; }
        if (previous && previous.size === info.size && previous.mtime === info.mtimeMs && previous.identity === identity) {
          if (returned) { this.db.query("UPDATE sessions SET missing_since='' WHERE id=?").run(previous.id); changed.push(previous.id); }
          continue;
        }
        const id = previous?.id || this.freshId(path);
        // A move keeps the file's bytes, so a moved recording of the same size is intact where a rewrite is suspected
        // otherwise; its checkpoints still decide. A returned file was just shown to hold the kept records, so it is
        // read on from the cursor and never from the start, even when the row was marked for re-reading: starting
        // over deletes the kept records first, and a read that then fails would leave the only copy of them short.
        // The mark is written back once this read ends, so the next scan re-reads the row as it does any marked
        // recording whose file is on disk.
        const reset = previous && !returned && ((moved ? info.size < previous.size : info.size <= previous.size) || previous.identity !== identity ||
          previous.fingerprint !== await this.fingerprint(path, previous.size) || previous.tailprint !== await this.fingerprint(path, previous.size, true));
        if (!previous) this.db.query("INSERT INTO sessions(id, session_id, source, agent) VALUES (?, ?, ?, ?)")
          .run(id, basename(path, ".jsonl"), path, Number(path.includes(`${sep}subagents${sep}`) || basename(path).startsWith("agent-")));
        if (reset) this.db.transaction(() => {
          this.db.query("DELETE FROM events WHERE session_id = ?").run(id);
          this.db.query("DELETE FROM usage_records WHERE session_id = ?").run(id);
          this.db.query("DELETE FROM session_costs WHERE session_id = ?").run(id);
          this.db.query("DELETE FROM session_facets WHERE session_id = ?").run(id);
          this.db.query(`UPDATE sessions SET title='',cwd='',folder='',root='',branch='',model='',started='',updated='',events=0,
            messages=0,tools=0,errors=0,edits=0,cursor=0,warnings=0,named=0,turns=0,active_ms=0,version='',unrecognized=0,
            api_errors=0,decisions=0,degraded=0 WHERE id=?`).run(id);
        })();
        const row = this.db.query<SourceRow, [string]>("SELECT * FROM sessions WHERE id=?").get(id)!;
        // Claude Code files `cost-state` as last-wins, so the last one read replaces the stored total; a read that
        // appends no new one keeps the total already stored.
        let recordedCost: RecordedCost | null = null;
        // A read that resumes at the cursor continues the transcript text the previous read of this recording collected,
        // or else reads what is already indexed once a record or message copy asks.
        const cached = this.transcripts.get(id);
        this.transcripts.delete(id);
        const transcript = row.cursor && cached?.cursor === row.cursor ? cached.texts : new TranscriptTexts(row.cursor ? texts => this.indexedTranscript(id, texts) : undefined);
        let batch: ReplayEvent[] = [];
        // A record holding text a message copy before it kept rewrites the copy's searchable text, in the batch or in
        // the index, where the full-text row follows it.
        const revise = (sequence: number) => {
          const pending = batch.find(event => event.sequence === sequence);
          if (pending) { pending.text = normalize(pending.raw, id, pending.offset, sequence, transcript).text; return; }
          const stored = this.db.query<{ rowid: number; raw: string; text: string }, [string, number]>("SELECT rowid, raw, text FROM events WHERE session_id=? AND sequence=?").get(id, sequence);
          if (!stored) return;
          const text = normalize(object(JSON.parse(stored.raw)), id, 0, sequence, transcript).text;
          if (text !== stored.text) this.reviseText(stored.rowid, stored.text, text);
        };
        const write = this.db.transaction((events: ReplayEvent[]) => {
          const insert = this.db.query(`INSERT OR IGNORE INTO events(event_id,session_id,sequence,offset,category,type,error,tools,raw,text,role,timestamp,model,cwd,has_thinking,has_tools,decision)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
          const insertResult = this.db.query("INSERT OR REPLACE INTO tool_results(session_id,tool_id,raw,event_row) VALUES (?,?,?,?)");
          const insertCall = this.db.query("INSERT OR REPLACE INTO tool_calls(session_id,tool_id,name,event_row) VALUES (?,?,?,?)");
          const insertFacet = this.db.query("INSERT OR IGNORE INTO session_facets(session_id,kind,value) VALUES (?,?,?)");
          const insertUsage = this.db.query(`INSERT INTO usage_records(session_id,request_key,input,output,cache_creation,cache_read,cost,recorded,sidechain,model,effort,rates,unrated,reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(session_id,request_key) DO UPDATE SET input=excluded.input, output=excluded.output,
              cache_creation=excluded.cache_creation, cache_read=excluded.cache_read, cost=excluded.cost,
              recorded=excluded.recorded, sidechain=excluded.sidechain,
              model=CASE WHEN excluded.model='' THEN usage_records.model ELSE excluded.model END,
              rates=CASE WHEN excluded.model='' THEN usage_records.rates ELSE excluded.rates END,
              unrated=excluded.unrated, reason=excluded.reason,
              effort=coalesce(excluded.effort,usage_records.effort)
            WHERE excluded.sidechain < usage_records.sidechain OR (excluded.sidechain = usage_records.sidechain AND
              (excluded.input+excluded.output+excluded.cache_creation+excluded.cache_read > usage_records.input+usage_records.output+usage_records.cache_creation+usage_records.cache_read
              OR (excluded.input+excluded.output+excluded.cache_creation+excluded.cache_read = usage_records.input+usage_records.output+usage_records.cache_creation+usage_records.cache_read
                AND (excluded.recorded > usage_records.recorded OR (excluded.recorded = usage_records.recorded AND coalesce(excluded.cost,-1) > coalesce(usage_records.cost,-1))))))`);
          const enrichEffort = this.db.query("UPDATE usage_records SET effort=? WHERE session_id=? AND request_key=? AND effort IS NULL");
          const storedModel = this.db.query<{ model: string }, [string, string]>("SELECT model FROM usage_records WHERE session_id=? AND request_key=?");
          for (const event of events) {
            const toolNames = event.toolNames.filter(name => isFacetValue(name));
            const inserted = insert.run(event.id, id, event.sequence, event.offset, event.category, event.type,
              Number(event.error), toolNames.join("\n"), JSON.stringify(event.raw), event.text, event.role, event.timestamp,
              string(object(event.raw.message).model), event.cwd || "", Number(hasReadableThinking(event.blocks)),
              Number(event.blocks.some(block => block.type === "tool_use" || block.type === "tool_result")), Number(event.decision !== null));
            let usage = readUsage(event.raw, id, event.id);
            // A copy of a request that names no model is read as the model an earlier copy in this recording named.
            if (usage && !usage.model) usage = readUsage(event.raw, id, event.id, storedModel.get(id, usage.key)?.model);
            if (usage) {
              insertUsage.run(id, usage.key, usage.input, usage.output, usage.cacheCreation, usage.cacheRead, usage.cost, Number(usage.recorded), Number(usage.sidechain), usage.model, usage.effort, usage.rates, Number(usage.reason === "model"), usage.reason);
              if (usage.effort) enrichEffort.run(usage.effort, id, usage.key);
            }
            if (inserted.changes) {
              const model = string(object(event.raw.message).model);
              if (model !== syntheticModel && isFacetValue(model)) insertFacet.run(id, "model", model);
              if (isFacetValue(event.cwd, 2048)) insertFacet.run(id, "cwd", event.cwd);
              for (const name of toolNames) insertFacet.run(id, "tool", name);
              const version = recordedVersion(event.raw.version);
              if (isFacetValue(version)) insertFacet.run(id, "version", version);
              const unrecognized = unrecognizedKind(event.type, recordSubtype(event.type, event.raw));
              if (unrecognized) insertFacet.run(id, "unrecognized", unrecognized);
              for (const block of event.blocks) {
                if (block.type === "tool_result" && typeof block.tool_use_id === "string") insertResult.run(id, block.tool_use_id, JSON.stringify(block), inserted.lastInsertRowid);
                if (block.type === "tool_use" && typeof block.id === "string" && isFacetValue(block.name || "Unknown tool")) insertCall.run(id, block.id, block.name || "Unknown tool", inserted.lastInsertRowid);
              }
            }
          }
        });
        // One record of an unexpected shape must not stop its recording. `normalize()` returns such a record as a
        // plain one, what the record adds to the recording's row is read under one guard, and a batch the index
        // refuses is written again one record at a time, so only the record at fault is stored without what was
        // derived from it. Each is counted once in `degraded`, and every record still takes its sequence number.
        // The bare write is the last resort and is not guarded: a record the index refuses even bare stops its file,
        // which is reported as unreadable.
        const degraded = new Set<number>();
        const writeBare = (event: ReplayEvent) => this.db.query(`INSERT OR IGNORE INTO events(event_id,session_id,sequence,offset,category,type,error,tools,raw,text,role,timestamp,cwd)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(event.id, id, event.sequence, event.offset, event.category, event.type, Number(event.error),
          event.toolNames.filter(name => isFacetValue(name)).join("\n"), JSON.stringify(event.raw), event.text, event.role, event.timestamp, event.cwd || "");
        const store = (events: ReplayEvent[]) => {
          try { write(events); return; }
          catch (error) { if (!recordFault(error)) throw error; }
          for (const event of events) {
            try { write([event]); }
            catch (error) {
              if (!recordFault(error)) throw error;
              writeBare(event);
              degraded.add(event.sequence);
            }
          }
        };
        for await (const line of readJsonLines(path, row.cursor, info.size)) {
          row.cursor = line.nextOffset;
          if (!line.value) { row.warnings += Number(line.malformed); continue; }
          const event = normalize(line.value, id, line.offset, row.events, transcript);
          if (event.degraded) degraded.add(event.sequence);
          row.events++;
          try {
            for (const sequence of transcript.note(line.value)) revise(sequence);
            recordedCost = readCostState(line.value) ?? recordedCost;
            const turn = turnDuration(line.value);
            if (turn !== null) { row.turns++; row.active_ms += turn; }
            row.messages += Number(event.category === "message");
            row.tools += event.toolNames.length;
            row.errors += Number(event.error);
            row.api_errors += Number(isApiError(line.value));
            row.decisions += decidedResults(event.blocks);
            row.edits ||= Number(event.toolNames.some(name => /^(edit|write|multiedit|notebookedit)$/i.test(name)));
            row.cwd ||= event.cwd || "";
            row.session_id = string(line.value.sessionId) || string(line.value.session_id) || row.session_id;
            row.branch = string(line.value.gitBranch) || row.branch;
            const model = string(object(line.value.message).model);
            if (model && model !== syntheticModel) row.model = model;
            row.version = recordedVersion(line.value.version) || row.version;
            row.unrecognized += Number(unrecognizedKind(event.type, recordSubtype(event.type, line.value)) !== null);
            // `named` keeps the rank of the explicit title the row holds, so the latest title of a kind replaces it and a
            // title of a lower kind never does.
            const explicit = explicitTitle(event.type, line.value);
            if (explicit && explicit.rank >= row.named) { row.title = explicit.title; row.named = explicit.rank; }
            else if (!row.title || (!row.named && row.title.startsWith("Session "))) row.title = promptTitle(event) || row.title;
            if (event.timestamp) {
              if (!row.started || event.timestamp < row.started) row.started = event.timestamp;
              if (!row.updated || event.timestamp > row.updated) row.updated = event.timestamp;
            }
          } catch (error) {
            if (!recordFault(error)) throw error;
            degraded.add(event.sequence);
          }
          batch.push(event);
          if (batch.length >= 250) { store(batch); batch = []; await Bun.sleep(0); }
        }
        store(batch);
        if (recordedCost) this.db.query("INSERT OR REPLACE INTO session_costs(session_id,cost,started,unknown_models,model_usage,api_ms,tool_ms) VALUES (?,?,?,?,?,?,?)")
          .run(id, recordedCost.costUSD, recordedCost.startedAt, Number(recordedCost.unknownModelCost), JSON.stringify(recordedCost.models), recordedCost.apiDurationMs, recordedCost.toolDurationMs);
        const stamp = new Date(info.mtimeMs).toISOString();
        this.db.query(`UPDATE sessions SET cwd=?,folder=?,root=?,title=?,branch=?,model=?,started=?,updated=?,events=?,messages=?,tools=?,errors=?,
          edits=?,size=?,mtime=?,cursor=?,fingerprint=?,warnings=?,named=?,session_id=?,identity=?,tailprint=?,turns=?,active_ms=?,
          version=?,unrecognized=?,api_errors=?,decisions=?,degraded=?,missing_since='' WHERE id=?`).run(
          row.cwd, folderKey(row.cwd), rootKey(row.cwd), row.title || `Session ${row.session_id.slice(0, 8)}`, row.branch, row.model, row.started || stamp, row.updated || stamp,
          row.events, row.messages, row.tools, row.errors, row.edits, info.size, info.mtimeMs, row.cursor,
          await this.fingerprint(path, info.size), row.warnings, row.named, row.session_id, identity, await this.fingerprint(path, info.size, true),
          row.turns, row.active_ms, row.version, row.unrecognized, row.api_errors, row.decisions, row.degraded + degraded.size, id);
        if (returned && !previous!.identity) this.db.query("UPDATE sessions SET mtime=0, identity='' WHERE id=?").run(id);
        // The recordings read most recently are the ones a live session keeps appending to.
        if (this.transcripts.size >= 32) this.transcripts.delete(this.transcripts.keys().next().value!);
        this.transcripts.set(id, { cursor: row.cursor, texts: transcript });
        changed.push(id);
        // Let live clients see a long first index fill in instead of an empty library.
        if (performance.now() - publishedAt >= 1000) {
          this.publish(changed.slice(published));
          published = changed.length;
          publishedAt = performance.now();
        }
      } catch (error) {
        // A file deleted since it was listed is not unreadable: the next scan keeps its recording like any other
        // whose file is gone.
        if (object(error).code === "ENOENT") continue;
        this.scanWarnings++;
        console.warn(`Could not index ${basename(path)}: ${error instanceof Error ? error.message : "read error"}`);
      } finally {
        this.indexing = { ...this.indexing, checked: this.indexing.checked + 1 };
        if (performance.now() - progressAt >= 250) {
          this.reportProgress(this.indexing);
          progressAt = performance.now();
        }
      }
    }
    if (!interrupted) changed.push(...await this.keepMissing(known.values()));
    // Files are found in whatever order the directories list them, so the ids are sorted: the same conflicts then
    // compare equal from one scan to the next, and the catalog lists them in one order.
    conflicts.sort();
    const conflicted = conflicts.length !== this.keptConflicts.length || conflicts.some((id, index) => id !== this.keptConflicts[index]);
    this.keptConflicts = conflicts;
    const firstIndex = !this.indexedAt;
    if (!interrupted) this.indexedAt = new Date().toISOString();
    if (changed.length > published) this.publish(changed.slice(published));
    else if (conflicted || (!interrupted && (firstIndex || changed.length))) this.emit();
    return changed;
  }

  private publish(ids: string[]): void {
    this.queries.forget(ids);
    this.emit(ids);
  }

  /** Tells live clients that the recordings in `ids` changed, or with none that the library as a whole did. */
  emit(ids: string[] = []): void {
    this.changes++;
    for (const listener of this.listeners) listener(ids);
  }
}
