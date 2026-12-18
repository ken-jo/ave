import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { SessionSearchIndex, type IndexedSessionInput } from "../session-search-index.js";

const Database = createRequire(import.meta.url)("better-sqlite3") as typeof import("better-sqlite3");
const alpha: IndexedSessionInput = { sessionId: "alpha", content: "original searchable text", timestamp: "", sessionKind: "main" };
let root: string;
let index: SessionSearchIndex;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ave-search-index-"));
  index = new SessionSearchIndex(root);
  expect(index.open()).toBe(true);
});

afterEach(async () => {
  index.close();
  await cleanupTmpDir(root);
});

it.each(["delete", "upsert"])("repairs stale row IDs during %s", (operation) => {
  expect(index.upsertSessionAdmitted(alpha)).toBe(true);
  const legacy = new Database(index.getDbPath());
  try {
    legacy.exec(`DELETE FROM sessions_fts WHERE sessionId = 'alpha';
      INSERT INTO sessions_fts(rowid, sessionId, content, sessionKind) VALUES
        (1, 'beta', 'other searchable text', 'main'),
        (2, 'alpha', 'legacy searchable text', 'main')`);
    if (operation === "delete") {
      expect(index.deleteSessionAdmitted(alpha.sessionId)).toBe(true);
    } else {
      expect(index.upsertSessionAdmitted(alpha)).toBe(true);
      expect(index.query("original searchable").map((hit) => hit.sessionId)).toEqual(["alpha"]);
    }
    expect(index.query("other searchable").map((hit) => hit.sessionId)).toEqual(["beta"]);
    expect(index.query("legacy searchable")).toEqual([]);
  } finally {
    legacy.close();
  }
});

it("closes search handles from every open namespace", () => {
  const isolated = new SessionSearchIndex(join(root, "isolated"));
  try {
    expect(isolated.open()).toBe(true);
    expect(index.rowCount()).toBe(0);
    expect(isolated.rowCount()).toBe(0);
    SessionSearchIndex.closeAll();
    expect(index.rowCount()).toBe(-1);
    expect(isolated.rowCount()).toBe(-1);
  } finally {
    isolated.close();
  }
});

it("closes a failed mutation handle so the next operation reopens it", () => {
  const legacy = new Database(index.getDbPath());
  try {
    legacy.exec(`CREATE TRIGGER reject_projection BEFORE INSERT ON session_search_rows
      BEGIN SELECT RAISE(ABORT, 'projection failed'); END`);
    expect(index.upsertSessionAdmitted(alpha)).toBe(false);
    expect(index.rowCount()).toBe(-1);
    legacy.exec("DROP TRIGGER reject_projection");
    expect(index.open()).toBe(true);
    expect(index.upsertSessionAdmitted(alpha)).toBe(true);
  } finally {
    legacy.close();
  }
});
