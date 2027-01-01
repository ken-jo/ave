import { appendFileSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import * as authority from "../../shared/ave-home-authority.js";
import * as recovery from "../../memory/session-archive-recovery.js";
import { t } from "../../i18n/index.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { ConversationLoop, type ConversationLoopDeps } from "../conversation-loop.js";
import type { GenericMessage } from "../llm/types.js";
import { SUMMARY_TEMPLATE_HEADERS_V1, withSummaryBoundary } from "../structured-compact.js";
import * as resumeCompaction from "../turn/resume-compaction.js";
import { prepareLargeResume } from "../turn/session.js";
import * as trustOrigin from "../turn/trust-origin.js";
import { makeConversationLoopDeps, makeConversationLoopMemoryManager, makeConversationLoopSettings } from "./conversation-loop-test-helpers.js";

const id = "08001f8f-a6f5-4bb9-820d-df1e8366af93";

async function fixture(withBoundary = true) {
  const dir = mkdtempSync(join(tmpdir(), "ave-large-resume-"));
  const file = join(dir, "sessions", `${id}.jsonl`);
  const snapshot = (n: number) => join(dir, "sessions", ".checkpoints", id, `${n}.jsonl`);
  const sessions = new SessionRepository({ aveDir: dir });
  onTestFinished(async () => { sessions.closeSearchIndex(); await cleanupTmpDir(dir); });
  // Exercise the actual reader, file lock, checkpoint and journal with a small threshold.
  vi.spyOn(sessions, "isLargeSession").mockImplementation(session =>
    session === id && (statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 1024 * 1024);
  const rows = withSummaryBoundary([
    { role: "user", content: "saved question" },
    { role: "assistant", content: "saved answer" },
  ], { compactNum: 2, summary: "stored summary" });
  rows.forEach((m, i) => { m.meta = { ...m.meta, messageId: `original-${i}` }; });
  const original = withBoundary ? rows : rows.slice(1);
  const source = `${[{ role: "user", content: "한".repeat(350000) }, ...original].map(row => JSON.stringify(row)).join("\r\n")}\n`;
  writeFileSync(file, source);
  const requests: { messages: GenericMessage[]; promptCacheKey?: string }[] = [];
  const open = async () => {
    const memoryManager = { ...makeConversationLoopMemoryManager(null, id), sessions } as ConversationLoopDeps["memoryManager"];
    const loop = new ConversationLoop(makeConversationLoopDeps({
      memoryManager, settingsService: makeConversationLoopSettings(false, "gpt-4o", "openai"),
    }));
    const provider = {
      vendor: "openai" as const,
      streamTurn: async function* (request: { messages: GenericMessage[]; promptCacheKey?: string }) {
        requests.push({ messages: structuredClone(request.messages), promptCacheKey: request.promptCacheKey });
        yield { type: "text_delta" as const, text: "new answer" };
        yield { type: "message_complete" as const };
      },
    };
    (loop as unknown as { provider: typeof provider }).provider = provider;
    expect(await loop.resetAndResume(id)).toMatchObject({ ok: true });
    return loop;
  };
  const pending = join(dir, "sessions", ".checkpoints", id, "history-pending.json");
  const intent = join(dir, "sessions", ".checkpoints", `${id}.transfer`);
  return { dir, file, sessions, source, snapshot, pending, intent, requests, rows, open, loop: await open() };
}

describe("large session resume", () => {
  it("sends the stored boundary and exact suffix with the original cache key and saves the follow-up", async () => {
    const { file, source, requests, rows, loop, open, sessions, snapshot, pending } = await fixture();
    expect(requests).toHaveLength(0);
    expect(loop.getHistory().getMessages()).toEqual([]);
    await expect(sessions.saveSession(id, [])).rejects.toThrow("resume required");
    await expect(sessions.appendSessionProgress(id, [])).rejects.toThrow("resume required");
    expect(readFileSync(file, "utf8") === source).toBe(true);
    const progress: string[] = [];
    await loop.runTurn("new question", { onResumeProgress: ({ stage }) => { progress.push(stage); } }, undefined, userKeyboardTurn());
    expect(progress).toEqual(["reading", "archiving", "ready"]);
    expect(existsSync(pending)).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.promptCacheKey).toBe(id);
    expect(requests[0]?.messages).toMatchObject([...rows, { role: "user", content: "new question" }]);
    expect(readFileSync(snapshot(2), "utf8") === source).toBe(true);
    const reopened = await open();
    const earlier = sessions.archivedHistoryBefore(id, reopened.getHistory().getMessages()[0]);
    expect(earlier).toBeTruthy();
    expect(sessions.loadHistoryPage(id, earlier)?.messages).toMatchObject([{ role: "user", content: "한".repeat(350000) }]);
    expect(() => sessions.loadHistoryPage(id, `${earlier}x`)).toThrow("Stale");
    expect(reopened.getHistory().getMessages().map(m => m.content)).toEqual([
      ...rows.map(m => m.content), "new question", "new answer",
    ]);
    appendFileSync(snapshot(2), "\n");
    expect(() => sessions.loadHistoryPage(id, earlier)).toThrow("Invalid history page source");
  });

  it("evaluates interrupted-turn provenance against the restored suffix", async () => {
    const { loop, rows } = await fixture();
    const inspect = vi.spyOn(trustOrigin, "continuedTurnTookExternalContent");
    onTestFinished(() => { inspect.mockRestore(); });
    await loop.runTurn("continue", undefined, undefined, { ...userKeyboardTurn(), resumesInterruptedTurn: true });
    expect(inspect.mock.calls[0]?.[0].slice(0, rows.length)).toMatchObject(rows);
  });

  it("leaves a cancelled or stale input untouched and refuses to use a page as model history", async () => {
    const { loop, file, source, requests, snapshot } = await fixture();
    await expect(prepareLargeResume(loop, id, AbortSignal.abort())).rejects.toThrow();
    appendFileSync(file, "\n");
    await expect(prepareLargeResume(loop, id, new AbortController().signal)).rejects.toThrow("changed");
    expect(readFileSync(file, "utf8") === `${source}\n`).toBe(true);
    expect(existsSync(snapshot(2))).toBe(false);
    expect(requests).toHaveLength(0);
  });

  it("reports partial coverage only after preserving the complete source, and retries without re-summarizing", async () => {
    const summaryCounts = { summarized: 1, dropped: 1 };
    const compact = vi.spyOn(resumeCompaction, "compactLargeResume");
    onTestFinished(() => { compact.mockRestore(); });
    const { file, source, requests, rows, loop, snapshot, open } = await fixture(false);
    expect(compact).not.toHaveBeenCalled();
    const notice = vi.fn(() => { expect(readFileSync(snapshot(2), "utf8") === source).toBe(true); });
    const callbacks = { onCompactOccurred: notice };
    const signal = new AbortController().signal;
    compact.mockRejectedValueOnce(new Error("summary unavailable"));
    await expect(prepareLargeResume(loop, id, signal, callbacks)).rejects.toThrow("summary unavailable");
    expect(notice).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
    expect(readFileSync(file, "utf8") === source).toBe(true);
    const first = rows[0];
    if (!first) throw new Error("Missing fixture boundary");
    first.meta = { ...first.meta, checkpointMeta: { removedMessages: 2, freedTokens: 100, summaryCounts } };
    compact.mockResolvedValueOnce(rows);
    await loop.runTurn("new question", callbacks, undefined, userKeyboardTurn());
    expect(notice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ summaryCounts }));
    expect(requests[0]?.messages).toMatchObject([...rows, { role: "user", content: "new question" }]);
    const reopened = await open();
    await prepareLargeResume(reopened, id, signal, callbacks);
    expect(compact).toHaveBeenCalledTimes(2);
    expect(compact.mock.calls[1]?.[3]).toEqual([]);
    expect(notice).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a section missing", 11, true],
    ["too few sections", 3, false],
  ])("keeps the stored bytes of the conversation when the summary has %s", async (_case, sections, opens) => {
    const { file, loop, snapshot } = await fixture(false);
    // Turns above the ones that stay verbatim, so that there is something to summarize.
    const turns = Array.from({ length: 8 }, (_, i) => [
      { role: "user", content: `question ${i}`, meta: { messageId: `q${i}` } }, { role: "assistant", content: `answer ${i}`, meta: { messageId: `a${i}` } },
    ]).flat();
    appendFileSync(file, `${turns.map((row) => JSON.stringify(row)).join("\n")}\n`);
    const before = readFileSync(file);
    const answer = SUMMARY_TEMPLATE_HEADERS_V1.slice(0, sections).map((header) => `## ${header}\nrecorded`).join("\n");
    vi.spyOn(loop, "isAutoCompactEnabled").mockReturnValue(true);
    (loop as unknown as { deps: ConversationLoopDeps }).deps.memoryReviewer = { review: async () => answer };
    expect(await loop.resetAndResume(id)).toMatchObject({ ok: true });
    const opened = prepareLargeResume(loop, id, new AbortController().signal);
    if (opens) {
      await opened;
      expect(String(loop.getHistory().getMessages()[0]?.content)).toContain(`## Last Tool Boundary\n${t("be_structuredCompact.sectionNotStated")}`);
      expect(readFileSync(snapshot(1)).equals(before)).toBe(true);
    } else {
      await expect(opened).rejects.toThrow(t("be_conversationLoop.largeResumeSummaryIncomplete"));
      expect(readFileSync(file).equals(before)).toBe(true);
    }
  });

  it("keeps a committed boundary through metadata failure and preserves an earlier checkpoint on retry", async () => {
    const { dir, loop, file, sessions, rows, snapshot, open, source, requests, pending } = await fixture();
    await sessions.saveCheckpointSnapshot(id, 2, [{ role: "user", content: "older" }]);
    const old = readFileSync(snapshot(2));
    vi.spyOn(sessions, "updateSessionMetadata").mockRejectedValueOnce(new Error("metadata unavailable"));
    await prepareLargeResume(loop, id, new AbortController().signal);
    await prepareLargeResume(loop, id, new AbortController().signal);
    expect(readFileSync(snapshot(2))).toEqual(old);
    expect(readFileSync(snapshot(3), "utf8") === source).toBe(true);
    expect(statSync(file).size).toBeLessThan(1024 * 1024);
    const resumed = await open();
    expect(resumed.compactNum).toBe(3);
    expect(resumed.getHistory().getMessages()).toMatchObject(rows);
    const fresh = new SessionRepository({ aveDir: dir });
    onTestFinished(() => fresh.closeSearchIndex());
    const first = resumed.getHistory().getMessages()[0];
    const before = fresh.archivedHistoryBefore(id, first);
    expect(before).toBeTruthy();
    expect(fresh.loadHistoryPage(id, before)?.messages).toMatchObject([{ role: "user", content: "한".repeat(350000) }]);
    await resumed.runTurn("continue", undefined, undefined, userKeyboardTurn());
    expect(requests).toHaveLength(1);
    expect(requests[0]?.promptCacheKey).toBe(id);
    expect(JSON.stringify(requests)).not.toMatch(/archivedHistory|history-pending|한{20}/);
    expect(fresh.archivedHistoryBefore(id, first)).toBe(before);
    const transcript = readFileSync(file, "utf8");
    writeFileSync(file, transcript.replace("stored summary", "edited summary"));
    expect(fresh.archivedHistoryBefore(id, first)).toBeUndefined();
    writeFileSync(file, transcript);
    expect(fresh.archivedHistoryBefore(id, first)).toBe(before);
    const link = readFileSync(pending, "utf8");
    writeFileSync(pending, JSON.stringify({ ...JSON.parse(link), compactNum: 2 }));
    expect(fresh.archivedHistoryBefore(id, first)).toBeUndefined();
    expect(() => fresh.loadHistoryPage(id, before)).toThrow("Stale");
    writeFileSync(pending, link);
    appendFileSync(snapshot(3), "\n");
    expect(fresh.archivedHistoryBefore(id, first)).toBeUndefined();
  });

  it("rechecks source identity after waiting for the archive link", async () => {
    const { file, loop, source, requests, pending, intent } = await fixture();
    const write = recovery.stageArchiveLink;
    const stage = vi.spyOn(recovery, "stageArchiveLink").mockImplementationOnce(async (...args) => {
      const link = await write(...args);
      appendFileSync(file, "\n");
      return link;
    });
    try {
      await expect(prepareLargeResume(loop, id, new AbortController().signal)).rejects.toThrow("changed");
    } finally { stage.mockRestore(); }
    expect(existsSync(pending)).toBe(false);
    expect(existsSync(intent)).toBe(false);
    expect(readFileSync(file, "utf8") === `${source}\n`).toBe(true);
    expect(loop.getHistory().getMessages()).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  it("keeps the original after cancellation between staging and replacement, then retries without leaving a redundant snapshot", async () => {
    const { file, sessions, loop, source, rows, snapshot, pending, intent, requests } = await fixture();
    const controller = new AbortController();
    const write = recovery.stageArchiveLink;
    const stage = vi.spyOn(recovery, "stageArchiveLink").mockImplementation(async (...args) => {
      const link = await write(...args);
      if (args[0] === intent) controller.abort();
      return link;
    });
    try {
      await expect(prepareLargeResume(loop, id, controller.signal)).rejects.toThrow();
    } finally { stage.mockRestore(); }
    expect(existsSync(pending)).toBe(false);
    expect(existsSync(intent)).toBe(false);
    expect(existsSync(snapshot(2))).toBe(false);
    expect(sessions.archivedHistoryBefore(id, rows[0])).toBeUndefined();
    expect(readFileSync(file, "utf8") === source).toBe(true);
    expect(loop.getHistory().getMessages()).toEqual([]);
    expect(requests).toHaveLength(0);
    await prepareLargeResume(loop, id, new AbortController().signal);
    expect(readFileSync(snapshot(2), "utf8") === source).toBe(true);
    expect(existsSync(snapshot(3))).toBe(false);
    expect(existsSync(pending)).toBe(false);
    expect(sessions.archivedHistoryCheckpoint(id)?.compactNum).toBe(2);
    expect(sessions.archivedHistoryBefore(id, rows[0])).toBeTruthy();
  });

  it("retries without reselecting after cancellation while both names exist", async () => {
    const { file, loop, snapshot, source, requests } = await fixture();
    const controller = new AbortController();
    const bind = authority.bindAveHomeFiles;
    const spy = vi.spyOn(authority, "bindAveHomeFiles").mockImplementation((...args) => {
      const disk = bind(...args);
      return { ...disk, syncExistingFile: async path => {
        await disk.syncExistingFile(path);
        if (path === snapshot(2)) controller.abort();
      } };
    });
    try {
      await expect(prepareLargeResume(loop, id, controller.signal)).rejects.toThrow();
    } finally { spy.mockRestore(); }
    expect(controller.signal.aborted).toBe(true);
    expect(existsSync(snapshot(2))).toBe(false);
    expect(statSync(file).nlink).toBe(1);
    await prepareLargeResume(loop, id, new AbortController().signal);
    expect(readFileSync(snapshot(2), "utf8") === source).toBe(true);
    await loop.runTurn("continue", undefined, undefined, userKeyboardTurn());
    expect(requests).toHaveLength(1);
  });

  it("preserves the original file object and keeps later writes independent", async () => {
    const { file, loop, snapshot, source, intent, pending } = await fixture();
    const original = statSync(file, { bigint: true });
    await prepareLargeResume(loop, id, new AbortController().signal);
    const saved = statSync(snapshot(2), { bigint: true });
    expect(saved.ino).toBe(original.ino);
    expect(saved.nlink).toBe(1n);
    expect(statSync(file, { bigint: true }).ino).not.toBe(saved.ino);
    expect(existsSync(intent) || existsSync(pending)).toBe(false);
    await loop.runTurn("follow up", undefined, undefined, userKeyboardTurn());
    expect(readFileSync(snapshot(2), "utf8") === source).toBe(true);
  });

  it.each([false, true])("recovers only the exact original after interruption before metadata (altered %s)", async (altered) => {
    const { dir, loop, sessions, source, snapshot, rows, pending, intent, requests } = await fixture();
    vi.spyOn(sessions, "updateSessionMetadata").mockRejectedValueOnce(new Error("metadata unavailable"));
    const stage = recovery.stageArchiveLink;
    const spy = vi.spyOn(recovery, "stageArchiveLink").mockImplementation(async (...args) => {
      if (args[0] === pending) throw new Error("interrupted after publication");
      return stage(...args);
    });
    try {
      await prepareLargeResume(loop, id, new AbortController().signal);
      await prepareLargeResume(loop, id, new AbortController().signal);
      expect(loop.getHistory().getMessages()).toMatchObject(rows);
      expect(requests).toHaveLength(0);
    } finally { spy.mockRestore(); }
    expect(existsSync(intent)).toBe(true);
    expect(readFileSync(snapshot(2), "utf8") === source).toBe(true);
    if (altered) writeFileSync(snapshot(2), source.replace("한", "글"));
    const fresh = new SessionRepository({ aveDir: dir });
    onTestFinished(() => fresh.closeSearchIndex());
    await fresh.recoverArchiveTransfers();
    await fresh.recoverArchiveTransfers();
    expect(existsSync(intent)).toBe(altered);
    const cursor = fresh.archivedHistoryBefore(id, rows[0]);
    if (altered) {
      expect(cursor).toBeUndefined();
      await expect(fresh.saveSession(id, rows)).rejects.toThrow("Unverified");
    } else {
      expect(cursor).toBeTruthy();
      expect(fresh.loadHistoryPage(id, cursor)?.messages).toMatchObject([{ content: "한".repeat(350000) }]);
    }
  });
});
