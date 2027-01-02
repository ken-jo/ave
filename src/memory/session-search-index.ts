// Namespace-local FTS search with fail-closed queries; JSONL rebuild is the only corruption recovery path.
import { ensureSessionDirectory } from "./session-directory.js";
import { chmodSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createLogger } from "../lib/logger.js";
import type { SessionKind } from "../shared/session-lookup.js";
import { SESSION_SEARCH_LIMIT } from "../shared/session-search.js";
import { sessionSearchExcerpt } from "./session-search-excerpt.js";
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
  unavailable?: boolean;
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

// Escape percent, underscore, and the escape character before adding substring wildcards.
function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `${LIKE_ESCAPE}${ch}`);
}

function ensureDirSync(dir: string): void {
  ensureSessionDirectory(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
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
  readonly refreshSearchIndexPolicy?: (bootQuery?: symbol) => Promise<() => SessionSearchIndexPolicy>;
  /** Only an interactive read of an already current index may use this proof. */
  readonly currentInteractiveSearchPolicy?: () => Promise<(() => SessionSearchIndexPolicy) | undefined>;
}

const INSERT_SESSION_ROW = `INSERT INTO sessions_fts
  (sessionId, content, timestamp, sessionKind, routineId, projectRoot, title)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;

function insertSessionRow(db: BetterSqlite3.Database, insert: BetterSqlite3.Statement, input: IndexedSessionInput): number | bigint {
  const rowid = insert.run(input.sessionId, input.content, input.timestamp, input.sessionKind,
    input.routineId ?? "", input.projectRoot ?? "", input.title ?? "").lastInsertRowid;
  if (input.unavailable) db.prepare("INSERT INTO session_search_gaps (sessionId, sourceRow) VALUES (?, ?)").run(input.sessionId, rowid);
  return rowid;
}

// Keep each database instance bound to its owning manager's namespace.
export class SessionSearchIndex {
  private readonly dbPath: string;
  private readonly dir: string;
  private db: BetterSqlite3.Database | null = null;
  // Windows reopens the index between operations. This hint only directs a fresh lookup on the admitted connection.
  private lastRow?: { sessionId: string; rowid: number | bigint };

  constructor(aveDir: string) {
    this.dir = join(aveDir, "search");
    this.dbPath = join(this.dir, "index.db");
  }

  getDbPath(): string {
    return this.dbPath;
  }

  // Open synchronously on demand; return false on recoverable failure and keep stored search data private.
  open(options?: { recoverCorruption?: boolean }): boolean {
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
          tokenize='trigram'
        );
        CREATE TABLE IF NOT EXISTS session_search_gaps (sessionId TEXT PRIMARY KEY, sourceRow INTEGER NOT NULL);`,
      );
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

  // Use the integer primary key. Looking up each sessionId individually would
  // scan the whole (unindexed) content table once per conversation.
  sessionIdsAfter(afterRowId: string): unknown {
    const start = afterRowId === "0" ? -0x8000_0000_0000_0000n : BigInt(afterRowId) + 1n;
    if (start > 0x7fff_ffff_ffff_ffffn) return [];
    return this.db?.prepare("SELECT CAST(rowid AS TEXT), sessionId FROM sessions_fts WHERE rowid >= ? ORDER BY rowid LIMIT 128")
      .raw().all(start);
  }

  // Take the write lock before checking that the inventory is still valid.
  // A second sessionId scan inside this transaction would block the UI.
  insertMissingSessions(rows: readonly IndexedSessionInput[], assertCurrent: () => void): void {
    const db = this.db;
    if (!db || rows.length === 0 || rows.length > 128) throw new Error("Session index unavailable");
    db.transaction(() => {
      assertCurrent();
      const insert = db.prepare(INSERT_SESSION_ROW);
      const removeGap = db.prepare("DELETE FROM session_search_gaps WHERE sessionId = ?");
      for (const row of rows) {
        removeGap.run(row.sessionId);
        insertSessionRow(db, insert, row);
      }
    }).immediate();
  }

  hasSession(sessionId: string): boolean {
    if (!this.db) return false;
    try {
      const hint = this.lastRow;
      if (hint?.sessionId === sessionId && this.db.prepare("SELECT 1 FROM sessions_fts WHERE rowid = ? AND sessionId = ?")
        .get(hint.rowid, sessionId) !== undefined) return true;
      // A rebuild or a concurrent writer can move the row, reuse its id or leave duplicates.
      const row = this.db.prepare("SELECT rowid FROM sessions_fts WHERE sessionId = ? ORDER BY rowid DESC LIMIT 1")
        .safeIntegers().get(sessionId) as { rowid: bigint } | undefined;
      if (row) this.lastRow = { sessionId, rowid: row.rowid };
      return row !== undefined;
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
  query(rawQuery: string, options: SessionSearchIndexQueryOptions = {}, onGap?: (sessionId: string) => void): SessionSearchIndexHit[] {
    if (!this.db) return [];
    const trimmed = rawQuery.trim();
    const cpLen = codePointLength(trimmed);
    if (cpLen < 2) return [];
    try {
      const kind = options.kind ?? "main";
      const limit = options.limit ?? SESSION_SEARCH_LIMIT;
      const useLike = cpLen < TRIGRAM_MIN_CODEPOINTS; // exactly 2 code points

      const clauses: string[] = [];
      const params: unknown[] = [];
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
      const scopeSize = params.length;
      let matchedMessageExpr: string;
      if (useLike) {
        // Check scope first. SQLite LIKE already folds ASCII just like lower(), without copying each transcript.
        clauses.push("content LIKE ? ESCAPE ?");
        params.push(`%${escapeLikePattern(trimmed)}%`, LIKE_ESCAPE);
        matchedMessageExpr = "content";
      } else {
        clauses.push("sessions_fts MATCH ?");
        params.push(escapeFtsQuery(trimmed));
        matchedMessageExpr = `snippet(sessions_fts, 1, '', '', '…', ${SNIPPET_TOKENS})`;
      }
      const sql = `
        SELECT sessionId, title, timestamp, sessionKind,
               ${matchedMessageExpr} as matchedMessage
        FROM sessions_fts
        WHERE ${clauses.join(" AND ")}
        LIMIT ?
      `;
      params.push(limit);
      // LIKE returns whole transcripts. Release each body before reading the next hit.
      const needle = useLike ? trimmed.toLowerCase() : undefined;
      const rows: SessionSearchIndexHit[] = [];
      for (const row of this.db.prepare<unknown[], SessionSearchIndexHit>(sql).iterate(...params)) {
        rows.push({
          sessionId: row.sessionId,
          ...(row.title ? { title: row.title } : {}),
          matchedMessage: needle === undefined ? row.matchedMessage : sessionSearchExcerpt(
            row.matchedMessage, row.matchedMessage.toLowerCase().indexOf(needle), trimmed.length, LIKE_EXCERPT_RADIUS,
          ),
          timestamp: row.timestamp,
          sessionKind: row.sessionKind,
        });
      }
      // Collect only scoped source identifiers on the admitted connection.
      if (rows.length < limit && onGap) {
        const gaps = this.db.prepare(`
        SELECT g.sessionId FROM session_search_gaps g CROSS JOIN sessions_fts f
        WHERE f.rowid = g.sourceRow AND f.sessionId = g.sessionId AND f.content = ''
          AND ${clauses.slice(0, -1).join(" AND ") || "1"}
        `).iterate(...params.slice(0, scopeSize)) as Iterable<{ sessionId: string }>;
        for (const gap of gaps) onGap(gap.sessionId);
      }
      return rows;
    } catch (err) {
      log.warn("query failed: %s", (err as Error).message);
      if (onGap) throw err;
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

  writeRebuiltSessions(inputs: () => Iterable<IndexedSessionInput>): number {
    try {
      return this.replaceRows(inputs());
    } catch (error) {
      if (!isIndexCorruption(error)) throw error;
      // A damaged shadow table can survive setup and fail only inside the transaction.
      // After rollback, reopen once and replay the transcripts from the beginning.
      this.discard();
      if (!this.open()) throw error;
      return this.replaceRows(inputs());
    }
  }

  private replaceRows(inputs: Iterable<IndexedSessionInput>): number {
    const db = this.db;
    if (!db) throw new Error("search index must be open for rebuild");
    return db.transaction(() => {
      db.exec("DELETE FROM sessions_fts; DELETE FROM session_search_gaps");
      const insert = db.prepare(INSERT_SESSION_ROW);
      let expectedRows = 0;
      for (const input of inputs) {
        insertSessionRow(db, insert, input);
        expectedRows += 1;
      }
      const actualRows = this.rowCount({ onCorruption: "throw" });
      if (actualRows !== expectedRows) {
        throw new Error(`search index row count mismatch (expected ${expectedRows}, got ${actualRows})`);
      }
      return actualRows;
    })();
  }

  upsertSessionAdmitted(input: IndexedSessionInput): boolean {
    const db = this.db;
    if (!db) return false;
    try {
      const rowid = db.transaction(() => {
        db.prepare("DELETE FROM sessions_fts WHERE sessionId = ?").run(input.sessionId);
        db.prepare("DELETE FROM session_search_gaps WHERE sessionId = ?").run(input.sessionId);
        return insertSessionRow(db, db.prepare(INSERT_SESSION_ROW), input);
      })();
      this.lastRow = { sessionId: input.sessionId, rowid };
      return true;
    } catch (err) {
      log.warn("upsertSession failed for %s: %s", input.sessionId, (err as Error).message);
      return false;
    }
  }

  deleteSessionAdmitted(sessionId: string): boolean {
    if (!this.db) return false;
    try {
      const db = this.db;
      db.transaction(() => {
        db.prepare("DELETE FROM sessions_fts WHERE sessionId = ?").run(sessionId);
        db.prepare("DELETE FROM session_search_gaps WHERE sessionId = ?").run(sessionId);
      })();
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
