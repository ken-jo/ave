import { appendFileSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { ConversationLoop, type ConversationLoopDeps } from "../conversation-loop.js";
import type { GenericMessage } from "../llm/types.js";
import { withSummaryBoundary } from "../structured-compact.js";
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
  return { file, sessions, source, snapshot, requests, rows, open, loop: await open() };
}

describe("large session resume", () => {
  it("sends the stored boundary and exact suffix with the original cache key and saves the follow-up", async () => {
    const { file, source, requests, rows, loop, open, sessions, snapshot } = await fixture();
    expect(requests).toHaveLength(0);
    expect(loop.getHistory().getMessages()).toEqual([]);
    await expect(sessions.saveSession(id, [])).rejects.toThrow("resume required");
    await expect(sessions.appendSessionProgress(id, [])).rejects.toThrow("resume required");
    expect(readFileSync(file, "utf8") === source).toBe(true);
    await loop.runTurn("new question", undefined, undefined, userKeyboardTurn());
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

  it("keeps a committed boundary through metadata failure and preserves an earlier checkpoint on retry", async () => {
    const { loop, file, sessions, rows, snapshot, open } = await fixture();
    await sessions.saveCheckpointSnapshot(id, 2, [{ role: "user", content: "older" }]);
    const old = readFileSync(snapshot(2));
    vi.spyOn(sessions, "saveSessionMetadata").mockRejectedValueOnce(new Error("metadata unavailable"));
    await prepareLargeResume(loop, id, new AbortController().signal);
    await prepareLargeResume(loop, id, new AbortController().signal);
    expect(readFileSync(snapshot(2))).toEqual(old);
    expect(existsSync(snapshot(3))).toBe(true);
    expect(statSync(file).size).toBeLessThan(1024 * 1024);
    const resumed = await open();
    expect(resumed.compactNum).toBe(3);
    expect(resumed.getHistory().getMessages()).toMatchObject(rows);
  });
});
