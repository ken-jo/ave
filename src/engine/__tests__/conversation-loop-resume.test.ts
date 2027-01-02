import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { describe, it, expect, onTestFinished, vi } from "vitest";
import * as hostResources from "../../main/host-resources.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { ConversationLoopDeps } from "../conversation-loop.js";
import type { GenericMessage } from "../llm/types.js";
import { estimateMessagesTokens } from "../auto-compact.js";
import { withSummaryBoundary } from "../structured-compact.js";
import { wireHookSystem } from "../../boot/steps/hook-system-wiring.js";
import { t } from "../../i18n/index.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import {
  makeConversationLoopDeps,
  makeConversationLoopLongHistory,
  makeConversationLoopMemoryManager,
  makeConversationLoopSettings,
} from "./conversation-loop-test-helpers.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { SessionRepository } from "../../memory/session-repository.js";
import { WindowsSessionRepository } from "../../memory/session-repository-win32.js";
import { loadHookRuntimePolicy, type HookRuntimePolicy } from "../../hooks/hook-source-policy.js";
import { listHookTrustState } from "../../hooks/hook-trust-commands.js";
import * as windowsPathFacts from "../../shared/windows-path-facts.js";
import { resolveWindowsPathKindHelper } from "../../main/windows-paths/path-kind-launcher.js";
import { readWindowsAdminPolicy } from "../../shared/windows-admin-policy.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { unregisterHostResources } from "../../__tests__/support/source-host-resources.js";
import { storedMetadata } from "../../__tests__/support/stored-metadata.js";

const RESUME_SESSION_ID = "08001f8f-a6f5-4bb9-820d-df1e8366af93";
const resumeMemory = (storedMessages: GenericMessage[] | null = null) =>
  makeConversationLoopMemoryManager(storedMessages, RESUME_SESSION_ID);
const resumeDeps = (overrides: Partial<ConversationLoopDeps> = {}) =>
  makeConversationLoopDeps({
    settingsService: makeConversationLoopSettings(true, "gpt-4o", "openai"),
    memoryManager: resumeMemory(),
    ...overrides,
  });

type CaptureExplicit = NonNullable<ConversationLoopDeps["memoryCaptureService"]>["captureExplicit"];

function createRememberCommandLoop(captureExplicit: CaptureExplicit) {
  const saveMemory = vi.fn();
  const memoryManager = {
    ...resumeMemory(),
    saveMemory,
  } as unknown as ConversationLoopDeps["memoryManager"];
  const memoryCaptureService: NonNullable<ConversationLoopDeps["memoryCaptureService"]> = { captureExplicit };
  const provider = {
    vendor: "openai" as const,
    streamTurn: async function* () {  },
  };
  const loop = new ConversationLoop(resumeDeps({ memoryManager, memoryCaptureService }));
  (loop as unknown as { provider: typeof provider }).provider = provider;
  return {
    loop,
    saveMemory,
  };
}

describe("ConversationLoop.resetAndResume", () => {
  it("keeps listing order when switching away from an unchanged conversation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-session-order-"));
    const sessions = new SessionRepository({ aveDir: dir });
    const olderId = "aaaaaaaa-1111-2222-3333-444444444444";
    const newerId = "bbbbbbbb-1111-2222-3333-444444444444";
    const messages: GenericMessage[] = [{ role: "user", content: "Saved conversation", meta: { messageId: "row-first" } }];
    try {
      await sessions.saveSession(olderId, messages);
      await sessions.saveSession(newerId, messages);
      const olderPath = join(dir, "sessions", `${olderId}.jsonl`);
      const newerPath = join(dir, "sessions", `${newerId}.jsonl`);
      const olderTime = new Date("2020-01-01T00:00:00Z");
      const newerTime = new Date("2020-01-02T00:00:00Z");
      utimesSync(olderPath, olderTime, olderTime);
      utimesSync(newerPath, newerTime, newerTime);
      const before = sessions.listSessions().map(({ id }) => id);
      expect(before).toEqual([newerId, olderId]);
      const memoryManager = { ...resumeMemory(), sessions } as ConversationLoopDeps["memoryManager"];
      const loop = new ConversationLoop(resumeDeps({ memoryManager }));
      expect(await loop.loadSession(olderId)).toBe(true);
      const save = vi.spyOn(sessions, "saveSession");

      expect(await loop.loadSession(newerId)).toBe(true);
      expect(save).toHaveBeenCalledWith(olderId, messages);
      await Promise.all(save.mock.results.map(({ value }) => value));

      expect(statSync(olderPath).mtimeMs).toBe(olderTime.getTime());
      expect(sessions.listSessions().map(({ id }) => id)).toEqual(before);
    } finally {
      sessions.closeSearchIndex();
      await cleanupTmpDir(dir);
    }
  });

  it.each([["base", SessionRepository], ["Windows", WindowsSessionRepository]] as const)("does not write a deleted open conversation back when the window moves on (%s repository)", async (_name, Repository) => {
    const dir = mkdtempSync(join(tmpdir(), "ave-session-deleted-open-"));
    const sessions = new Repository({ aveDir: dir });
    const openId = "cccccccc-1111-2222-3333-444444444444";
    const messages: GenericMessage[] = [{ role: "user", content: "Open conversation", meta: { messageId: "row-open" } }];
    try {
      await sessions.saveSession(openId, messages);
      const memoryManager = { ...resumeMemory(), sessions } as ConversationLoopDeps["memoryManager"];
      const loop = new ConversationLoop(resumeDeps({ memoryManager }));
      expect(await loop.loadSession(openId)).toBe(true);
      // The host clears the deletion marker once no schedule refers to the conversation.
      sessions.setSessionDeletingHandler(async (sessionId, removeArtifacts) => {
        try {
          await removeArtifacts();
        } finally {
          await sessions.pruneSessionDeletionMarkers(new Set(), sessionId);
        }
      });
      await sessions.deleteSession(openId);
      loop.discardDeletedSession(openId);
      expect(loop.holdsDeletedSession()).toBe(true);
      const save = vi.spyOn(sessions, "saveSession");

      await loop.newConversation("main");
      await Promise.allSettled(save.mock.results.map(({ value }) => value));
      expect(loop.holdsDeletedSession()).toBe(false);

      expect(existsSync(join(dir, "sessions", `${openId}.jsonl`))).toBe(false);
      expect(sessions.listSessions().map(({ id }) => id)).not.toContain(openId);
    } finally {
      sessions.closeSearchIndex();
      await cleanupTmpDir(dir);
    }
  });

  it("stops refusing turns once it loads another conversation after a delete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-session-deleted-load-"));
    const sessions = new SessionRepository({ aveDir: dir });
    const openId = "dddddddd-1111-2222-3333-444444444444";
    const otherId = "eeeeeeee-1111-2222-3333-444444444444";
    const messages: GenericMessage[] = [{ role: "user", content: "Kept conversation", meta: { messageId: "row-kept" } }];
    try {
      await sessions.saveSession(openId, messages);
      await sessions.saveSession(otherId, messages);
      const memoryManager = { ...resumeMemory(), sessions } as ConversationLoopDeps["memoryManager"];
      const loop = new ConversationLoop(resumeDeps({ memoryManager }));
      expect(await loop.loadSession(openId)).toBe(true);
      expect(loop.holdsDeletedSession()).toBe(false);
      loop.discardDeletedSession(otherId);
      expect(loop.holdsDeletedSession()).toBe(false);
      await sessions.deleteSession(openId);
      loop.discardDeletedSession(openId);
      expect(loop.holdsDeletedSession()).toBe(true);
      await expect(loop.runTurn("next")).rejects.toThrow("session-changed");
      expect(existsSync(join(dir, "sessions", `${openId}.jsonl`))).toBe(false);

      expect(await loop.loadSession(otherId)).toBe(true);
      expect(loop.holdsDeletedSession()).toBe(false);
    } finally {
      sessions.closeSearchIndex();
      await cleanupTmpDir(dir);
    }
  });

  it("rebinds standalone step spans to the resumed session using the injected provider", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    try {
      const loop = new ConversationLoop(resumeDeps({
        memoryManager: resumeMemory([{ role: "user", content: "private-history" }]),
        tracer: provider.getTracer("test"),
      }));
      loop.tracer.step("REQUEST_ENTRY");
      const initialId = loop.getSessionId();
      expect((await loop.resetAndResume(RESUME_SESSION_ID)).ok).toBe(true);
      loop.tracer.step("POST_TURN");
      expect(exporter.getFinishedSpans().map(span => span.attributes["ave.session_id"]))
        .toEqual([initialId, RESUME_SESSION_ID]);
    } finally {
      await provider.shutdown();
    }
  });

  it("refuses a session the host reports as held by another loop", async () => {
    const mem = resumeMemory([{ role: "user", content: "hello" }]);
    const readSession = vi.spyOn(mem.sessions, "loadSession");
    const held = vi.fn((sessionId: string) => sessionId === RESUME_SESSION_ID);
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem, sessionHeldElsewhere: held }));

    expect((await loop.resetAndResume(RESUME_SESSION_ID)).ok).toBe(false);
    expect(await loop.loadSession(RESUME_SESSION_ID)).toBe(false);
    expect(readSession).not.toHaveBeenCalled();

    held.mockReturnValue(false);
    expect(await loop.loadSession(RESUME_SESSION_ID)).toBe(true);
  });

  it("returns ok:false for unknown session", async () => {
    const loop = new ConversationLoop(resumeDeps({ memoryManager: resumeMemory(null) }),
    );
    const result = await loop.resetAndResume("afeff8fc-a07a-452d-8ab3-5457c56ee572");
    expect(result.ok).toBe(false);
    expect(result.compacted).toBe(false);
    expect(result.compactedAt).toBeNull();
    expect(result.removedMessageCount).toBe(0);
  });

  it("loads history and resets cumulativeUsage", async () => {
    const history: GenericMessage[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "world" },
    ];
    const mem = resumeMemory(history);
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }));

    const result = await loop.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93");

    expect(result.ok).toBe(true);
    expect(loop.getHistory().length).toBe(2);
    expect(loop.getCumulativeUsage().inputTokens).toBe(estimateMessagesTokens(history),
    );
    expect(loop.getCumulativeUsage().outputTokens).toBe(0);
  });

  it("does NOT compact short history even with autoCompact enabled", async () => {
    const history: GenericMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ];
    const mem = resumeMemory(history);
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }));

    const result = await loop.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93");

    expect(result.ok).toBe(true);
    expect(result.compacted).toBe(false);
    expect(result.compactedAt).toBeNull();
    expect(result.removedMessageCount).toBe(0);
  });

  it("does NOT compact when autoCompact is disabled", async () => {
    const history = makeConversationLoopLongHistory(20);
    const mem = resumeMemory(history);
    const settings = makeConversationLoopSettings(false, "gpt-4o", "openai");
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem, settingsService: settings }),
    );

    const result = await loop.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93");

    expect(result.ok).toBe(true);
    expect(result.compacted).toBe(false);
  });

  it("session-id is updated to the resumed session", async () => {
    const history: GenericMessage[] = [{ role: "user", content: "resume me" }];
    const mem = resumeMemory(history);
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }));

    await loop.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93");
    expect(loop.getSessionId()).toBe("08001f8f-a6f5-4bb9-820d-df1e8366af93");
  });

  it("advances the session epoch for A → B → A, even when the session id repeats", async () => {
    const history: GenericMessage[] = [{ role: "user", content: "resume me" }];
    const sessionMemory = resumeMemory(history);
    const loop = new ConversationLoop(resumeDeps({
      memoryManager: {
        ...sessionMemory,
        sessions: { ...sessionMemory.sessions, saveSession: vi.fn(async () => {}) },
      } as unknown as ConversationLoopDeps["memoryManager"],
    }));
    const initialEpoch = loop.getSessionEpoch();

    expect(initialEpoch).toBe(0);

    expect(await loop.loadSession("08001f8f-a6f5-4bb9-820d-df1e8366af93")).toBe(true);
    expect(loop.getSessionEpoch()).toBe(initialEpoch + 1);

    await loop.newConversation();
    expect(loop.getSessionEpoch()).toBe(initialEpoch + 2);

    expect(await loop.loadSession("08001f8f-a6f5-4bb9-820d-df1e8366af93")).toBe(true);
    expect(loop.getSessionEpoch()).toBe(initialEpoch + 3);
  });

  it("clears prior carried-forward plugin scope when loading or creating a session", async () => {
    const history: GenericMessage[] = [{ role: "user", content: "resume me" }];
    const sessionMemory = resumeMemory(history);
    const loop = new ConversationLoop(resumeDeps({
      memoryManager: {
        ...sessionMemory,
        sessions: { ...sessionMemory.sessions, saveSession: vi.fn(async () => {}) },
      } as unknown as ConversationLoopDeps["memoryManager"],
    }));
    const state = loop as unknown as { lastTurnScope: Set<string> | null };

    state.lastTurnScope = new Set(["previous-plugin"]);
    expect(await loop.loadSession("08001f8f-a6f5-4bb9-820d-df1e8366af93")).toBe(true);
    expect(state.lastTurnScope).toBeNull();

    state.lastTurnScope = new Set(["loaded-plugin"]);
    await loop.newConversation();
    expect(state.lastTurnScope).toBeNull();
  });

  it("does not load or merge parent transcript when resuming a child session", async () => {
    const childHistory: GenericMessage[] = [{ role: "user", content: "child only" },
    ];
    const parentHistory: GenericMessage[] = [{ role: "user", content: "parent should not load" },
    ];
    const sessionMemory = resumeMemory(null);
    const mem = {
      ...sessionMemory,
      sessions: {
        ...sessionMemory.sessions,
        loadSession: vi.fn((id: string) => {
          if (id === "3e323a73-28d0-4dce-8229-3b0eca68d32a") return childHistory;
          if (id === "a1bdc27a-c758-4a74-8955-5e9188412366") return parentHistory;
          return null;
        }),
        readSessionMetadataStrict: vi.fn((id: string) => {
          if (id === "3e323a73-28d0-4dce-8229-3b0eca68d32a") {
            return storedMetadata({
              parentSessionId: "a1bdc27a-c758-4a74-8955-5e9188412366",
              summaryPreamble: "요약된 부모 맥락",
            });
          }
          return storedMetadata(null);
        }),
      },
    } as unknown as ConversationLoopDeps["memoryManager"];
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }),
    );

    const result = await loop.resetAndResume("3e323a73-28d0-4dce-8229-3b0eca68d32a");

    expect(result.ok).toBe(true);
    expect(mem.sessions.loadSession).toHaveBeenCalledTimes(1);
    expect(mem.sessions.loadSession).toHaveBeenCalledWith("3e323a73-28d0-4dce-8229-3b0eca68d32a");
    expect(mem.sessions.loadSession).not.toHaveBeenCalledWith("a1bdc27a-c758-4a74-8955-5e9188412366");
    // Reload child rows behind their copied-summary boundary; never merge the parent transcript.
    const [boundary, ...rows] = loop.getHistory().getMessages();
    expect(boundary!.meta?.compactBoundary).toBe(true);
    expect(String(boundary!.content)).toContain("요약된 부모 맥락");
    expect(rows).toMatchObject(childHistory);
    expect(rows).toHaveLength(childHistory.length);
  });

  it("gives an older fork with a metadata-only summary a boundary row on load, once", async () => {
    const history: GenericMessage[] = [
      { role: "user", content: "forked question" },
      { role: "assistant", content: "forked answer" },
    ];
    const sessionMemory = resumeMemory(history);
    const mem = {
      ...sessionMemory,
      sessions: {
        ...sessionMemory.sessions,
        readSessionMetadataStrict: vi.fn(() => storedMetadata({
          summaryPreamble: "FORK-SUMMARY",
          branchedFromCompactNum: 3,
          branchedAt: "2026-10-01T00:00:00.000Z",
        })),
      },
    } as unknown as ConversationLoopDeps["memoryManager"];
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }));

    expect((await loop.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93")).ok).toBe(true);
    const loaded = loop.getHistory().getMessages();
    expect(loaded).toHaveLength(3);
    expect(loaded[0]!.meta).toMatchObject({ compactBoundary: true, compactNum: 3 });
    expect(String(loaded[0]!.content)).toContain("<prior-context-summary>\nFORK-SUMMARY\n</prior-context-summary>");
    expect(loaded.slice(1).map((m) => m.content)).toEqual(["forked question", "forked answer"]);

    const again = new ConversationLoop(resumeDeps({
      memoryManager: { ...mem, sessions: { ...mem.sessions, loadSession: vi.fn(() => loaded) } } as unknown as ConversationLoopDeps["memoryManager"],
    }));
    expect((await again.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93")).ok).toBe(true);
    expect(again.getHistory().getMessages()).toHaveLength(3);
  });

  it("writes a metadata-only compaction summary into the latest boundary row on load", async () => {
    const history: GenericMessage[] = [
      { role: "user", content: "[old marker]", meta: { compactBoundary: true, compactNum: 2 } },
      { role: "user", content: "next question" },
    ];
    const sessionMemory = resumeMemory(history);
    const mem = {
      ...sessionMemory,
      sessions: { ...sessionMemory.sessions, readSessionMetadataStrict: vi.fn(() => storedMetadata({ summaryPreamble: "SUMMARY-OF-REMOVED-TURNS" })) },
    } as unknown as ConversationLoopDeps["memoryManager"];
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }));

    const result = await loop.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93");

    expect(result.ok).toBe(true);
    const [boundary, next] = loop.getHistory().getMessages();
    expect(boundary!.content).toContain("<prior-context-summary>\nSUMMARY-OF-REMOVED-TURNS\n</prior-context-summary>");
    expect(boundary!.meta?.compactBoundary).toBe(true);
    expect(next!.content).toBe("next question");
  });

  it("sets cumulativeUsage estimate on resume for the next token preflight", async () => {
    const msgs: GenericMessage[] = [];
    for (let i = 0; i < 50; i++) {
      msgs.push({ role: i % 2 === 0 ? "user" : "assistant", content: "y".repeat(10_000),
      });
    }
    const mem = resumeMemory(msgs);
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }));

    const result = await loop.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93");
    expect(result.ok).toBe(true);
    expect(loop.getCumulativeUsage().inputTokens).toBe(estimateMessagesTokens(msgs),
    );
    // Resume defers compaction to token preflight on the next turn.
    expect(result.compacted).toBe(false);
  });

  it("hydrates the context-fill SOT from the latest persisted turnSummary on resume", async () => {
    const msgs: GenericMessage[] = [
      { role: "user", content: "old question" },
      {
        role: "assistant",
        content: "old answer",
        meta: {
          turnSummary: {
            turnDurationMs: 1_000,
            toolCount: 0,
            cumulativeToolMs: 0,
            tokensIn: 123_456,
            freshInputTokens: 10_000,
            tokensOut: 900,
          },
        },
      },
    ];
    const mem = resumeMemory(msgs);
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }));

    const result = await loop.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93");

    expect(result.ok).toBe(true);
    expect((loop as unknown as { lastContextInputTokens: number }).lastContextInputTokens,
    ).toBe(123_456);
    expect((loop as unknown as { lastRoundProviderInputTokens: number }).lastRoundProviderInputTokens,
    ).toBe(0);
  });

  it("hydrates post-compact context SOT ahead of preserved pre-compact turnSummary", async () => {
    const msgs: GenericMessage[] = [
      {
        role: "user",
        content: "[compact boundary stub]",
        meta: {
          checkpointMeta: {
            removedMessages: 10,
            freedTokens: 90_000,
            compactNum: 1,
            trigger: "auto-compact",
            contextTokensAfter: 40_000,
          },
        },
      },
      {
        role: "assistant",
        content: "preserved old answer",
        meta: {
          turnSummary: {
            turnDurationMs: 1_000,
            toolCount: 0,
            cumulativeToolMs: 0,
            tokensIn: 123_456,
            freshInputTokens: 10_000,
            tokensOut: 900,
          },
        },
      },
    ];
    const mem = resumeMemory(msgs);
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }));

    const result = await loop.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93");

    expect(result.ok).toBe(true);
    expect((loop as unknown as { lastContextInputTokens: number }).lastContextInputTokens,
    ).toBe(40_000);
  });

  it("hydrates newer post-compact turnSummary ahead of an older checkpoint carrier", async () => {
    const msgs: GenericMessage[] = [
      {
        role: "user",
        content: "[compact boundary stub]",
        meta: {
          createdAt: 2_000,
          checkpointMeta: {
            removedMessages: 10,
            freedTokens: 90_000,
            compactNum: 1,
            trigger: "auto-compact",
            contextTokensAfter: 40_000,
          },
        },
      },
      {
        role: "assistant",
        content: "post-compact answer",
        meta: {
          createdAt: 3_000,
          turnSummary: {
            turnDurationMs: 1_000,
            toolCount: 0,
            cumulativeToolMs: 0,
            tokensIn: 60_000,
            freshInputTokens: 12_000,
            tokensOut: 900,
          },
        },
      },
    ];
    const mem = resumeMemory(msgs);
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }));

    const result = await loop.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93");

    expect(result.ok).toBe(true);
    expect((loop as unknown as { lastContextInputTokens: number }).lastContextInputTokens,
    ).toBe(60_000);
  });

  it.each(["plain", "compacted"])("passes all resumed rows and the new turn under the same session cache key (%s)", async (kind) => {
    const tail = makeConversationLoopLongHistory(96);
    // Keep an earlier tool pair outside the most recent display page.
    tail.splice(1, 0,
      { role: "assistant", content: "", toolCalls: [{ id: "earlier", name: "lookup", input: { item: "first" } }] },
      { role: "tool_result", toolUseId: "earlier", toolName: "lookup", content: "earlier result" },
    );
    const history: GenericMessage[] = kind === "compacted" ? withSummaryBoundary(tail, {
      compactNum: 3, summary: "Stored context before the retained turns",
    }) : [
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer" },
    ];
    history.forEach((row, index) => { row.meta = { ...row.meta, messageId: `saved-${index}` }; });
    const mem = resumeMemory(structuredClone(history));
    const loop = new ConversationLoop(resumeDeps({
      memoryManager: mem,
      settingsService: makeConversationLoopSettings(false, "gpt-4o", "openai"),
    }));
    const requests: { messages: GenericMessage[]; promptCacheKey?: string }[] = [];
    const fakeProvider = {
      vendor: "openai" as const,
      streamTurn: async function* ({ messages, promptCacheKey }: { messages: GenericMessage[]; promptCacheKey?: string }) {
        requests.push({ messages: structuredClone(messages), promptCacheKey });
        yield { type: "text_delta" as const, text: "new answer" };
        yield { type: "message_complete" as const };
      },
    };
    (loop as unknown as { provider: typeof fakeProvider }).provider = fakeProvider;

    expect(await loop.resetAndResume(RESUME_SESSION_ID)).toMatchObject({ ok: true, compacted: false, removedMessageCount: 0 });
    expect(loop.getHistory().getMessages()).toEqual(history);
    expect(loop.getHistory().getUserQuoteTexts(RESUME_SESSION_ID)).toEqual([]);
    expect(loop.getCumulativeUsage().inputTokens).toBe(estimateMessagesTokens(history));
    expect(requests).toHaveLength(0);
    await loop.runTurn("new question", undefined, undefined, userKeyboardTurn());
    expect(requests).toHaveLength(1);
    const [request] = requests;
    if (!request) throw new Error("Expected a resumed request");
    expect(request.promptCacheKey).toBe(RESUME_SESSION_ID);
    const expected = history.map((row, index) => {
      if (row.role !== "tool_result") return row;
      // The stored ID stays in history. Tool result metadata is host-only.
      expect(request.messages[index]).not.toHaveProperty("meta");
      const { meta: _meta, ...wire } = row;
      return wire;
    });
    expect(request.messages).toMatchObject([...expected, { role: "user", content: "new question" }]);
  });

  it("does not dispatch slash commands from non-keyboard origin", async () => {
    const loop = new ConversationLoop(resumeDeps());
    const result = await loop.handleCommand("compact", "", "plugin-emitted");

    expect(result.text).toContain("비키보드 출처의 slash command는 실행하지 않습니다.",
    );
  });

  it("sends a non-keyboard slash turn to the model instead of compacting", async () => {
    const loop = new ConversationLoop(resumeDeps());
    const manualCompact = vi.spyOn(loop, "manualCompact");
    const handleCommand = vi.spyOn(loop, "handleCommand");
    const streamTurn = vi.fn(async function* () {});
    (loop as unknown as { provider: unknown }).provider = { vendor: "openai", streamTurn };

    await loop.runTurn("/compact", undefined, undefined, { inputOrigin: "plugin-emitted" });

    expect(streamTurn).toHaveBeenCalled();
    expect(handleCommand).not.toHaveBeenCalled();
    expect(manualCompact).not.toHaveBeenCalled();
  });
});

describe("/compact <focus>", () => {
  it("hands the argument to manual compaction as the summary focus", async () => {
    const loop = new ConversationLoop(resumeDeps());
    const manualCompact = vi.spyOn(loop, "manualCompact").mockResolvedValue({
      compacted: false, compactedAt: null, summary: "noop", removedMessageCount: 0,
    });

    await loop.handleCommand("compact", " keep the release checklist ", "user-keyboard");
    await loop.handleCommand("compact", "", "user-keyboard");

    expect(manualCompact.mock.calls[0]![0]).toMatchObject({ focus: "keep the release checklist" });
    expect(manualCompact.mock.calls[1]![0]).not.toHaveProperty("focus");
  });
});

describe("ConversationLoop.manualCompact — Major Fix callbacks", () => {
  it("no-op (short history): compacted:false", async () => {
    const mem = resumeMemory();
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }));

    const result = await loop.manualCompact();

    expect(result.compacted).toBe(false);
  });

  it("manualCompact appends a checkpoint and persists summary", async () => {
    const longHistory = makeConversationLoopLongHistory(2000);
    const mem = resumeMemory(longHistory);

    const fakeSummary = [
      "## Goal", "test goal",
      "## Constraints & Preferences", "none",
      "## Progress", "- [x] done",
      "## Key Decisions", "- decided",
      "## Relevant Files", "src/foo.ts:main:edited",
      "## Next Steps", "(미정)",
      "## Critical Context", "none",
      "## Current Plan", "step 1/1",
      "## Verification State", "build pass",
      "## Open Blockers", "none",
      "## Unsafe Pending Actions", "none",
      "## Last Tool Boundary", "none",
    ].join("\n");

    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem, memoryReviewer: { review: async () => fakeSummary } }));
    await loop.resetAndResume("08001f8f-a6f5-4bb9-820d-df1e8366af93");
    (loop as unknown as { provider: unknown }).provider = { vendor: "claude", streamTurn: async function* () {} };

    const result = await loop.manualCompact();

    // manualCompact has no callbacks; verify checkpoint persistence instead.
    expect(result.compacted).toBe(true);
    expect(result.removedMessageCount).toBeGreaterThan(0);
    expect(mem.sessions.appendCheckpoint).toHaveBeenCalled();
    expect(mem.sessions.saveSessionMetadata).toHaveBeenCalled();
  });
});

describe("ConversationLoop command routing", () => {
  it("/memory lists memory entries only", async () => {
    const listMemoryEntries = vi.fn(() => [{ title: "사용자 기억", filename: "memory-note.md", content: "# 사용자 기억",
      },
    ]);
    const mem = {
      ...resumeMemory(),
      listMemoryEntries,
    } as unknown as ConversationLoopDeps["memoryManager"];
    const fakeProvider = {
      vendor: "openai" as const,
      streamTurn: async function* () {  },
    };
    const loop = new ConversationLoop(resumeDeps({ memoryManager: mem }),
    );
    (loop as unknown as { provider: typeof fakeProvider }).provider = fakeProvider;

    const result = await loop.runTurn("/memory", undefined, undefined, { ...userKeyboardTurn(),
    });

    expect(result.text).toContain("사용자 기억");
    expect(listMemoryEntries).toHaveBeenCalledOnce();
  });

  it("/remember sends the user text to captureExplicit without raw direct persistence", async () => {
    const captureExplicit = vi.fn<CaptureExplicit>(async () => ({
      status: "saved",
      op: "created",
      entry: {
        filename: "reviewed-rollout.md",
        title: "Reviewed rollout preference",
        content: "# Reviewed rollout preference\n\nUse a staged rollout.\n",
      },
    }));
    const { loop, saveMemory } = createRememberCommandLoop(captureExplicit);

    const result = await loop.runTurn("/remember retain this rollout preference", undefined, undefined, {
      ...userKeyboardTurn(),
      userMessageId: "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f",
    });

    expect(captureExplicit).toHaveBeenCalledWith({
      title: "retain this rollout preference",
      content: "retain this rollout preference",
      // The command is handled before any user row exists, so the save names its conversation only; the live notice is
      // anchored under the command's on-screen row.
      sessionId: loop.sessionId,
      anchorMessageId: "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f",
    });
    expect(saveMemory).not.toHaveBeenCalled();
    expect(result.text).toBe(t("be_conversationLoop.cmdRememberSaved", { title: "Reviewed rollout preference" }));
  });

  it("/remember returns not-saved when captureExplicit skips review", async () => {
    const captureExplicit = vi.fn<CaptureExplicit>(async () => ({
      status: "skipped",
      reason: "invalid-review",
    }));
    const { loop, saveMemory } = createRememberCommandLoop(captureExplicit);

    const result = await loop.runTurn("/remember retain this rollout preference", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(captureExplicit).toHaveBeenCalledOnce();
    expect(saveMemory).not.toHaveBeenCalled();
    expect(result.text).toBe(t("be_conversationLoop.cmdRememberNotSaved"));
  });

  it("/remember returns not-saved when captureExplicit throws", async () => {
    const captureExplicit = vi.fn<CaptureExplicit>(async () => {
      throw new Error("reviewer unavailable");
    });
    const { loop, saveMemory } = createRememberCommandLoop(captureExplicit);

    const result = await loop.runTurn("/remember retain this rollout preference", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(captureExplicit).toHaveBeenCalledOnce();
    expect(saveMemory).not.toHaveBeenCalled();
    expect(result.text).toBe(t("be_conversationLoop.cmdRememberNotSaved"));
  });

  it.each([
    { policyState: "open", activeHooks: 1 },
    { policyState: "unavailable Windows snapshot", activeHooks: 0 },
  ])("/permission hooks accept restores a boot-quarantined hook through the user-keyboard command path ($policyState)", async ({ policyState, activeHooks }) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "permission-policy-loop-hooks-"));
    const hooksDir = join(tmpDir, "hooks");
    const disabledDir = join(hooksDir, ".disabled");
    const lockfilePath = join(hooksDir, ".lockfile.json");
    try {
      let policy: HookRuntimePolicy = { allowManagedHooksOnly: false, allowedHttpHookUrls: [], httpHookAllowedEnvVars: [], managedHooks: [] };
      if (policyState === "unavailable Windows snapshot") {
        const platform = process.platform;
        const policyPath = win32.join(process.env.ProgramData ?? "C:\\test-policy", "Ave", "policy.json");
        // Exercise the native lookup without composed resources or a foreign kernel.
        const restoreResources = await unregisterHostResources();
        const snapshot = vi.spyOn(windowsPathFacts, "readWindowsDaclSnapshot").mockImplementation(async () => {
          resolveWindowsPathKindHelper();
          throw new Error("Unexpected native helper access");
        });
        try {
          setProcessPlatform("win32");
          await expect(readWindowsAdminPolicy(policyPath)).rejects.toMatchObject({
            code: "untrusted-policy", cause: { message: "host-resources-unavailable" },
          });
          policy = await loadHookRuntimePolicy(policyPath);
          expect(snapshot).toHaveBeenCalledWith(policyPath);
          expect(policy.allowManagedHooksOnly).toBe(true);
        } finally {
          setProcessPlatform(platform);
          snapshot.mockRestore();
          restoreResources();
        }
      }
      // Only after the pre-boot policy probe can the hook store use the real Windows path helper.
      if (process.platform === "win32") {
        const resources = vi.spyOn(hostResources, "getHostResources").mockReturnValue({
          resourcePath: join(process.cwd(), "resources"), isPackaged: false,
        });
        onTestFinished(() => { resources.mockRestore(); });
      }
      mkdirSync(hooksDir, { recursive: true });
      const hookPath = join(hooksDir, "pre-demo.sh");
      writeFileSync(hookPath, "#!/bin/sh\necho '{}'\n");
      chmodSync(hookPath, 0o700);
      const boot = await wireHookSystem({ hooksDir, disabledDir, lockfilePath, policy,
      });
      expect(boot.manager.size()).toBe(policy.managedHooks.length);
      expect(existsSync(join(disabledDir, "pre-demo.sh"))).toBe(true);
      const loop = new ConversationLoop(resumeDeps({
        scriptHookManager: boot.manager,
        hookTrustCommandOptions: { hooksDir, disabledDir, lockfilePath },
      }),
      );
      const fakeProvider = {
        vendor: "openai" as const,
        streamTurn: async function* () {  },
      };
      (loop as unknown as { provider: typeof fakeProvider }).provider = fakeProvider;

      const result = await loop.runTurn("/permission hooks accept pre-demo.sh", undefined, undefined, { ...userKeyboardTurn() },
      );

      expect(result.text).toContain("Hook 신뢰 등록됨: pre-demo.sh");
      expect(listHookTrustState({ hooksDir, disabledDir, lockfilePath }).active).toContainEqual(expect.objectContaining({
        fileName: "pre-demo.sh", state: "trusted",
      }));
      expect(boot.manager.size()).toBe(activeHooks + policy.managedHooks.length);
      expect(existsSync(join(hooksDir, "pre-demo.sh"))).toBe(true);
    } finally {
      await cleanupTmpDir(tmpDir);
    }
  });
});
