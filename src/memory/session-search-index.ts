// Namespace-local FTS search with fail-closed queries; JSONL rebuild is the only corruption recovery path.
import { promises as fsPromises, mkdirSync, chmodSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createLogger } from "../lib/logger.js";
import type { SessionKind } from "../shared/session-lookup.js";
import type BetterSqlite3 from "better-sqlite3";
import { isMissingPathError, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "../lib/atomic-file.js";

const log = createLogger("session-search-index");

// Load the native database synchronously on first open so imports alone require no native addon.
let _sqliteCtor: typeof BetterSqlite3 | null = null;
function loadSqlite(): typeof BetterSqlite3 {
  if (_sqliteCtor) return _sqliteCtor;
  const require = createRequire(import.meta.url);
  _sqliteCtor = require("better-sqlite3") as typeof BetterSqlite3;
  return _sqliteCtor;
}

const IS_TEST_ENV = process.env.VITEST !== undefined;

// Rethrow native-addon load failures in tests; production fails closed without a transcript-scan fallback.
function isNativeLoadFailure(err: unknown): boolean {
  if (_sqliteCtor) return false; // constructor already cached ⇒ not a load failure
  const msg = (err as Error)?.message ?? "";
  return (
    /NODE_MODULE_VERSION|was compiled against|different Node\.js|\.node|Cannot find module 'better-sqlite3'|invalid ELF|dlopen|not a valid Win32/i.test(
      msg,
    )
  );
}

function isIndexCorruption(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "SQLITE_NOTADB" || (typeof code === "string" && code.startsWith("SQLITE_CORRUPT"));
}

export interface IndexedSessionInput {
  sessionId: string;
  content: string;
  // Use transcript mtime for conversation timestamps; rebuild time must not make old sessions appear new.
  timestamp: string;
  sessionKind: SessionKind;
  routineId?: string;
  projectRoot?: string;
  title?: string;
}

export interface SessionSearchIndexQueryOptions {
  kind?: SessionKind | "all";
  routineId?: string;
  projectRoot?: string;
  includeUnscoped?: boolean;
  limit?: number;
}

export interface SessionSearchIndexHit {
  sessionId: string;
  title?: string;
  matchedMessage: string;
  timestamp: string;
  sessionKind: SessionKind;
}

const DEFAULT_LIMIT = 50;
const SNIPPET_TOKENS = 20;
// Trigram MATCH needs three code points; use literal LIKE for two-character queries.
const TRIGRAM_MIN_CODEPOINTS = 3;
const LIKE_ESCAPE = "\\";

function codePointLength(s: string): number {
  return [...s].length;
}

// Escape user text as one FTS phrase so operators and quotes remain literal.
function escapeFtsQuery(raw: string): string {
  return `"${raw.replace(/"/g, '""')}"`;
}

const LIKE_EXCERPT_RADIUS = 100;

// LIKE cannot use snippet(); derive a bounded excerpt centered on the first match.
function excerptAroundMatch(content: string, needle: string): string {
  const idx = content.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return content.slice(0, LIKE_EXCERPT_RADIUS * 2);
  const start = Math.max(0, idx - LIKE_EXCERPT_RADIUS);
  const end = Math.min(content.length, idx + needle.length + LIKE_EXCERPT_RADIUS);
  const core = content.slice(start, end);
  return `${start > 0 ? "…" : ""}${core}${end < content.length ? "…" : ""}`;
}

// Escape percent, underscore, and the escape character before adding substring wildcards.
function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `${LIKE_ESCAPE}${ch}`);
}

function ensureDirSync(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  try {
    chmodSync(dir, PRIVATE_DIR_MODE);
  } catch {
    /* best effort — pre-existing dir may already be 0o755 on some hosts */
  }
}

export type SessionSearchIndexPolicy = "enabled" | "enabled-with-recovery" | "inactive" | "paused";

/** Database work uses the refreshed policy when the source supplies one. */
export interface SessionSearchIndexPolicySource {
  readonly getSearchIndexPolicy?: () => SessionSearchIndexPolicy;
  readonly refreshSearchIndexPolicy?: () => Promise<() => SessionSearchIndexPolicy>;
}

const INSERT_SESSION_ROW = `INSERT INTO sessions_fts
  (sessionId, content, timestamp, sessionKind, routineId, projectRoot, title)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;

// Older writers omit the generation even when they reuse the rowid, text and mtime.
const INSERT_VERSIONED_ROW = `INSERT INTO sessions_fts
  (sessionId, content, timestamp, sessionKind, routineId, projectRoot, title, generation)
  VALUES (?, ?, ?, ?, ?, ?, ?, hex(randomblob(16)))`;

function ensureOverrideVersion(db: BetterSqlite3.Database): void {
  const hasVersion = db.prepare("SELECT 1 FROM pragma_table_info('session_search_times') WHERE name = 'rowVersion'");
  if (hasVersion.get()) return;
  db.transaction(() => {
    // Another connection may have upgraded the table while we waited for the write lock.
    if (!hasVersion.get()) db.exec("ALTER TABLE session_search_times ADD COLUMN rowVersion TEXT");
  }).immediate();
}

function insertSessionRow(insert: BetterSqlite3.Statement, input: IndexedSessionInput): void {
  insert.run(input.sessionId, input.content, input.timestamp, input.sessionKind,
    input.routineId ?? "", input.projectRoot ?? "", input.title ?? "");
}

function deleteSessionRows(db: BetterSqlite3.Database, sessionId: string): void {
  db.prepare("DELETE FROM session_search_times WHERE sessionId = ?").run(sessionId);
  db.prepare("DELETE FROM sessions_fts WHERE sessionId = ?").run(sessionId);
}

// Keep each database instance bound to its owning manager's namespace.
export class SessionSearchIndex {
  private readonly dbPath: string;
  private readonly dir: string;
  private db: BetterSqlite3.Database | null = null;
  private versioned = false;
  private openBlocked = false;

  get lastOpenBusy(): boolean {
    return this.openBlocked;
  }

  constructor(aveDir: string) {
    this.dir = join(aveDir, "search");
    this.dbPath = join(this.dir, "index.db");
  }

  getDbPath(): string {
    return this.dbPath;
  }

  // Open synchronously on demand; return false on recoverable failure and keep stored search data private.
  open(options?: { recoverCorruption?: boolean }): boolean {
    this.openBlocked = false;
    if (this.db) return true;
    // Close handles even if setup fails after opening; leaked handles block Windows corruption recovery.
    let db: BetterSqlite3.Database | null = null;
    try {
      ensureDirSync(this.dir);
      const Database = loadSqlite();
      db = new Database(this.dbPath);
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec(
        // Use trigram tokenization to preserve substring matches inside identifiers, URLs, and compound words.
        `CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
          sessionId UNINDEXED,
          content,
          timestamp UNINDEXED,
          sessionKind UNINDEXED,
          routineId UNINDEXED,
          projectRoot UNINDEXED,
          title UNINDEXED,
          generation UNINDEXED,
          tokenize='trigram'
        );
        CREATE TABLE IF NOT EXISTS session_search_times (
          sessionId TEXT PRIMARY KEY,
          modifiedAt TEXT NOT NULL,
          rowVersion TEXT
        );`,
      );
      ensureOverrideVersion(db);
      // Virtual tables cannot add columns in place. Keep healthy older indexes on indexed timestamps.
      this.versioned = !!db.prepare("SELECT 1 FROM pragma_table_info('sessions_fts') WHERE name = 'generation'").get();
      this.db = db;
      try {
        chmodSync(this.dbPath, PRIVATE_FILE_MODE);
      } catch (chmodErr) {
        // Mode-bit failure is non-fatal, but log it because search data may remain readable on POSIX.
        if (process.platform !== "win32") {
          log.debug(
            "chmod 0o600 on index.db failed (file may be world-readable): %s",
            (chmodErr as Error).message,
          );
        }
      }
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      this.openBlocked = /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code ?? "");
      log.warn("open failed: %s", (err as Error).message);
      if (db) {
        try {
          db.close();
        } catch {
        }
      }
      this.db = null;
      // Tests must surface native-load failures; runtime database errors remain recoverable through deletion and rebuild.
      if (IS_TEST_ENV && isNativeLoadFailure(err)) {
        throw new Error(
          `better-sqlite3 native load failed (corrupt prebuild?) — search index cannot open. ` +
            `In CI this usually means the shipped N-API prebuild is missing or corrupt for this platform+arch. ` +
            `Original: ${(err as Error).message}`,
        );
      }
      if (options?.recoverCorruption && isIndexCorruption(err)) {
        this.discard();
        return this.open();
      }
      return false;
    }
  }

  rowCount(options?: { onCorruption: "discard" | "throw" }): number {
    if (!this.db) return -1;
    try {
      const row = this.db.prepare("SELECT COUNT(*) as c FROM sessions_fts").all()[0] as
        | { c: number }
        | undefined;
      return row?.c ?? 0;
    } catch (error) {
      if (options && isIndexCorruption(error)) {
        if (options.onCorruption === "throw") throw error;
        this.discard();
      }
      return -1;
    }
  }

  hasSession(sessionId: string): boolean {
    if (!this.db) return false;
    try {
      // The last projected session is normally the most recently inserted row.
      return this.db.prepare("SELECT 1 FROM sessions_fts WHERE sessionId = ? ORDER BY rowid DESC LIMIT 1").get(sessionId) !== undefined;
    } catch {
      return false;
    }
  }

  // Index maintenance must never block source transcript persistence.
  upsertSession(input: IndexedSessionInput): void {
    this.upsertSessionAdmitted(input);
  }

  deleteSession(sessionId: string): void {
    this.deleteSessionAdmitted(sessionId);
  }

  // Match three-plus code points with escaped trigram FTS, two with escaped LIKE, and reject shorter queries.
  query(rawQuery: string, options: SessionSearchIndexQueryOptions = {}): SessionSearchIndexHit[] {
    if (!this.db) return [];
    const trimmed = rawQuery.trim();
    const cpLen = codePointLength(trimmed);
    if (cpLen < 2) return [];
    try {
      const kind = options.kind ?? "main";
      const limit = options.limit ?? DEFAULT_LIMIT;
      const useLike = cpLen < TRIGRAM_MIN_CODEPOINTS; // exactly 2 code points

      const clauses: string[] = [];
      const params: unknown[] = [];
      let matchedMessageExpr: string;
      if (useLike) {
        clauses.push("lower(content) LIKE lower(?) ESCAPE ?");
        params.push(`%${escapeLikePattern(trimmed)}%`, LIKE_ESCAPE);
        // LIKE returns raw content for the bounded match-centered excerpt because snippet() requires MATCH.
        matchedMessageExpr = "content";
      } else {
        clauses.push("sessions_fts MATCH ?");
        params.push(escapeFtsQuery(trimmed));
        matchedMessageExpr = `snippet(sessions_fts, 1, '', '', '…', ${SNIPPET_TOKENS})`;
      }

      if (kind !== "all") {
        clauses.push("sessionKind = ?");
        params.push(kind);
      }
      if (options.routineId !== undefined) {
        clauses.push("routineId = ?");
        params.push(options.routineId);
      }
      if (options.projectRoot !== undefined) {
        if (options.includeUnscoped === true) {
          clauses.push("(projectRoot = ? OR projectRoot = ?)");
          params.push(options.projectRoot, "");
        } else {
          clauses.push("projectRoot = ?");
          params.push(options.projectRoot);
        }
      }
      const timestamp = this.versioned
        ? `COALESCE((SELECT modifiedAt FROM session_search_times
                     WHERE sessionId = sessions_fts.sessionId AND rowVersion = sessions_fts.generation), timestamp)`
        : "timestamp";
      const sql = `
        SELECT sessionId, title, ${timestamp} AS timestamp, sessionKind,
               ${matchedMessageExpr} as matchedMessage
        FROM sessions_fts
        WHERE ${clauses.join(" AND ")}
        LIMIT ?
      `;
      params.push(limit);
      const rows = this.db.prepare(sql).all(...params) as Array<{
        sessionId: string;
        title: string;
        timestamp: string;
        sessionKind: SessionKind;
        matchedMessage: string;
      }>;
      return rows.map((row) => ({
        sessionId: row.sessionId,
        ...(row.title ? { title: row.title } : {}),
        matchedMessage: useLike
          ? excerptAroundMatch(row.matchedMessage, trimmed)
          : row.matchedMessage,
        timestamp: row.timestamp,
        sessionKind: row.sessionKind,
      }));
    } catch (err) {
      log.warn("query failed: %s", (err as Error).message);
      return [];
    }
  }

  close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
    }
    this.db = null;
  }

  // Delete corrupt storage so the next open creates a clean database.
  static async deleteFile(dbPath: string): Promise<void> {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await fsPromises.unlink(`${dbPath}${suffix}`);
      } catch {
      }
    }
  }

  writeRebuiltSessions(inputs: () => Iterable<IndexedSessionInput>): void {
    try {
      this.replaceRows(inputs());
    } catch (error) {
      if (!isIndexCorruption(error)) throw error;
      // A damaged shadow table can survive setup and fail only inside the transaction.
      // After rollback, reopen once and replay the transcripts from the beginning.
      this.discard();
      if (!this.open()) throw error;
      this.replaceRows(inputs());
    }
  }

  private replaceRows(inputs: Iterable<IndexedSessionInput>): void {
    const db = this.db;
    if (!db) throw new Error("search index must be open for rebuild");
    db.transaction(() => {
      db.exec("DELETE FROM sessions_fts; DELETE FROM session_search_times");
      const insert = db.prepare(this.versioned ? INSERT_VERSIONED_ROW : INSERT_SESSION_ROW);
      let expectedRows = 0;
      for (const input of inputs) {
        insertSessionRow(insert, input);
        expectedRows += 1;
      }
      const actualRows = this.rowCount({ onCorruption: "throw" });
      if (actualRows !== expectedRows) {
        throw new Error(`search index row count mismatch (expected ${expectedRows}, got ${actualRows})`);
      }
    })();
  }

  upsertSessionAdmitted(input: IndexedSessionInput): boolean {
    const db = this.db;
    if (!db) return false;
    try {
      db.transaction(() => {
        // Replacing a row moves it to the end of both result scans, before LIMIT. Only the last
        // row can stay in place. Even an UNINDEXED column update would retokenize the content.
        const unchanged = this.versioned && db.prepare(`
          SELECT generation FROM sessions_fts
          WHERE rowid = (SELECT rowid FROM sessions_fts ORDER BY rowid DESC LIMIT 1)
            AND generation IS NOT NULL
            AND sessionId = ? AND sessionKind = ? AND routineId = ? AND projectRoot = ? AND title = ?
            AND content = ?
            AND NOT EXISTS (
              SELECT 1 FROM sessions_fts AS older
              WHERE older.rowid < sessions_fts.rowid AND older.sessionId = sessions_fts.sessionId
            )
        `).get(input.sessionId, input.sessionKind, input.routineId ?? "", input.projectRoot ?? "", input.title ?? "", input.content) as
          { generation: string } | undefined;
        if (unchanged) {
          db.prepare("INSERT OR REPLACE INTO session_search_times (sessionId, modifiedAt, rowVersion) VALUES (?, ?, ?)")
            .run(input.sessionId, input.timestamp, unchanged.generation);
          return;
        }
        deleteSessionRows(db, input.sessionId);
        insertSessionRow(db.prepare(this.versioned ? INSERT_VERSIONED_ROW : INSERT_SESSION_ROW), input);
      }).immediate();
      return true;
    } catch (err) {
      log.warn("upsertSession failed for %s: %s", input.sessionId, (err as Error).message);
      return false;
    }
  }

  deleteSessionAdmitted(sessionId: string): boolean {
    const db = this.db;
    if (!db) return false;
    try {
      db.transaction(() => deleteSessionRows(db, sessionId))();
      return true;
    } catch (err) {
      log.warn("deleteSession failed for %s: %s", sessionId, (err as Error).message);
      return false;
    }
  }

  discard(): void {
    this.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        unlinkSync(`${this.dbPath}${suffix}`);
      } catch (error) {
        if (!isMissingPathError(error)) throw error;
      }
    }
  }
}
