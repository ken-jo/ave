import "../../../../../test/renderer/setup.js";
import { describe, it, expect, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useChatState } from "../use-chat-state.js";
import type { AveApi } from "../../types.js";
import type { ChatStreamEvent } from "../../../../lib/chat-stream-state.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";

type StreamHandler = (ev: ChatStreamEvent) => void;

interface CapturedApi {
  api: AveApi;
  streamHandler: { current: StreamHandler | null };
}

function makeCapturedApi(): CapturedApi {
  const streamHandler: { current: StreamHandler | null } = { current: null };
  const noop = () => () => {};
  const api = {
    onChatStream: (h: StreamHandler) => {
      streamHandler.current = h;
      return () => {
        streamHandler.current = null;
      };
    },
    onChatFallback: noop,
    onLogEntry: noop,
    onPluginInstallProgress: noop,
    onPluginInstallResult: noop,
    onPluginUninstallResult: noop,
    chatCompact: vi.fn(async () => ({ compacted: true, removedMessageCount: 1, compactedAt: "x", summary: "ok" })),
  } as unknown as AveApi;
  return { api, streamHandler };
}

function dispatchEvent(streamHandler: { current: StreamHandler | null }, ev: ChatStreamEvent): void {
  expect(streamHandler.current).not.toBeNull();
  act(() => {
    streamHandler.current?.(ev);
  });
}

describe("useChatState — compact lifecycle scenarios", () => {
  it.each([
    { row: "busy command", before: false, kinds: ["assistant", "system"] },
    { row: "failed command", before: false, kinds: ["assistant", "system"] },
    { row: "system", before: false, kinds: ["assistant", "system"] },
    { row: "tool", before: false, kinds: ["assistant", "tool_group"] },
    { row: "stream status", before: false, kinds: ["assistant"] },
    { row: "status", before: false, kinds: ["assistant"] },
    { row: "busy command", before: true, kinds: ["system", "assistant"] },
    { row: "failed command", before: true, kinds: ["system", "assistant"] },
    { row: "system", before: true, kinds: ["system", "assistant"] },
    { row: "tool", before: true, kinds: ["tool_group", "assistant"] },
    { row: "stream status", before: true, kinds: ["assistant"] },
    { row: "status", before: true, kinds: ["assistant"] },
  ])("keeps $row and streamed text in order (row first: $before)", async ({ row, before, kinds }) => {
    vi.useFakeTimers();
    try {
      const { api, streamHandler } = makeCapturedApi();
      const { result } = renderHook(() => useChatState(api, () => {}));
      const delta = (text: string) => dispatchEvent(streamHandler, { type: "text_delta", streamId: 1, text });
      if (!before) delta("First ");
      if (row === "busy command" || row === "failed command") {
        api.chatCompact = vi.fn(async () => {
          if (row === "failed command") throw new Error("Compaction failed");
          return { compacted: false, removedMessageCount: 0, compactedAt: "x", summary: "" };
        });
        await act(async () => { await result.current.handleCompactCommand("/compact"); });
      } else if (row === "system") {
        act(() => { result.current.appendSystemEntry("System notice"); });
      } else if (row === "tool") {
        dispatchEvent(streamHandler, { type: "tool_start", streamId: 1, name: "tool", groupId: "g1", toolUseId: "t1" });
      } else if (row === "stream status") {
        dispatchEvent(streamHandler, { type: "llm_status", streamId: 1, phase: "retry", attempt: 2, maxAttempts: 5 });
      } else {
        act(() => { result.current.appendAssistantStatus("Waiting"); });
      }
      if (before) delta("First ");
      else expect(result.current.entries.map((entry) => entry.kind)).toEqual(kinds);
      delta("second");
      act(() => { vi.advanceTimersByTime(32); });
      expect(result.current.entries.map((entry) => entry.kind)).toEqual(kinds);
      expect(result.current.entries.find((entry) => entry.kind === "assistant")).toMatchObject({ text: "First second" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the checkpoint event as the only successful manual compaction history marker", async () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));
    api.chatCompact = vi.fn(async () => {
      streamHandler.current?.({ type: "compact_notice", removedMessages: 3, freedTokens: 100, summary: "Preserved decisions" });
      return { compacted: true, removedMessageCount: 3, compactedAt: "x", summary: "Preserved decisions" };
    });
    await act(async () => { await result.current.handleCompactCommand("/compact"); });
    expect(result.current.entries.filter((entry) => entry.kind === "checkpoint")).toHaveLength(1);
    expect(result.current.entries.filter((entry) => entry.kind === "system")).toHaveLength(0);
    expect(result.current.entries.find((entry) => entry.kind === "checkpoint")).toMatchObject({ summary: "Preserved decisions" });
  });

  it("S1: compact_started flips isCompacting on (StatusBar hint visible)", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    expect(result.current.isCompacting).toBe(false);

    dispatchEvent(streamHandler, {
      type: "compact_started",
      triggerSource: "estimate",
      estimatedBefore: 90_000,
      preflight: 88_000,
    } as ChatStreamEvent);

    expect(result.current.isCompacting).toBe(true);
  });

  it("S2: compact_notice with estimatedAfter writes accurate post-compact context_usage", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, { type: "compact_started" } as ChatStreamEvent);
    dispatchEvent(streamHandler, {
      type: "compact_notice",
      removedMessages: 12,
      freedTokens: 4_000,
      estimatedAfter: 50_000,
      trigger: "auto-compact",
      compactNum: 1,
    } as ChatStreamEvent);

    expect(result.current.isCompacting).toBe(false);

    const lastTwo = result.current.entries.slice(-2);
    expect(lastTwo[0]).toMatchObject({
      kind: "checkpoint",
      removedMessages: 12,
      freedTokens: 4_000,
      trigger: "auto-compact",
      compactNum: 1,
    });
    expect(lastTwo[1]).toMatchObject({
      kind: "context_usage",
      tokensIn: 50_000,
      source: "compact-estimate",
    });
  });

  it("S3: compact_notice without estimatedAfter writes checkpoint only", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    // Seed a prior turn_summary; without estimatedAfter, compact_notice must not synthesize a replacement usage estimate.
    act(() => {
      result.current.applyLoadedSession([
        { kind: "user", text: "hi" },
        { kind: "turn_summary", tokensIn: 10_000, freshInputTokens: 10_000, tokensOut: 500, turnDurationMs: 100, toolCount: 0, cumulativeToolMs: 0 } as ChatEntry,
      ]);
    });

    const before = result.current.entries.length;

    dispatchEvent(streamHandler, {
      type: "compact_notice",
      removedMessages: 5,
      freedTokens: 3_000,
      // estimatedAfter intentionally omitted
    } as ChatStreamEvent);

    expect(result.current.entries.length).toBe(before + 1);
    expect(result.current.entries.at(-1)).toMatchObject({
      kind: "checkpoint",
      removedMessages: 5,
      freedTokens: 3_000,
    });
    const lastUsage = [...result.current.entries].reverse().find(
      (e) => e.kind === "turn_summary" || e.kind === "context_usage",
    );
    expect(lastUsage?.kind).toBe("turn_summary");
    expect(lastUsage && "tokensIn" in lastUsage ? lastUsage.tokensIn : -1).toBe(10_000);
  });

  it("S4 (M2): compact_notice without estimatedAfter AND freed === 0 → checkpoint only, NO synthetic context_usage", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    act(() => {
      result.current.applyLoadedSession([
        { kind: "user", text: "hi" },
        { kind: "turn_summary", tokensIn: 9_999, freshInputTokens: 9_999, tokensOut: 100, turnDurationMs: 50, toolCount: 0, cumulativeToolMs: 0 } as ChatEntry,
      ]);
    });

    const before = result.current.entries.length;

    dispatchEvent(streamHandler, {
      type: "compact_notice",
      removedMessages: 0,
      freedTokens: 0,
    } as ChatStreamEvent);

    // Exactly one new entry — the checkpoint. No synthetic context_usage that would overwrite the existing turn_summary
    // signal.
    expect(result.current.entries.length).toBe(before + 1);
    expect(result.current.entries[result.current.entries.length - 1]).toMatchObject({
      kind: "checkpoint",
      removedMessages: 0,
      freedTokens: 0,
    });
    // The most recent usage carrier should still be the original turn_summary.
    const lastUsage = [...result.current.entries].reverse().find(
      (e) => e.kind === "turn_summary" || e.kind === "context_usage",
    );
    expect(lastUsage?.kind).toBe("turn_summary");
    expect(lastUsage && "tokensIn" in lastUsage ? lastUsage.tokensIn : -1).toBe(9_999);
  });

  it("S5 (M4): applyLoadedSession during mid-compact clears stale isCompacting", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, { type: "compact_started" } as ChatStreamEvent);
    expect(result.current.isCompacting).toBe(true);

    act(() => {
      result.current.applyLoadedSession([{ kind: "user", text: "new session" }]);
    });

    expect(result.current.isCompacting).toBe(false);
  });

  it("S5b (M4-ext): truncateToEntry during mid-compact clears stale isCompacting", () => {
    // Edit/retry rewind drops history forward of the cut point. If a pre-turn compact is mid-flight, its compact_notice will
    // land in a different streaming context — same stale-indicator race as session switch.
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    act(() => {
      result.current.applyLoadedSession([
        { kind: "user", text: "first" },
        { kind: "assistant", text: "reply" },
      ]);
    });

    dispatchEvent(streamHandler, { type: "compact_started" } as ChatStreamEvent);
    expect(result.current.isCompacting).toBe(true);

    act(() => {
      result.current.truncateToEntry(0);
    });

    expect(result.current.isCompacting).toBe(false);
  });

  it("S6 (M4): clearForNewChat during mid-compact clears stale isCompacting", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, { type: "compact_started" } as ChatStreamEvent);
    expect(result.current.isCompacting).toBe(true);

    act(() => {
      result.current.clearForNewChat();
    });

    expect(result.current.isCompacting).toBe(false);
    expect(result.current.entries).toEqual([]);
  });

  it("S7: done event clears isCompacting defensively", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, { type: "compact_started" } as ChatStreamEvent);
    dispatchEvent(streamHandler, { type: "done" } as ChatStreamEvent);

    expect(result.current.isCompacting).toBe(false);
  });

  it("S8: error event clears isCompacting defensively", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, { type: "compact_started" } as ChatStreamEvent);
    dispatchEvent(streamHandler, { type: "error", error: "boom" } as ChatStreamEvent);

    expect(result.current.isCompacting).toBe(false);
  });

  it("S9: error event propagates systemNotice for live/reload alert parity", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, {
      type: "error",
      error: "Resource not found",
      systemNotice: "stream-error",
    } as ChatStreamEvent);

    const assistant = result.current.entries.at(-1);
    expect(assistant).toMatchObject({
      kind: "assistant",
      text: "Resource not found",
      systemNotice: "stream-error",
    });
  });

  it("S9b: turn_summary requires the token fields and preserves cache breakdown", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, {
      type: "turn_summary",
      turnDurationMs: 100,
      toolCount: 0,
      cumulativeToolMs: 0,
      tokensIn: 1000,
      freshInputTokens: 700,
      tokensOut: 50,
      cacheReadTokens: 200,
      cacheWriteTokens: 100,
      vendorProvider: "claude",
      vendorModel: "claude-opus-4-6",
    } as ChatStreamEvent);

    expect(result.current.entries.at(-1)).toMatchObject({
      kind: "turn_summary",
      tokensIn: 1000,
      freshInputTokens: 700,
      tokensOut: 50,
      cacheReadTokens: 200,
      cacheWriteTokens: 100,
      vendorProvider: "claude",
      vendorModel: "claude-opus-4-6",
    });

    dispatchEvent(streamHandler, {
      type: "turn_summary",
      turnDurationMs: 100,
      toolCount: 0,
      cumulativeToolMs: 0,
      tokensIn: 2000,
      tokensOut: 50,
    } as ChatStreamEvent);

    expect(result.current.entries.filter((entry) => entry.kind === "turn_summary")).toHaveLength(1);
  });

  it("S9c: turn_summary copies only validated subscription telemetry", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, {
      type: "turn_summary",
      turnDurationMs: 100,
      toolCount: 0,
      cumulativeToolMs: 0,
      tokensIn: 1_000,
      freshInputTokens: 700,
      tokensOut: 50,
      subscriptionUsage: [
        {
          provider: "codex",
          model: "gpt-5.4",
          source: "provider-reported",
          billable: false,
          inputTokens: 700,
          outputTokens: 50,
          totalTokens: 750,
        },
        {
          provider: "codex",
          model: "gpt-5.4",
          source: "provider-reported",
          billable: false,
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          rawProviderPayload: { secret: "must-not-cross-renderer-boundary" },
        },
      ],
    } as unknown as ChatStreamEvent);

    const summary = result.current.entries.at(-1);
    expect(summary).toMatchObject({
      kind: "turn_summary",
      subscriptionUsage: [{
        provider: "codex",
        source: "provider-reported",
        billable: false,
        totalTokens: 750,
      }],
    });
    expect(summary?.kind === "turn_summary" ? summary.subscriptionUsage : []).toHaveLength(1);
  });

  it("S10: manual compact NOOP clears isCompacting and surfaces the engine summary", async () => {
    const { api, streamHandler } = makeCapturedApi();
    api.chatCompact = vi.fn(async () => ({
      compacted: false,
      compactedAt: null,
      removedMessageCount: 0,
      summary: "LLM provider 미구성 — 압축 실행 불가.",
    }));
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, { type: "compact_started" } as ChatStreamEvent);
    await act(async () => {
      const handled = await result.current.handleCompactCommand("/compact");
      expect(handled).toBe(true);
    });

    expect(result.current.isCompacting).toBe(false);
    expect(result.current.entries.at(-1)).toMatchObject({
      kind: "system",
      text: "LLM provider 미구성 — 압축 실행 불가.",
    });
  });

  it("S10b: /compact passes the rest of the line as the summary focus", async () => {
    const { api } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    await act(async () => {
      await result.current.handleCompactCommand("/compact   the auth migration  ");
    });
    await act(async () => {
      await result.current.handleCompactCommand("/compact");
    });

    expect(api.chatCompact).toHaveBeenNthCalledWith(1, "the auth migration");
    expect(api.chatCompact).toHaveBeenNthCalledWith(2, undefined);
  });

  it("S11: only the exact /compact command is intercepted", async () => {
    const { api } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    await act(async () => {
      const handled = await result.current.handleCompactCommand("/compactfoo");
      expect(handled).toBe(false);
    });

    expect(api.chatCompact).not.toHaveBeenCalled();
  });

  it("S12 (#916): compact_started with triggerSource=force-recover exposes compactTriggerSource", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    expect(result.current.compactTriggerSource).toBeNull();

    dispatchEvent(streamHandler, {
      type: "compact_started",
      triggerSource: "force-recover",
      estimatedBefore: 90_000,
      preflight: 88_000,
    } as ChatStreamEvent);

    expect(result.current.isCompacting).toBe(true);
    expect(result.current.compactTriggerSource).toBe("force-recover");
  });

  it("S12b: compact_started with triggerSource=rate-limit exposes compactTriggerSource", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, {
      type: "compact_started",
      triggerSource: "rate-limit",
      estimatedBefore: 45_096,
      preflight: 0,
    } as ChatStreamEvent);

    expect(result.current.isCompacting).toBe(true);
    expect(result.current.compactTriggerSource).toBe("rate-limit");
  });

  it("S13 (#916): compact_notice clears compactTriggerSource", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, {
      type: "compact_started",
      triggerSource: "force-recover",
      estimatedBefore: 90_000,
      preflight: 88_000,
    } as ChatStreamEvent);

    expect(result.current.compactTriggerSource).toBe("force-recover");

    dispatchEvent(streamHandler, {
      type: "compact_notice",
      removedMessages: 10,
      freedTokens: 5_000,
    } as ChatStreamEvent);

    expect(result.current.isCompacting).toBe(false);
    expect(result.current.compactTriggerSource).toBeNull();
  });

  it("S14 (#916): done event clears compactTriggerSource defensively", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, {
      type: "compact_started",
      triggerSource: "force-recover",
    } as ChatStreamEvent);

    expect(result.current.compactTriggerSource).toBe("force-recover");

    dispatchEvent(streamHandler, { type: "done" } as ChatStreamEvent);

    expect(result.current.compactTriggerSource).toBeNull();
  });

  it("S14b: error event clears compactTriggerSource defensively", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, {
      type: "compact_started",
      triggerSource: "rate-limit",
      estimatedBefore: 45_096,
      preflight: 0,
    } as ChatStreamEvent);

    expect(result.current.compactTriggerSource).toBe("rate-limit");

    dispatchEvent(streamHandler, { type: "error", error: "compact failed" } as ChatStreamEvent);

    expect(result.current.isCompacting).toBe(false);
    expect(result.current.compactTriggerSource).toBeNull();
  });

  it("S15 (#917): recovery_exhausted event sets isRecoveryExhausted", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    expect(result.current.isRecoveryExhausted).toBe(false);

    dispatchEvent(streamHandler, { type: "recovery_exhausted" } as ChatStreamEvent);

    expect(result.current.isRecoveryExhausted).toBe(true);
  });

  it("S16 (#917): clearForNewChat resets isRecoveryExhausted", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, { type: "recovery_exhausted" } as ChatStreamEvent);
    expect(result.current.isRecoveryExhausted).toBe(true);

    act(() => {
      result.current.clearForNewChat();
    });

    expect(result.current.isRecoveryExhausted).toBe(false);
  });

  it("S17 (#917): clearForNewChat also resets compactTriggerSource", () => {
    const { api, streamHandler } = makeCapturedApi();
    const { result } = renderHook(() => useChatState(api, () => {}));

    dispatchEvent(streamHandler, {
      type: "compact_started",
      triggerSource: "force-recover",
    } as ChatStreamEvent);
    expect(result.current.compactTriggerSource).toBe("force-recover");

    act(() => {
      result.current.clearForNewChat();
    });

    expect(result.current.compactTriggerSource).toBeNull();
    expect(result.current.isCompacting).toBe(false);
  });
});


describe("nonterminal compaction failure transcript", () => {
  it("clears compaction progress and retains subsequent text on the same stream", () => {
    const { api, streamHandler } = makeCapturedApi();
    const notify = vi.fn();
    const { result } = renderHook(() => useChatState(api, notify));
    dispatchEvent(streamHandler, { type: "text_delta", streamId: 1, text: "Before " });
    dispatchEvent(streamHandler, { type: "compact_started", streamId: 1 });
    dispatchEvent(streamHandler, { type: "compact_failed", streamId: 1 });
    expect(result.current.isCompacting).toBe(false);
    expect(result.current.entries.some((entry) => entry.kind === "system" && /압축 모델|compaction model/.test(entry.text))).toBe(true);
    dispatchEvent(streamHandler, { type: "text_delta", streamId: 1, text: "after" });
    dispatchEvent(streamHandler, { type: "done", streamId: 1 });
    expect(result.current.entries).toContainEqual(expect.objectContaining({ kind: "assistant", text: "Before after", streaming: false }));
    expect(notify).not.toHaveBeenCalled();
  });
});
