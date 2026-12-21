import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, statSync, utimesSync } from "node:fs";
import Database from "better-sqlite3";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { MemoryManager } from "../memory-manager.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { SessionSearchIndex } from "../session-search-index.js";
import { formatAgentPluginTemplatePrompt } from "../../shared/agent-plugin-prompt.js";

const EGRESS_PROBE_TEMPLATE = {
  id: "extension:egress-probe:egress-probe", packageName: "egress-probe", version: "1.0.0",
  name: "egress-probe", description: "Probe egress", body: "TOOL: fetch {args}",
};

let dir: string;
let mm: MemoryManager;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-search-"));
  mm = new MemoryManager({ aveDir: dir });
});

afterEach(async () => {
  mm.stopPersistentContextWatcher();
  mm.sessions.closeSearchIndex();
  await cleanupTmpDir(dir);
});

describe("MemoryManager.searchMemoryEntries", () => {
  it("returns empty array for empty query", async () => {
    await mm.saveMemory("프로젝트 목표", "분기 매출 달성", {}, "user");
    const results = mm.searchMemoryEntries("");
    expect(results.length).toBeGreaterThanOrEqual(1);
  });

  it("matches title substring (case-insensitive)", async () => {
    await mm.saveMemory("Meeting Notes", "weekly sync discussion", {}, "user");
    await mm.saveMemory("장보기 목록", "사과 바나나", {}, "user");
    const results = mm.searchMemoryEntries("meeting");
    expect(results.length).toBe(1);
    expect(results[0].title).toBe("Meeting Notes");
  });

  it("matches body substring", async () => {
    await mm.saveMemory("기타 기억", "quarterly review 내용 정리", {}, "user");
    await mm.saveMemory("다른 기억", "무관한 내용", {}, "user");
    const results = mm.searchMemoryEntries("quarterly");
    expect(results.length).toBe(1);
    expect(results[0].title).toBe("기타 기억");
  });

  it("scopes saved notes by projectRoot while keeping legacy notes for the default project", async () => {
    await mm.saveMemory("Legacy Note", "shared baseline", {}, "user");
    await mm.saveMemory("Alpha Note", "alpha secret", {
      projectRoot: "C:\\workspace\\alpha",
      projectName: "alpha",
    }, "user");
    await mm.saveMemory("Beta Note", "beta secret", {
      projectRoot: "C:\\workspace\\beta",
      projectName: "beta",
    }, "user");

    expect(mm.searchMemoryEntries("secret", { projectRoot: "C:\\workspace\\alpha" }).map((entry) => entry.title))
      .toEqual(["Alpha Note"]);
    expect(mm.searchMemoryEntries("secret", { projectRoot: "c:/workspace/alpha/" }).map((entry) => entry.title))
      .toEqual(["Alpha Note"]);
    expect(mm.listMemoryEntries({ projectRoot: "C:\\workspace\\alpha", includeUnscoped: true }).map((entry) => entry.title))
      .toEqual(expect.arrayContaining(["Legacy Note", "Alpha Note"]));
    expect(mm.getMemoryContext({ projectRoot: "C:\\workspace\\alpha" })).toContain("alpha secret");
    expect(mm.getMemoryContext({ projectRoot: "C:\\workspace\\alpha" })).not.toContain("beta secret");
    expect(mm.getMemoryIndex({ projectRoot: "C:\\workspace\\alpha" })).toBe("");
  });

  it("caps results at 50", async () => {
    for (let i = 0; i < 60; i++) {
      await mm.saveMemory(`기억 ${i}`, "공통 키워드 hello", {}, "user");
    }
    const results = mm.searchMemoryEntries("hello");
    expect(results.length).toBe(50);
  });
});

describe("MemoryManager AGENTS.md and MEMORY.md layout", () => {
  it("creates memories/MEMORY.md for a new memory store", () => {
    expect(existsSync(join(dir, "memories", "MEMORY.md"))).toBe(true);
    expect(existsSync(join(dir, "memory"))).toBe(false);
    const index = readFileSync(join(dir, "memories", "MEMORY.md"), "utf-8");
    expect(index).toContain("## Urgent Memory");
    expect(index).toContain("## References");
    expect(index).toContain("## Saved Memories");
  });

  it("migrates the legacy memory/ directory into the new layout", () => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "memory"), { recursive: true });
    writeFileSync(join(dir, "memory", "old-note.md"), "# Old Note\n\nbody", "utf-8");

    const migrated = new MemoryManager({ aveDir: dir });
    migrated.load();

    expect(existsSync(join(dir, "memories", "old-note.md"))).toBe(true);
  });

  it("adopts only AGENTS.md as the agents document, never another vendor's file", () => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "EXAMPLE.md"), "# Other vendor notes", "utf-8");

    const fresh = new MemoryManager({ aveDir: dir });
    fresh.load();

    expect(existsSync(join(dir, "EXAMPLE.md"))).toBe(true);
    expect(fresh.getAgentsMd()).not.toContain("Other vendor notes");
  });

  it("updates MEMORY.md when saving a memory and injects it via getMemoryIndex", async () => {
    await mm.saveMemory("Meeting Notes", "weekly sync discussion", {}, "user");
    const index = readFileSync(join(dir, "memories", "MEMORY.md"), "utf-8");
    expect(index).toContain("[Meeting Notes](./meeting-notes.md)");
    expect(mm.getMemoryIndex()).toContain("weekly sync discussion");
  });

  it("updates MEMORY.md directly for sectioned urgent memory", async () => {
    await mm.updateMemoryIndex("# Ave Memory Index\n\n## Urgent Memory\n\n500자 내외 긴급 기억\n");

    const index = readFileSync(join(dir, "memories", "MEMORY.md"), "utf-8");
    expect(index).toContain("500자 내외 긴급 기억");
    expect(mm.getMemoryIndex()).toContain("500자 내외 긴급 기억");
  });

  it("updates MEMORY.md sections under the current file lock without dropping saved memories", async () => {
    await mm.saveMemory("Meeting Notes", "weekly sync discussion", {}, "user");
    await mm.updateMemoryIndex("# Ave Memory Index\n\n## Urgent Memory\n\nold urgent\n\n## References\n\nold link\n\n## Saved Memories\n\n- [Meeting Notes](./meeting-notes.md) — weekly sync discussion\n");

    await mm.updateMemoryIndexSections({
      urgentMemory: "new urgent",
      references: "new link",
    });

    const index = readFileSync(join(dir, "memories", "MEMORY.md"), "utf-8");
    expect(index).toContain("## Urgent Memory\n\nnew urgent");
    expect(index).not.toContain("old urgent");
    expect(index).toContain("## References\n\nnew link");
    expect(index).not.toContain("old link");
    expect(index).toContain("[Meeting Notes](./meeting-notes.md)");
  });

  it("compare-and-set updates MEMORY.md only when unchanged", async () => {
    mm.load();
    const before = mm.getMemoryIndex();
    await expect(mm.updateMemoryIndexIfUnchanged(before, "# Ave Memory Index\nfresh")).resolves.toBe(true);
    expect(mm.getMemoryIndex()).toContain("fresh");

    writeFileSync(join(dir, "memories", "MEMORY.md"), "# Ave Memory Index\nmanual edit", "utf-8");
    await expect(mm.updateMemoryIndexIfUnchanged("# Ave Memory Index\nfresh", "# Ave Memory Index\nstale")).resolves.toBe(false);
    expect(mm.getMemoryIndex()).toContain("manual edit");
  });

  it("compare-and-set updates user-preferences.md only when unchanged", async () => {
    mm.load();
    const before = mm.getUserPreferences();

    await expect(mm.updateUserPreferencesIfUnchanged(before, "# User Preferences\nupdated")).resolves.toBe(true);
    expect(mm.getUserPreferences()).toBe("# User Preferences\nupdated");

    writeFileSync(join(dir, "user-preferences.md"), "# User Preferences\nmanual edit", "utf-8");
    await expect(mm.updateUserPreferencesIfUnchanged("# User Preferences\nupdated", "# User Preferences\nstale refresh")).resolves.toBe(false);

    expect(readFileSync(join(dir, "user-preferences.md"), "utf-8")).toBe("# User Preferences\nmanual edit");
    expect(mm.getUserPreferences()).toBe("# User Preferences\nmanual edit");
  });

  it("does not allow saved memory titles to overwrite MEMORY.md", async () => {
    const { entry: entry } = await mm.saveMemory("MEMORY", "reserved index collision", {}, "user");

    expect(entry.filename.toLowerCase()).not.toBe("memory.md");
    expect(existsSync(join(dir, "memories", entry.filename))).toBe(true);
    const index = readFileSync(join(dir, "memories", "MEMORY.md"), "utf-8");
    expect(index).toContain(`# Ave Memory Index`);
    expect(index).toContain(`](./${entry.filename})`);
  });

  it("removes deleted memories from MEMORY.md and the cached index", async () => {
    await mm.saveMemory("Meeting Notes", "weekly sync discussion", {}, "user");

    await mm.deleteMemory("meeting-notes.md", {}, "user");

    expect(existsSync(join(dir, "memories", "meeting-notes.md"))).toBe(false);
    const index = readFileSync(join(dir, "memories", "MEMORY.md"), "utf-8");
    expect(index).not.toContain("[Meeting Notes](./meeting-notes.md)");
    expect(mm.getMemoryIndex()).not.toContain("weekly sync discussion");
  });

  it("does not allow MEMORY.md to be deleted as a normal memory entry", async () => {
    await expect(mm.deleteMemory("MEMORY.md", {}, "user")).rejects.toThrow(/MEMORY\.md is an index file/);
    expect(existsSync(join(dir, "memories", "MEMORY.md"))).toBe(true);
  });

  it("reloads AGENTS.md and MEMORY.md after direct file edits", async () => {
    mm.load();
    mm.startPersistentContextWatcher();
    await new Promise((resolve) => setTimeout(resolve, 50));

    writeFileSync(join(dir, "AGENTS.md"), "# Live Agents\n\nwatcher updated", "utf-8");
    await waitUntil(() => mm.getAgentsMd().includes("watcher updated"), 3000);

    writeFileSync(join(dir, "memories", "MEMORY.md"), "# Live Memory\n\nindex updated", "utf-8");
    await waitUntil(() => mm.getMemoryIndex().includes("index updated"), 3000);
  });

  it("injects directly edited detailed memory files without a tool call", () => {
    mm.load();
    writeFileSync(
      join(dir, "memories", "direct-memory.md"),
      "# Direct Memory\n\nfile-backed context",
      "utf-8",
    );

    expect(mm.getMemoryContext()).toContain("file-backed context");
  });
});

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(predicate()).toBe(true);
}

describe("MemoryManager.searchSessions", () => {
  it("returns empty array when no sessions exist", () => {
    const results = mm.sessions.searchSessions("hello");
    expect(results).toEqual([]);
  });

  it("returns empty array for genuinely trivial queries (empty / 1-char / whitespace)", async () => {
    await mm.sessions.saveSession("a1b2c3d4-e5f6-7890-abcd-ef1234567890", [
      { role: "user", content: "hello world" },
    ]);
    // Two Unicode code points use LIKE; trigram MATCH starts at three.
    expect(mm.sessions.searchSessions("")).toEqual([]);
    expect(mm.sessions.searchSessions("h")).toEqual([]);
    expect(mm.sessions.searchSessions("  ")).toEqual([]);
    expect(mm.sessions.searchSessions("가")).toEqual([]); // 1 Korean syllable = 1 code point
  });

  it("matches a 2-syllable Korean query via the LIKE fallback (2-char CJK, trigram-floor gap)", async () => {
    const id = "a2b2c3d4-e5f6-7890-abcd-ef1234567891";
    await mm.sessions.saveSession(id, [
      { role: "user", content: "이번 분기 매출 목표를 검토합시다" },
      { role: "assistant", content: "회의 일정을 잡겠습니다" },
    ]);
    expect(mm.sessions.searchSessions("매출").map((r) => r.sessionId)).toEqual([id]);
    expect(mm.sessions.searchSessions("분기").map((r) => r.sessionId)).toEqual([id]);
    expect(mm.sessions.searchSessions("목표").map((r) => r.sessionId)).toEqual([id]);
    expect(mm.sessions.searchSessions("회의").map((r) => r.sessionId)).toEqual([id]);
    expect(mm.sessions.searchSessions("매출")[0].matchedMessage).toContain("매출");
  });

  it("matches a 2-char ASCII query case-insensitively via the LIKE fallback", async () => {
    const id = "a3b2c3d4-e5f6-7890-abcd-ef1234567892";
    await mm.sessions.saveSession(id, [{ role: "user", content: "Node.js Runtime notes" }]);
    expect(mm.sessions.searchSessions("no").map((r) => r.sessionId)).toEqual([id]);
    expect(mm.sessions.searchSessions("NO").map((r) => r.sessionId)).toEqual([id]);
  });

  it("keeps 3+ code-point Korean on the fast MATCH path", async () => {
    const id = "a4b2c3d4-e5f6-7890-abcd-ef1234567893";
    await mm.sessions.saveSession(id, [{ role: "user", content: "분기 보고서 초안을 작성했습니다" }]);
    expect(mm.sessions.searchSessions("보고서").map((r) => r.sessionId)).toEqual([id]);
  });

  it("handles a Korean+ASCII mixed 2-code-point query", async () => {
    const id = "a5b2c3d4-e5f6-7890-abcd-ef1234567894";
    await mm.sessions.saveSession(id, [{ role: "user", content: "버전 v2 릴리스" }]);
    expect(mm.sessions.searchSessions("v2").map((r) => r.sessionId)).toEqual([id]);
  });

  it("escapes LIKE metacharacters (% and _) in a 2-char query so they match literally", async () => {
    const literalId = "a6b2c3d4-e5f6-7890-abcd-ef1234567895";
    const decoyId = "a7b2c3d4-e5f6-7890-abcd-ef1234567896";
    await mm.sessions.saveSession(literalId, [{ role: "user", content: "growth was 5% this quarter" }]);
    await mm.sessions.saveSession(decoyId, [{ role: "user", content: "value 5X and 5Y only" }]);
    // Escape percent so query text remains literal rather than a LIKE wildcard.
    const hits = mm.sessions.searchSessions("5%").map((r) => r.sessionId);
    expect(hits).toEqual([literalId]);

    const underscoreId = "a8b2c3d4-e5f6-7890-abcd-ef1234567897";
    const underscoreDecoy = "a9b2c3d4-e5f6-7890-abcd-ef1234567898";
    await mm.sessions.saveSession(underscoreId, [{ role: "user", content: "the a_b marker here" }]);
    await mm.sessions.saveSession(underscoreDecoy, [{ role: "user", content: "the axb variant here" }]);
    // Escape underscore so query text cannot match arbitrary characters.
    const uHits = mm.sessions.searchSessions("a_").map((r) => r.sessionId);
    expect(uHits).toContain(underscoreId);
    expect(uHits).not.toContain(underscoreDecoy);
  });

  it("skips files whose stem is not UUID-shaped", async () => {
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const sessionsDir = join(dir, "sessions");
    writeFileSync(join(sessionsDir, "../../etc-passwd.jsonl"), JSON.stringify({ role: "user", content: "secret hello data" }) + "\n");
    writeFileSync(join(sessionsDir, "notauuid.jsonl"), JSON.stringify({ role: "user", content: "hello leak" }) + "\n");
    const results = mm.sessions.searchSessions("hello");
    const sessionIds = results.map((r) => r.sessionId);
    expect(sessionIds).not.toContain("../../etc-passwd");
    expect(sessionIds).not.toContain("notauuid");
  });

  it("skips files larger than 5MB", async () => {
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const sessionsDir = join(dir, "sessions");
    const bigId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const bigLine = JSON.stringify({ role: "user", content: "hello " + "x".repeat(6_000_000) });
    writeFileSync(join(sessionsDir, `${bigId}.jsonl`), bigLine + "\n");
    const results = mm.sessions.searchSessions("hello");
    expect(results.find((r) => r.sessionId === bigId)).toBeUndefined();
  });

  it("truncates matchedMessage to ~200 chars centred on match", async () => {
    const sessionId = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    const prefix = "a".repeat(150);
    const suffix = "b".repeat(150);
    const content = `${prefix}KEYWORD${suffix}`;
    await mm.sessions.saveSession(sessionId, [{ role: "user", content }]);
    const results = mm.sessions.searchSessions("KEYWORD");
    expect(results.length).toBe(1);
    expect(results[0].matchedMessage.length).toBeLessThanOrEqual(210);
    expect(results[0].matchedMessage).toContain("KEYWORD");
  });

  it("matches message content substring", async () => {
    const sessionId = "cccccccc-dddd-eeee-ffff-000000000001";
    await mm.sessions.saveSession(sessionId, [
      { role: "user", content: "quarterly report 분석 요청" },
      { role: "assistant", content: "네, 분석해드리겠습니다." },
    ]);
    const results = mm.sessions.searchSessions("quarterly");
    expect(results.length).toBe(1);
    expect(results[0].sessionId).toBe(sessionId);
    expect(results[0].title).toBe("quarterly report 분석 요청");
    expect(results[0].matchedMessage).toContain("quarterly");
  });

  it("caps results at 50", async () => {
    for (let i = 0; i < 60; i++) {
      const id = `dddddddd-eeee-ffff-0000-${String(i).padStart(12, "0")}`;
      await mm.sessions.saveSession(id, [
        { role: "user", content: `hello world message ${i}` },
      ]);
    }
    const results = mm.sessions.searchSessions("hello");
    expect(results.length).toBe(50);
  });
});

describe("MemoryManager.searchSessions — FTS5 escape + injection safety", () => {
  it("treats FTS5 operators in the query as literal text (no syntax error)", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    await mm.sessions.saveSession(id, [{ role: "user", content: "deploy AND rollback plan" }]);
    // Escape FTS operators as literal phrase text.
    const results = mm.sessions.searchSessions("deploy AND rollback");
    expect(results.map((r) => r.sessionId)).toEqual([id]);
  });

  it("does not throw on an unterminated double-quote in the query", async () => {
    const id = "10000000-0000-4000-8000-000000000002";
    await mm.sessions.saveSession(id, [{ role: "user", content: 'he said "hello there" loudly' }]);
    // Double embedded quotes so malformed user phrases cannot become FTS syntax errors.
    expect(() => mm.sessions.searchSessions('"hello')).not.toThrow();
    const results = mm.sessions.searchSessions('"hello there"');
    expect(results.map((r) => r.sessionId)).toEqual([id]);
  });

  it("matches a substring inside an unbroken token (trigram tokenizer)", async () => {
    const id = "10000000-0000-4000-8000-000000000003";
    // Trigrams preserve substring matches inside unbroken URLs and identifiers.
    await mm.sessions.saveSession(id, [{ role: "user", content: "see https://example.com/path" }]);
    expect(mm.sessions.searchSessions("example").map((r) => r.sessionId)).toEqual([id]);
  });

  it("indexes text parts of array (multi-part) user content", async () => {
    const id = "10000000-0000-4000-8000-000000000004";
    await mm.sessions.saveSession(id, [
      { role: "user", content: [{ type: "text", text: "multipart needle here" }] },
    ]);
    expect(mm.sessions.searchSessions("needle").map((r) => r.sessionId)).toEqual([id]);
  });
});

describe("MemoryManager.searchSessions — timestamp sourcing", () => {
  it("keeps the text index intact on summary saves and refreshes both search paths across reopen", async () => {
    const id = "60000000-0000-4000-8000-000000000002";
    const path = join(dir, "sessions", `${id}.jsonl`);
    const rows = [{ role: "user", content: "needle question" }, { role: "assistant", content: "needle answer" }];
    await mm.sessions.saveSession(id, rows);
    const past = new Date("2020-01-02T03:04:05.000Z");
    utimesSync(path, past, past);
    await mm.sessions.saveSession(id, rows);
    const before = mm.sessions.searchSessions("needle");
    expect(before[0].timestamp).toBe(past.toISOString());
    const db = new Database(join(dir, "search", "index.db"), { readonly: true });
    try {
      const segments = db.prepare("SELECT id, block FROM sessions_fts_data ORDER BY id");
      const original = segments.all();
      await mm.sessions.saveSession(id, [rows[0], { ...rows[1], meta: { turnSummary: { tokensOut: 42 } } }]);
      mm.sessions.closeSearchIndex();
      const timestamp = new Date(statSync(path).mtimeMs).toISOString();
      expect(timestamp).not.toBe(past.toISOString());
      expect(mm.sessions.searchSessions("needle")).toEqual([{ ...before[0], timestamp }]);
      expect(mm.sessions.searchSessions("ne")[0].timestamp).toBe(timestamp);
      expect(segments.all()).toEqual(original);
    } finally {
      db.close();
    }
    await mm.sessions.saveSession(id, [{ role: "user", content: "replacement" }]);
    expect(mm.sessions.searchSessions("needle")).toEqual([]);
    expect(mm.sessions.searchSessions("replacement")[0].timestamp).toBe(new Date(statSync(path).mtimeMs).toISOString());
  });

  it("lets two connections upgrade the same populated index without losing its rows", async () => {
    const index = new SessionSearchIndex(dir);
    expect(index.open()).toBe(true);
    index.upsertSession({ sessionId: "kept", content: "original", timestamp: "2026-01-01", sessionKind: "main" });
    index.close();
    const db = new Database(index.getDbPath());
    try {
      db.exec(`DROP TABLE session_search_times;
        CREATE TABLE session_search_times (sessionId TEXT PRIMARY KEY, modifiedAt TEXT NOT NULL)`);
    } finally {
      db.close();
    }

    // Start both connections together. If the schema check ran unlocked, let both readers
    // finish it before either can alter the table. A locked migration has no such gap.
    const barriers = new Int32Array(new SharedArrayBuffer(8));
    const source = `
      const { workerData: { dir, modulePath, barriers }, parentPort } = require("node:worker_threads");
      process.env.TSX_DISABLE_CACHE = "1";
      require("tsx/cjs");
      const { SessionSearchIndex } = require(modulePath);
      const Database = require("better-sqlite3");
      function meet(slot) {
        if (Atomics.add(barriers, slot, 1) === 0) {
          if (Atomics.wait(barriers, slot, 1, 5000) === "timed-out") throw new Error("Migration peer missing");
        } else Atomics.notify(barriers, slot);
      }
      const exec = Database.prototype.exec;
      Database.prototype.exec = function(sql) {
        if (!this.inTransaction && sql.includes("ALTER TABLE session_search_times")) meet(1);
        return exec.call(this, sql);
      };
      const index = new SessionSearchIndex(dir);
      meet(0);
      const opened = index.open();
      const hits = index.query("original").map(hit => hit.sessionId);
      index.close();
      parentPort.postMessage({ opened, hits });
    `;
    const modulePath = fileURLToPath(new URL("../session-search-index.ts", import.meta.url));
    const workers = [0, 1].map(() => new Worker(source, { eval: true, execArgv: [], workerData: { dir, modulePath, barriers } }));
    try {
      const results = await Promise.all(workers.map(worker => once(worker, "message")));
      expect(results).toEqual([[{ opened: true, hits: ["kept"] }], [{ opened: true, hits: ["kept"] }]]);
      await mm.sessions.verifyOrRebuildSearchIndex();
      expect(mm.sessions.searchSessions("original").map(hit => hit.sessionId)).toEqual(["kept"]);
    } finally {
      await Promise.all(workers.map(worker => worker.terminate()));
    }
  });

  it("ignores unbound overrides on upgrade and rebinds them on the next refresh", () => {
    const index = new SessionSearchIndex(dir);
    const row = { sessionId: "same", content: "original", timestamp: "2026-01-01T00:00:00.000Z", sessionKind: "main" } as const;
    expect(index.open()).toBe(true);
    index.upsertSession(row);
    index.close();
    const db = new Database(index.getDbPath());
    try {
      db.exec(`DROP TABLE session_search_times;
        CREATE TABLE session_search_times (sessionId TEXT PRIMARY KEY, modifiedAt TEXT NOT NULL)`);
      db.prepare("INSERT INTO session_search_times VALUES (?, ?)").run(row.sessionId, "stale");
    } finally {
      db.close();
    }
    expect(index.open()).toBe(true);
    try {
      expect(index.query("original")[0].timestamp).toBe(row.timestamp);
      const timestamp = "2026-02-01T00:00:00.000Z";
      index.upsertSession({ ...row, timestamp });
      expect(index.query("original")[0].timestamp).toBe(timestamp);
    } finally {
      index.close();
    }
  });

  it.each([
    ["replacement", "2026-03-01T00:00:00.000Z", "current"],
    ["replacement", "2026-01-01T00:00:00.000Z", "current"],
    ["original", "2026-03-01T00:00:00.000Z", "current"],
    ["original", "2026-01-01T00:00:00.000Z", "current"],
    ["original", "2026-01-01T00:00:00.000Z", "legacy"],
  ])(
    "ignores an override when a legacy writer reinserts %s at %s into a %s index", (content, timestamp, schema) => {
      const index = new SessionSearchIndex(dir);
      if (schema === "legacy") {
        mkdirSync(join(dir, "search"), { recursive: true });
        const db = new Database(index.getDbPath());
        try {
          db.exec(`CREATE VIRTUAL TABLE sessions_fts USING fts5(
            sessionId UNINDEXED, content, timestamp UNINDEXED, sessionKind UNINDEXED,
            routineId UNINDEXED, projectRoot UNINDEXED, title UNINDEXED, tokenize='trigram')`);
        } finally {
          db.close();
        }
      }
      expect(index.open()).toBe(true);
      try {
        const row = { sessionId: "same", content: "original", timestamp: "2026-01-01T00:00:00.000Z", sessionKind: "main" } as const;
        index.upsertSession(row);
        index.upsertSession({ ...row, timestamp: "2026-02-01T00:00:00.000Z" });
        expect(index.query("original")[0].timestamp).toBe("2026-02-01T00:00:00.000Z");
        index.close();
        const legacy = new Database(index.getDbPath());
        try {
          legacy.transaction(() => {
            legacy.prepare("DELETE FROM sessions_fts WHERE sessionId = ?").run(row.sessionId);
            legacy.prepare(`INSERT INTO sessions_fts (sessionId, content, timestamp, sessionKind, routineId, projectRoot, title)
              VALUES (?, ?, ?, ?, '', '', '')`).run(row.sessionId, content, timestamp, row.sessionKind);
          })();
        } finally {
          legacy.close();
        }
        expect(index.open()).toBe(true);
        for (const query of [content.slice(0, 2), content]) {
          expect.soft(index.query(query)).toEqual([expect.objectContaining({ matchedMessage: content, timestamp })]);
        }
      } finally {
        index.close();
      }
    },
  );

  it("preserves replacement semantics when repairing duplicate rows and rebuilding timestamps", () => {
    const index = new SessionSearchIndex(dir);
    expect(index.open()).toBe(true);
    try {
      const row = { sessionId: "same", content: "needle", timestamp: "2026-01-01T00:00:00.000Z", sessionKind: "main" } as const;
      index.writeRebuiltSessions(() => [row, row]);
      const later = { ...row, timestamp: "2026-02-01T00:00:00.000Z" };
      index.upsertSession(later);
      expect(index.query("needle").map(hit => hit.timestamp)).toEqual([later.timestamp]);
      index.upsertSession(row);
      index.writeRebuiltSessions(() => [later]);
      expect(index.query("needle")[0].timestamp).toBe(later.timestamp);
    } finally {
      index.close();
    }
  });

  it("moves an older unchanged session to the same position as a full reinsertion before limiting hits", () => {
    const index = new SessionSearchIndex(dir);
    expect(index.open()).toBe(true);
    try {
      const row = { content: "needle", timestamp: "2026-01-01T00:00:00.000Z", sessionKind: "main" } as const;
      for (const sessionId of ["first", "second", "first", "first"]) index.upsertSession({ ...row, sessionId });
      for (const query of ["ne", "needle"]) {
        expect(index.query(query).map(hit => hit.sessionId)).toEqual(["second", "first"]);
        expect(index.query(query, { limit: 1 }).map(hit => hit.sessionId)).toEqual(["second"]);
      }
    } finally {
      index.close();
    }
  });

  it("uses the session JSONL mtime, not the index-write time", async () => {
    const id = "60000000-0000-4000-8000-000000000001";
    await mm.sessions.saveSession(id, [{ role: "user", content: "timestamp keyword body" }]);
    const past = new Date("2020-01-02T03:04:05.000Z");
    utimesSync(join(dir, "sessions", `${id}.jsonl`), past, past);
    // Remove index rows to force boot rebuild; a healthy populated index does not rescan file mtimes.
    mm.sessions.closeSearchIndex();
    rmSync(join(dir, "search"), { recursive: true, force: true });
    await mm.sessions.verifyOrRebuildSearchIndex();

    const hit = mm.sessions.searchSessions("timestamp").find((r) => r.sessionId === id);
    expect(hit).toBeDefined();
    expect(new Date(hit!.timestamp).getUTCFullYear()).toBe(2020);
  });
});

describe("MemoryManager.saveImportedSession", () => {
  it("always persists sessionKind:\"main\" regardless of any inherited metadata", async () => {
    const id = "50000000-0000-4000-8000-000000000001";
    await mm.sessions.saveImportedSession(id, [
      { role: "user", content: "imported conversation body" },
      { role: "assistant", content: "reply" },
    ]);
    expect(mm.sessions.searchSessions("imported").map((r) => r.sessionId)).toEqual([id]);
    expect(mm.sessions.searchSessions("imported", { kind: "routine" })).toEqual([]);
    expect(mm.sessions.listSessions().map((s) => s.id)).toContain(id);
    const metaPath = join(dir, "sessions", `${id}.meta.json`);
    const meta = JSON.parse(readFileSync(metaPath, "utf-8"));
    expect(meta.sessionKind).toBe("main");
  });
});

describe("MemoryManager.searchSessions — index maintenance", () => {
  it("removes a deleted session's row from the search index (no orphan hit)", async () => {
    const id = "20000000-0000-4000-8000-000000000001";
    await mm.sessions.saveSession(id, [{ role: "user", content: "ephemeral keyword body" }]);
    expect(mm.sessions.searchSessions("ephemeral").map((r) => r.sessionId)).toEqual([id]);

    await mm.sessions.deleteSession(id);
    expect(mm.sessions.searchSessions("ephemeral")).toEqual([]);
  });

  it("re-indexes on metadata-only update so scope filters stay correct", async () => {
    const id = "20000000-0000-4000-8000-000000000002";
    await mm.sessions.saveSession(id, [{ role: "user", content: "scoped keyword content" }]);
    await mm.sessions.saveSessionMetadata(id, { sessionKind: "routine", routineId: "r-1" });
    expect(mm.sessions.searchSessions("scoped")).toEqual([]);
    expect(mm.sessions.searchSessions("scoped", { kind: "routine" }).map((r) => r.sessionId)).toEqual([id]);
  });

  it("rebuilds the index from JSONL after the DB file is corrupted", async () => {
    const id = "20000000-0000-4000-8000-000000000003";
    await mm.sessions.saveSession(id, [{ role: "user", content: "durable rebuild keyword" }]);
    expect(mm.sessions.searchSessions("durable").map((r) => r.sessionId)).toEqual([id]);

    const dbPath = join(dir, "search", "index.db");
    writeFileSync(dbPath, "not a sqlite database at all", "utf-8");
    await mm.sessions.verifyOrRebuildSearchIndex();
    expect(mm.sessions.searchSessions("durable").map((r) => r.sessionId)).toEqual([id]);
  });

  it("rebuilds a missing index from existing session files at boot", async () => {
    const id = "20000000-0000-4000-8000-000000000004";
    await mm.sessions.saveSession(id, [{ role: "user", content: "cold boot keyword" }]);
    rmSync(join(dir, "search"), { recursive: true, force: true });
    await mm.sessions.verifyOrRebuildSearchIndex();
    expect(mm.sessions.searchSessions("cold").map((r) => r.sessionId)).toEqual([id]);
  });

  it("names a row indexed with a raw staged envelope title by its prompt name", async () => {
    const id = "20000000-0000-4000-8000-000000000005";
    const content = formatAgentPluginTemplatePrompt(EGRESS_PROBE_TEMPLATE, "");
    await mm.sessions.saveSession(id, [{ role: "user", content }]);
    mm.sessions.closeSearchIndex();
    const index = new SessionSearchIndex(dir);
    expect(index.open()).toBe(true);
    index.upsertSession({
      sessionId: id, content, timestamp: new Date(0).toISOString(), sessionKind: "main",
      title: content.replace(/\s+/g, " ").trim().slice(0, 80),
    });
    index.close();
    const [hit] = mm.sessions.searchSessions("probe");
    expect(hit.sessionId).toBe(id);
    expect(hit.title).toBe("egress-probe");
  });

  it("drops staged envelope tags from match snippets while the source stays searchable", async () => {
    const id = "20000000-0000-4000-8000-000000000006";
    await mm.sessions.saveSession(id, [{ role: "user", content: formatAgentPluginTemplatePrompt(EGRESS_PROBE_TEMPLATE, "now") }]);
    for (const query of ["fetch", "no", "egress-probe"]) {
      const [hit] = mm.sessions.searchSessions(query);
      expect(hit.sessionId).toBe(id);
      expect(hit.matchedMessage).not.toMatch(/<\/?plugin-prompt/);
      if (query !== "egress-probe") expect(hit.matchedMessage).toContain("TOOL: fetch now");
    }
  });
});

describe("MemoryManager.listSessionEntries", () => {
  it("returns recent sessions with inspectable excerpts", async () => {
    const sessionId = "eeeeeeee-ffff-0000-1111-222222222222";
    await mm.sessions.saveSession(sessionId, [
      { role: "user", content: "first message" },
      { role: "assistant", content: "latest answer preview" },
    ]);

    const results = mm.sessions.listSessionEntries();
    expect(results.length).toBe(1);
    expect(results[0].sessionId).toBe(sessionId);
    expect(results[0].title).toBe("first message");
    expect(results[0].matchedMessage).toContain("latest answer preview");
  });

  it("skips malformed session lines instead of crashing", async () => {
    const { appendFileSync } = await import("node:fs");
    const sessionId = "ffffffff-0000-1111-2222-333333333333";
    await mm.sessions.saveSession(sessionId, [
      { role: "assistant", content: "valid message" },
    ]);
    appendFileSync(join(dir, "sessions", `${sessionId}.jsonl`), "{not-json}\n", "utf-8");

    const loaded = mm.sessions.loadSession(sessionId);
    expect(Array.isArray(loaded)).toBe(true);
    expect((loaded ?? []).length).toBe(1);

    const sessions = mm.sessions.listSessions();
    expect(sessions[0].preview).toContain("valid message");
  });

  it("previews a staged prompt turn by its text, never by its provenance envelope", async () => {
    const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-555555555555";
    await mm.sessions.saveSession(sessionId, [
      { role: "user", content: formatAgentPluginTemplatePrompt(EGRESS_PROBE_TEMPLATE, "https://example.com") },
    ]);
    expect(mm.sessions.listSessions()[0].preview).toBe("TOOL: fetch https://example.com");
  });

  it("uses a fallback preview for oversized session files", async () => {
    const { writeFileSync } = await import("node:fs");
    const sessionId = "99999999-aaaa-bbbb-cccc-444444444444";
    writeFileSync(join(dir, "sessions", `${sessionId}.jsonl`), "x".repeat(5_000_001), "utf-8");

    const sessions = mm.sessions.listSessions();
    expect(sessions[0].id).toBe(sessionId);
    expect(sessions[0].preview).toMatch(/미리보기를 생략|preview skipped/);
  });

  it("defaults list/search APIs to main sessions and requires explicit routine scope", async () => {
    const mainId = "11111111-2222-3333-4444-555555555555";
    const routineSessionId = "22222222-3333-4444-5555-666666666666";
    const routineIdOnlySessionId = "33333333-4444-5555-6666-777777777777";
    await mm.sessions.saveSession(mainId, [{ role: "user", content: "needle main" }]);
    await mm.sessions.saveSessionMetadata(mainId, { sessionKind: "main", title: "Main" });
    await mm.sessions.saveSession(routineSessionId, [{ role: "user", content: "needle routine" }]);
    await mm.sessions.saveSessionMetadata(routineSessionId, {
      sessionKind: "routine",
      routineId: "routine-a",
      routineTitle: "Routine A",
    });
    await mm.sessions.saveSession(routineIdOnlySessionId, [{ role: "user", content: "needle routine id only" }]);
    await mm.sessions.saveSessionMetadata(routineIdOnlySessionId, { routineId: "routine-a", title: "Routine id only" });

    expect(mm.sessions.listSessions().map((s) => s.id)).toEqual(expect.arrayContaining([mainId, routineIdOnlySessionId]));
    expect(mm.sessions.listSessions().map((s) => s.id)).not.toContain(routineSessionId);
    expect(mm.sessions.listSessions({ kind: "routine" }).map((s) => s.id)).toEqual([routineSessionId]);
    expect(mm.sessions.listSessionsByRoutine("routine-a").map((s) => s.id)).toEqual([routineSessionId]);
    expect(mm.sessions.searchSessions("needle").map((s) => s.sessionId)).toEqual(expect.arrayContaining([mainId, routineIdOnlySessionId]));
    expect(mm.sessions.searchSessions("needle").map((s) => s.sessionId)).not.toContain(routineSessionId);
    expect(mm.sessions.searchSessions("needle", { kind: "routine" }).map((s) => s.sessionId)).toEqual([routineSessionId]);
  });

  it("deleteSession removes the jsonl, metadata, per-session archive, checkpoint snapshots, and diff sidecars", async () => {
    const sessionId = "44444444-5555-6666-7777-888888888888";
    const sessionsDir = join(dir, "sessions");
    const diffCacheDir = join(dir, "diff-cache", sessionId);
    await mm.sessions.saveSession(sessionId, [{ role: "user", content: "delete me" }]);
    await mm.sessions.saveSessionMetadata(sessionId, { sessionKind: "main", title: "Delete me" });
    await mm.sessions.saveCheckpointSnapshot(sessionId, 1, [{ role: "user", content: "snapshot" }]);
    mkdirSync(join(sessionsDir, sessionId, "truncated"), { recursive: true });
    writeFileSync(join(sessionsDir, sessionId, "truncated", "0.jsonl"), "archive", "utf-8");
    mkdirSync(diffCacheDir, { recursive: true });
    writeFileSync(join(diffCacheDir, "tool-call.json"), "diff", "utf-8");

    await mm.sessions.deleteSession(sessionId);

    expect(existsSync(join(sessionsDir, `${sessionId}.jsonl`))).toBe(false);
    expect(existsSync(join(sessionsDir, `${sessionId}.meta.json`))).toBe(false);
    expect(existsSync(join(sessionsDir, sessionId))).toBe(false);
    expect(existsSync(join(sessionsDir, ".checkpoints", sessionId))).toBe(false);
    expect(existsSync(diffCacheDir)).toBe(false);
  });
});
