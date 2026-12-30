import { existsSync, mkdtempSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { SessionRepository } from "../session-repository.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";
import { turnInflightPath } from "../session-turn-journal.js";

// Exercise real file versions, locks and journals without a large allocation.
vi.mock("../session-history-page.js", async (original) => ({
  ...await original<typeof import("../session-history-page.js")>(),
  LARGE_SESSION_BYTES: 1024,
  isLargeSessionFile: (path: string) => (statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= 1024,
}));

const ID = "636a6ba1-51ec-4464-9844-b37176cdfa62";
const prompt = { role: "user", content: "question", meta: { messageId: "q" } };
const answer = { role: "assistant", content: "answer", meta: { messageId: "a" } };
const large = { ...prompt, content: "x".repeat(1024), meta: { messageId: "large" } };

describe.each([["ordinary", SessionRepository], ["policy-aware", WindowsSessionRepository]] as const)("%s active writer", (_kind, Repository) => {
  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "large-writer-"));
    const sessions = new Repository({ aveDir: dir });
    const file = join(dir, "sessions", `${ID}.jsonl`);
    const journal = turnInflightPath(join(dir, "sessions"), ID);
    onTestFinished(async () => {
      sessions.closeSearchIndex();
      await cleanupTmpDir(dir);
    });
    return { sessions, dir, file, journal };
  }

  it.each(["question", "progress"])("finishes and clears the journal when %s crosses the threshold", async (crossing) => {
    const { sessions, file, journal } = fixture();
    await sessions.saveSession(ID, [prompt]);
    expect(sessions.isLargeSession(ID)).toBe(false);
    if (crossing === "question") await sessions.saveSession(ID, [prompt, large]);
    await sessions.beginTurnJournal(ID, 1);
    try {
      if (crossing === "progress") expect(await sessions.appendSessionProgress(ID, [prompt, large])).toBe("appended");
      expect(sessions.isLargeSession(ID)).toBe(true);
      await sessions.writeTurnPartial(ID, 1, { messageId: "a", content: "an", updatedAt: 2 });
      expect(existsSync(journal)).toBe(true);
      expect(await sessions.appendSessionProgress(ID, [prompt, large, answer])).toBe("appended");
      await sessions.saveSession(ID, [prompt, large, answer]);
    } finally {
      sessions.endTurnJournal(ID);
    }
    await sessions.clearTurnJournal(ID);
    expect(existsSync(journal)).toBe(false);
    expect(readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([prompt, large, answer]);
  });

  it("refuses incomplete history, another repository, and a pending resume", async () => {
    const { sessions, dir, file } = fixture();
    await sessions.saveSession(ID, [large]);
    const before = readFileSync(file);
    const other = new Repository({ aveDir: dir });
    onTestFinished(() => other.closeSearchIndex());
    await expect(sessions.saveSession(ID, [])).rejects.toThrow("resume required");
    await expect(sessions.appendSessionProgress(ID, [answer])).rejects.toThrow("resume required");
    await expect(other.saveSession(ID, [large, answer])).rejects.toThrow("resume required");
    await expect(other.beginTurnJournal(ID, 1)).rejects.toThrow("resume required");
    expect(sessions.largeResumeSource(ID)).toBeDefined();
    await expect(sessions.saveSession(ID, [large, answer])).rejects.toThrow("resume required");
    expect(readFileSync(file)).toEqual(before);
  });

  it("rejects a replaced version with matching size and mtime and preserves recovery evidence", async () => {
    const { sessions, file, journal } = fixture();
    await sessions.saveSession(ID, [large]);
    await sessions.beginTurnJournal(ID, 1);
    const before = statSync(file);
    const replacement = readFileSync(file, "utf8").replace("xxxx", "yyyy");
    const next = `${file}.new`;
    writeFileSync(next, replacement);
    utimesSync(next, before.atime, before.mtime);
    renameSync(next, file);
    try {
      await expect(sessions.saveSession(ID, [large, answer])).rejects.toThrow("resume required");
      await expect(sessions.appendSessionProgress(ID, [large, answer])).rejects.toThrow("resume required");
      await expect(sessions.writeTurnPartial(ID, 1, undefined)).rejects.toThrow("resume required");
    } finally {
      sessions.endTurnJournal(ID);
    }
    await sessions.clearTurnJournal(ID);
    expect(existsSync(journal)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(replacement);
  });

  it.each(["before", "after"])("keeps a schedule recorded %s the active writer crosses the threshold", async (when) => {
    const { sessions, file } = fixture();
    const rows = when === "before" ? [prompt] : [large];
    await sessions.saveSession(ID, rows);
    const run = { routineId: "digest", firedAt: "2026-01-01T12:00:00.000Z", status: "done" as const };
    expect(await sessions.appendScheduleRunRecord(ID, "Digest", run)).toBe(true);
    await sessions.beginTurnJournal(ID, 1);
    const second = { ...run, firedAt: "2026-01-02T12:00:00.000Z" };
    try {
      const continued = [...rows, { ...prompt, meta: { messageId: "next" } }];
      await sessions.appendSessionProgress(ID, continued);
      expect(await sessions.appendScheduleRunRecord(ID, "x".repeat(1024), second)).toBe(true);
      expect(sessions.isLargeSession(ID)).toBe(true);
      await sessions.appendSessionProgress(ID, [...continued, answer]);
      await sessions.saveSession(ID, [...continued, answer]);
    } finally {
      sessions.endTurnJournal(ID);
    }
    await sessions.clearTurnJournal(ID);
    expect(sessions.listScheduleRunRecords(ID).map(row => row.run)).toEqual([run, second]);
    expect(readFileSync(file, "utf8")).toContain(JSON.stringify(answer));
  });

  it("never grants a writer through a schedule added to a pending source", async () => {
    const { sessions } = fixture();
    await sessions.saveSession(ID, [large]);
    expect(sessions.largeResumeSource(ID)).toBeDefined();
    const run = { routineId: "digest", firedAt: "2026-01-01T12:00:00.000Z", status: "done" as const };
    expect(await sessions.appendScheduleRunRecord(ID, "Digest", run)).toBe(true);
    await expect(sessions.saveSession(ID, [large, answer])).rejects.toThrow("resume required");
  });

  it("accepts a checkpointed compaction and keeps the large archive intact on shell recovery", async () => {
    const { sessions, dir } = fixture();
    const shellId = "queued";
    const shell = {
      role: "tool_result", toolName: "bash", toolUseId: "call", meta: { messageId: "result" },
      content: JSON.stringify({ backgrounded: true, shellId, status: "running" }),
    };
    const compact = { ...prompt, meta: { messageId: "summary", compactBoundary: true, compactNum: 1 } };
    await sessions.saveSession(ID, [large, shell]);
    await expect(sessions.saveSession(ID, [compact])).rejects.toThrow("resume required");
    await sessions.saveCheckpointSnapshot(ID, 1, [large, shell]);
    const checkpoint = join(dir, "sessions", ".checkpoints", ID, "1.jsonl");
    const before = readFileSync(checkpoint);
    await sessions.saveSession(ID, [compact, shell]);
    await sessions.recoverBackgroundShell({ sessionId: ID, shellId }, "exit-confirmed");
    expect(sessions.loadSession(ID)?.[1]).toMatchObject({ content: expect.stringContaining("interrupted") });
    await expect(sessions.saveCheckpointSnapshot(ID, 1, [compact])).rejects.toThrow("Cannot replace");
    expect(readFileSync(checkpoint)).toEqual(before);
  });
});
