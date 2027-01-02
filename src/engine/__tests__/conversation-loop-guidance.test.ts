// Rejected guidance must stay visible to the caller; capped turns report unapplied entries.
import { requiredFixture } from "../../__tests__/support/required-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConversationInputBinding, createConversationInputSteerer } from "../../ipc/handlers/conversation-input.js";
import { runStreamedTurn } from "../../ipc/handlers/chat-stream.js";
import { createConversationActivityCoordinator } from "../conversation-activity-coordinator.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { GenericMessage, LLMProvider, StreamEvent } from "../llm/types.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { endTurnScript } from "./conversation-loop-test-helpers.js";
import { makeBasicConversationLoopDeps, registerHeldBackServer } from "./support/conversation-loop-fixtures.js";
import { streamedKeyboardTurn, userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { wrapChildReportForParentJudgment } from "../a2a-subagent-message-codec.js";
import { formatAppMessageEnvelope } from "../../shared/mcp-app-message-source.js";
import { resolveConversationTitle } from "../../shared/conversation-title.js";
import { t } from "../../i18n/runtime.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";

class FakeProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  private index = 0;
  readonly requests: GenericMessage[][] = [];
  // Queue after the controller is set, before the first stream event.
  beforeNextTurn?: () => void;

  constructor(private readonly turns: StreamEvent[][]) {}

  async *streamTurn(params: Parameters<LLMProvider["streamTurn"]>[0]): AsyncIterable<StreamEvent> {
    this.requests.push(params.messages.map((message) => ({ ...message })));
    this.beforeNextTurn?.();
    this.beforeNextTurn = undefined;
    yield* this.turns[this.index++] ?? [];
  }
}

function makeLoop(
  provider: LLMProvider,
  overrides: Record<string, unknown> = {},
  configureTools?: (toolRegistry: ToolRegistry) => void,
): ConversationLoop {
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createDynamicTool({
    name: "noop_tool",
    description: "no-op",
    source: "builtin",
    category: "read",
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: "ok", isError: false }),
  }),
  );
  configureTools?.(toolRegistry);
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    toolRegistry,
    ...overrides,
  }));
  (loop as { provider: LLMProvider | null }).provider = provider;
  return loop;
}

function getHistory(loop: ConversationLoop) {
  return (loop as unknown as { history: { getMessages: () => Array<{ role: string; content: unknown; meta?: { failedTurn?: true } }> };
    }).history.getMessages();
}

function cloneHistoryLikeAppliedCompaction(loop: ConversationLoop): void {
  const history = (loop as unknown as {
    history: {
      getMessages: () => GenericMessage[];
      restore: (messages: GenericMessage[]) => void;
    };
  }).history;
  history.restore(history.getMessages().map((message) => ({
    ...message,
    ...(message.meta ? { meta: { ...message.meta } } : {}),
  })),
  );
}

class DeferredGate<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T | PromiseLike<T>) => void;
  reject!: (reason?: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

describe("ConversationLoop guidance queue + boundary inject", () => {
  it("withholds an answer receipt when guidance extends an answer into a failing request", async () => {
    const provider = new FakeProvider([
      ...endTurnScript("Answer before guidance"),
      [{ type: "error", error: "Follow-up request failed" }],
    ]);
    const loop = makeLoop(provider);
    provider.beforeNextTurn = () => {
      expect(loop.queueGuidanceWithDisposition("Revise the answer", {})).toBe("queued");
    };
    const sink = vi.fn();
    await expect(runStreamedTurn(loop, "Question", sink, streamedKeyboardTurn(loop)))
      .resolves.toMatchObject({ stopReason: "stream-error" });
    expect(sink).toHaveBeenCalledWith(expect.objectContaining({
      kind: "assistant.round.completed",
      round: expect.objectContaining({ text: "Answer before guidance", continuesForGuidance: true }),
    }));
    expect(sink).toHaveBeenCalledWith(expect.objectContaining({ kind: "turn.error" }));
    expect(sink).toHaveBeenLastCalledWith({ kind: "turn.completed" });
  });

  it.each([
    ["queue", "끝나면 요약", "after the turn"], ["steer", "끝나면 요약", "in the turn"],
    ["steer", "long line\n".repeat(1000).trim(), "after the turn"],
  ] as const)("delivers busy %s input %# whole %s", async (mode, text, boundary) => {
    const provider = new FakeProvider([
      ...endTurnScript("Initial response completed."),
      ...endTurnScript("Follow-up delivered."),
    ]);
    const loop = makeLoop(provider);
    const rounds = vi.fn();
    const injected = vi.fn();
    let active: ReturnType<ConversationLoop["runTurn"]> | null = null;
    let followUp: Promise<unknown> | undefined;
    const binding = new ConversationInputBinding(() => loop.getSessionEpoch(), {
      getSessionId: () => loop.getSessionId(),
      isBusy: () => active !== null,
      isTurnRunning: () => active !== null,
      isCurrent: () => true,
      isHeld: () => false,
      isReady: () => true,
      publish: () => {},
      steer: createConversationInputSteerer(loop, () => active, input => input, () => binding.reconcile()),
      send: (claim, admission) => {
        expect(admission.canEnter()).toBe(true);
        admission.enter();
        active = followUp = loop.runTurn(claim.rows[0].text, {}, undefined, { inputOrigin: "queue-auto" });
        return true;
      },
    });
    provider.beforeNextTurn = () => {
      expect(binding.command({ kind: "add", mode, text, generation: binding.current().generation }, false).ok).toBe(true);
      expect(provider.requests).toHaveLength(1);
    };
    active = loop.runTurn("Start the first response", { onAssistantRound: rounds, onGuidanceInjected: injected }, undefined, userKeyboardTurn());
    const result = await active;
    active = null;
    binding.observeOutcome(result);
    binding.reconcile();
    await followUp;
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.findLast(row => row.role === "user")?.content).toBe(text);
    expect(binding.current().snapshot().rows).toEqual([]);
    if (boundary === "in the turn") {
      expect(result.text).toBe("Follow-up delivered.");
      expect(rounds.mock.calls[0]?.[0]).toMatchObject({ stopReason: "end_turn", continuesForGuidance: true });
      expect(injected).toHaveBeenCalledWith(text, expect.objectContaining({ steering: true }));
    } else {
      expect(result.text).toBe("Initial response completed.");
      expect(injected).not.toHaveBeenCalled();
    }
  });

  it.each(["single", "mixed"])("reports only the expired app steer from a %s handoff when the turn ends", async batch => {
    const provider = new FakeProvider(endTurnScript("Initial response completed."));
    const loop = makeLoop(provider);
    const activity = createConversationActivityCoordinator();
    const send = vi.fn(() => false);
    const dropped = vi.fn();
    const expiredText = "Include the earlier example";
    const liveText = "Keep the answer short";
    let held = batch === "mixed";
    const binding = new ConversationInputBinding(() => loop.getSessionEpoch(), {
      getSessionId: () => loop.getSessionId(),
      isBusy: activity.isBusy,
      isTurnRunning: () => activity.activeTurn() !== null,
      isCurrent: () => true,
      isHeld: () => held,
      isReady: () => true,
      publish: () => {},
      steer: createConversationInputSteerer(loop, activity.activeTurn, input => input, () => binding.reconcile()),
      send,
    });
    binding.observe(activity.onAdmissionOpen(binding.reconcile), activity.onTurnOutcome(result => binding.observeOutcome(result)));
    const queue = binding.current();
    const add = (text: string, appSource?: string) =>
      binding.command({ kind: "add", mode: "steer", text, generation: queue.generation, ...(appSource === undefined ? {} : { appSource }) }, true);
    const now = vi.spyOn(Date, "now");
    try {
      const result = await activity.trackTurn(() => loop.runTurn("Start", {
        onAssistantRound: () => {
          // This round has already decided to end. The steer reaches turn cleanup unapplied.
          const createdAt = Date.now();
          now.mockReturnValue(createdAt);
          expect(add(expiredText, "app:demo").ok).toBe(true);
          if (batch === "mixed") {
            now.mockReturnValue(createdAt + 10);
            expect(add(liveText).ok).toBe(true);
            held = false;
            binding.reconcile();
          }
          const [expiring, live] = queue.snapshot().rows;
          expect(expiring.delivery.state).toBe("handed-off");
          if (batch === "mixed") {
            expect(live.delivery).toEqual(expiring.delivery);
            held = true;
          }
          now.mockReturnValue((expiring.expiresAt ?? 0) + 1);
        },
        onGuidanceDropped: dropped,
      }, undefined, userKeyboardTurn()));
      expect(result.stopReason).toBe("end_turn");
      expect(send).not.toHaveBeenCalled();
      expect(provider.requests).toHaveLength(1);
      expect(dropped).toHaveBeenCalledExactlyOnceWith(
        batch === "single" ? formatAppMessageEnvelope(expiredText, "app:demo") : expiredText, "turn-ended",
      );
      expect(queue.snapshot().rows).toEqual(batch === "single" ? [] : [
        expect.objectContaining({ text: liveText, delivery: { state: "pending" } }),
      ]);
    } finally {
      now.mockRestore();
      binding.retire();
    }
  });

  it.each([false, true])("keeps host reports out of user steering with concurrent user input: %s", async (mixed) => {
    const provider = new FakeProvider([
      [{ type: "tool_call", id: "t1", name: "noop_tool", input: {} },
        { type: "message_complete", stopReason: "tool_use" }],
      ...endTurnScript("reviewed"),
    ]);
    const loop = makeLoop(provider);
    const injected = vi.fn();
    const report = "[Sub-Agent: worker]\nThe page is ready";
    provider.beforeNextTurn = () => {
      loop.queueGuidanceWithDisposition(wrapChildReportForParentJudgment(report), {
        source: { kind: "sub-agent" }, displayText: report,
      });
      if (mixed) loop.queueUserGuidance("Use a short summary");
    };
    await loop.runTurn("Inspect both sites", { onGuidanceInjected: injected }, undefined, userKeyboardTurn());
    expect(injected).toHaveBeenCalledWith(report, {
      messageId: expect.any(String), source: { kind: "sub-agent" }, roundBoundary: true,
    });
    expect(injected).toHaveBeenCalledTimes(mixed ? 2 : 1);
    if (mixed) expect(injected).toHaveBeenCalledWith("Use a short summary", { messageId: expect.any(String), roundBoundary: true });
    const rows = provider.requests[1] ?? [];
    const reportRow = rows.find((row) => row.meta?.subAgentReport);
    expect(reportRow).toMatchObject({ role: "user", content: wrapChildReportForParentJudgment(report),
      meta: { displayText: report, subAgentReport: {}, hostInjectionId: expect.any(String) } });
    expect(resolveConversationTitle({ sessionId: "parent", messages: rows }, t)).toBe("Inspect both sites");
  });

  it.each([false, true])("projects consumed mailbox reports with host provenance on a new turn: %s", async (initial) => {
    const provider = new FakeProvider(endTurnScript("reviewed"));
    const loop = makeLoop(provider);
    const injected = vi.fn();
    const report = "[Sub-Agent: worker]\nDone";
    await loop.runTurn(initial ? "Inspect both sites" : wrapChildReportForParentJudgment(report),
      { onGuidanceInjected: injected }, undefined, {
        ...(initial ? userKeyboardTurn() : { inputOrigin: "agent-message" as const, displayText: report }),
        subAgentReport: { title: "worker" },
        ...(initial ? { initialGuidance: wrapChildReportForParentJudgment(report), initialGuidanceDisplayText: report } : {}),
      });
    expect(injected).toHaveBeenCalledWith(report, {
      messageId: expect.any(String), source: { kind: "sub-agent", title: "worker" },
    });
    expect(provider.requests[0]?.find((row) => row.meta?.subAgentReport)).toMatchObject({
      role: "user", content: wrapChildReportForParentJudgment(report), meta: { displayText: report },
    });
  });

  it("names the report's own row when the report comes with a goal that goes on", async () => {
    const provider = new FakeProvider(endTurnScript("reviewed"));
    const loop = makeLoop(provider);
    const injected = vi.fn();
    const report = "[Sub-Agent: worker]\nDone";
    await loop.runTurn("go on with the goal", { onGuidanceInjected: injected }, undefined, {
      inputOrigin: "queue-auto", continuesGoal: true, hostInjectionId: "report-1", subAgentReport: { title: "worker" },
      initialGuidance: wrapChildReportForParentJudgment(report), initialGuidanceDisplayText: report,
    });
    const rows = loop.getHistory().getMessages();
    const goalRow = rows.find((row) => row.meta?.continuesGoal);
    const reportRow = rows.find((row) => row.meta?.subAgentReport);
    expect(reportRow?.meta?.hostInjectionId).toBe("report-1");
    expect(goalRow?.meta?.hostInjectionId).toEqual(expect.any(String));
    expect(goalRow?.meta?.hostInjectionId).not.toBe("report-1");
    expect(injected).toHaveBeenCalledWith(report, { messageId: reportRow?.meta?.messageId, source: { kind: "sub-agent", title: "worker" } });
  });

  it("queues guide text and injects it at the next round boundary (between tool rounds)", async () => {
    const provider = new FakeProvider([
      [
        { type: "text_delta", text: "보고를 시작합니다." } as StreamEvent,
        { type: "tool_call", id: "t1", name: "noop_tool", input: {},
        } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [
        { type: "text_delta", text: "방향 반영 결과." } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
    ]);
    provider.beforeNextTurn = () => {
    };
    const loop = makeLoop(provider);
    const injected: string[] = [];
    const dispositions: string[] = [];
    let injectedAckFinished = false;

    const turnPromise = loop.runTurn(
      "긴 보고서 만들어줘",
      { onGuidanceInjected: (t) => injected.push(t) },
      undefined,
      { ...userKeyboardTurn() },
    );
    await Promise.resolve();
    loop.queueGuidanceWithDisposition("더 짧게 요약", {
      onInjected: async () => {
        await Promise.resolve();
        dispositions.push("injected");
        injectedAckFinished = true;
      },
      onDropped: (reason) => dispositions.push(`dropped:${reason}`),
    });
    await turnPromise;

    expect(injected).toEqual(["더 짧게 요약"]);
    expect(dispositions).toEqual(["injected"]);
    expect(injectedAckFinished).toBe(true);
    const userMessages = getHistory(loop).filter((m) => m.role === "user");
    expect(
      userMessages.some(
        (m) =>
          typeof m.content === "string" && m.content.includes("더 짧게 요약"),
      ),
    ).toBe(true);
  });

  it.each([false, true])("acknowledges committed guidance after the consuming round callback (throw: %s)", async throws => {
    // The work board reads the delivered steer's turn from the rounds reported so far; it relies on this order.
    const provider = new FakeProvider([
      [
        { type: "text_delta", text: "round one" } as StreamEvent,
        { type: "tool_call", id: "t1", name: "noop_tool", input: {} } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [
        { type: "text_delta", text: "round two took it" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
    ]);
    const loop = makeLoop(provider);
    const order: string[] = [];
    const reportedIds: string[] = [];
    const turnPromise = loop.runTurn(
      "work",
      {
        onAssistantRound: ({ text, messageId, roundIndex }) => {
          order.push(`round:${text}`);
          reportedIds.push(messageId);
          if (throws && roundIndex === 1) throw new Error("Completion notification failed");
        },
        onGuidanceInjected: (text, row) => {
          expect(row.roundBoundary).toBe(true);
          order.push(text);
          reportedIds.push(row.messageId);
        },
      },
      undefined,
      { ...userKeyboardTurn() },
    );
    await Promise.resolve();
    loop.queueGuidanceWithDisposition("first steer", { steering: true, onInjected: () => { order.push("first acknowledged"); } });
    loop.queueGuidanceWithDisposition("second steer", { steering: true, onInjected: () => { order.push("second acknowledged"); } });
    if (throws) await expect(turnPromise).rejects.toThrow("Completion notification failed");
    else await turnPromise;
    expect(order).toEqual(["round:round one", "first steer", "second steer", "round:round two took it", "first acknowledged", "second acknowledged"]);
    const history = loop.getHistory().getMessages().slice(-5);
    expect(history.map(row => row.role)).toEqual(["assistant", "tool_result", "user", "user", "assistant"]);
    expect(history.filter(row => row.meta?.steering).map(row => row.content)).toEqual(["first steer", "second steer"]);
    expect(history.filter(row => row.role !== "tool_result").map(row => [row.content, row.meta?.messageId])).toEqual([
      ["round one", reportedIds[0]], ["first steer", reportedIds[1]],
      ["second steer", reportedIds[2]], ["round two took it", reportedIds[3]],
    ]);
  });

  it("marks the injected row as host-minted, whoever the batch came from", async () => {
    // Stamp host injections so child reports cannot be mistaken for parent-authored text.
    const provider = new FakeProvider([
      [
        { type: "tool_call", id: "t1", name: "noop_tool", input: {} } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [
        { type: "text_delta", text: "done" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
    ]);
    const loop = makeLoop(provider);

    const turnPromise = loop.runTurn("start", undefined, undefined, {
      ...userKeyboardTurn(),
    });
    await Promise.resolve();
    loop.queueGuidance("mid-turn guide");
    await turnPromise;

    const injectedRow = getHistory(loop).find(
      (m) =>
        m.role === "user" &&
        typeof m.content === "string" &&
        m.content.includes("mid-turn guide"),
    ) as { meta?: { hostInjectionId?: string } } | undefined;
    expect(injectedRow?.meta?.hostInjectionId).toBeTruthy();
  });

  it("joins multiple queued utterances at the same boundary with blank-line separators", async () => {
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          id: "t1",
          name: "noop_tool",
          input: {},
        } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [
        { type: "text_delta", text: "done" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
    ]);
    const loop = makeLoop(provider);
    const injected: string[] = [];
    const turnPromise = loop.runTurn(
      "작업 시작",
      { onGuidanceInjected: (t) => injected.push(t) },
      undefined,
      { ...userKeyboardTurn() },
    );
    await Promise.resolve();
    loop.queueGuidance("첫번째 지시");
    loop.queueGuidance("두번째 지시");
    await turnPromise;

    expect(injected).toHaveLength(1);
    expect(injected[0]).toBe("첫번째 지시\n\n두번째 지시");
  });

  it("keeps an app's message in a row of its own beside other guidance", async () => {
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          id: "t1",
          name: "noop_tool",
          input: {},
        } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [
        { type: "text_delta", text: "done" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
    ]);
    const loop = makeLoop(provider);
    const appMessage = formatAppMessageEnvelope("Review the item", "app:invoices");
    const injected: string[] = [];
    const turnPromise = loop.runTurn(
      "작업 시작",
      { onGuidanceInjected: (t) => injected.push(t) },
      undefined,
      { ...userKeyboardTurn() },
    );
    await Promise.resolve();
    loop.queueGuidance("첫번째 지시");
    loop.queueGuidance(appMessage);
    await turnPromise;

    expect(injected).toEqual(["첫번째 지시", appMessage]);
  });

  it("extends a 1-round turn by one round to deliver queued guide BEFORE end-turn", async () => {
    // Pending guidance must affect the turn before end_turn, subject to the round cap.
    const provider = new FakeProvider([
      [
        { type: "text_delta", text: "원래 답" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
      [
        { type: "text_delta", text: "수정 답" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
    ]);
    const loop = makeLoop(provider);
    const injected: string[] = [];
    const dropped: string[] = [];
    const turnPromise = loop.runTurn(
      "질문",
      {
        onGuidanceInjected: (t) => injected.push(t),
        onGuidanceDropped: (t) => dropped.push(t),
      },
      undefined,
      { ...userKeyboardTurn() },
    );
    await Promise.resolve();
    loop.queueGuidance("더 짧게");
    await turnPromise;

    expect(injected).toEqual(["더 짧게"]);
    expect(dropped).toEqual([]);
  });

  it("propagates injected A2A provenance to receiver ApprovalGate on the next round", async () => {
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          id: "t1",
          name: "noop_tool",
          input: {},
        } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [
        {
          type: "tool_call",
          id: "t2",
          name: "noop_tool",
          input: {},
        } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [
        { type: "text_delta", text: "done" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
    ]);
    const dir = mkdtempSync(join(tmpdir(), "ave-a2a-guidance-gate-"));
    const permissionManager = new PermissionManager(
      join(dir, "permissions.json"),
    );
    permissionManager.setMode("allow");
    const approvalGate = {
      requestAndWait: answeringRequestAndWait<{ id: string }>(() => ({ choice: "allow-once" as const })),
    };
    const loop = makeLoop(provider, {
      permissionManager,
      approvalGate,
    });

    try {
      const turnPromise = loop.runTurn("start", undefined, undefined, {
        ...userKeyboardTurn(),
      });
      await Promise.resolve();
      expect(
        loop.queueGuidanceWithDisposition("[Sub-Agent: researcher] finished", {
          approvalReasonPrefix: "[Sub-Agent: researcher]",
        }),
      ).toBe("queued");
      await turnPromise;

      expect(approvalGate.requestAndWait).toHaveBeenCalledTimes(1);
      expect(approvalGate.requestAndWait).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: expect.stringContaining("[Sub-Agent: researcher]"),
          forceExplicit: true,
        }),
      );
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("gates intercepted request_plugin and tool_search calls with A2A provenance", async () => {
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          id: "meta-1",
          name: "request_plugin",
          input: { pluginId: "missing" },
        } as StreamEvent,
        {
          type: "tool_call",
          id: "meta-2",
          name: "tool_search",
          input: { query: "ledger" },
        } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [
        { type: "text_delta", text: "done" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
    ]);
    const approvalGate = {
      requestAndWait: answeringRequestAndWait(async (request: { id: string }) => ({
        requestId: request.id,
        choice: "allow-once" as const,
      })),
    };
    const loop = makeLoop(provider, { approvalGate }, (toolRegistry) => {
      registerHeldBackServer(toolRegistry);
      for (const name of ["request_plugin", "tool_search"]) {
        toolRegistry.register(
          createDynamicTool({
            name,
            description: name,
            source: "builtin",
            category: "read",
            isReadOnly: () => true,
            jsonSchema: { type: "object", properties: {} },
            execute: async () => ({
              output: "interception-regressed",
              isError: true,
            }),
          }),
        );
      }
    });

    await loop.runTurn("start", undefined, undefined, {
      inputOrigin: "agent-message",
      initialGuidance: "[Sub-Agent: researcher] delivered work",
      approvalReasonPrefix: "[Sub-Agent: researcher]",
    });

    expect(approvalGate.requestAndWait).toHaveBeenCalledTimes(2);
    const requests = approvalGate.requestAndWait.mock.calls.map(
      ([request]) => request,
    );
    expect(requests.map((request) => request.toolName).sort()).toEqual([
      "request_plugin",
      "tool_search",
    ]);
    for (const request of requests) {
      expect(request).toMatchObject({
        toolCategory: "meta",
      });
      expect(request.reason).toContain("[Sub-Agent: researcher]");
    }
  });
  it("rejects empty / oversized / no-active-turn cases by return code", () => {
    const provider = new FakeProvider([]);
    const loop = makeLoop(provider);
    expect(loop.queueGuidance("뭔가")).toBe("no-active-turn");
    (
      loop as { currentAbortController: AbortController | null }
    ).currentAbortController = new AbortController();
    expect(loop.queueGuidance("")).toBe("empty");
    expect(loop.queueGuidance("   \n\t  ")).toBe("empty");
    expect(loop.queueGuidance("a".repeat(8_001))).toBe("too-long");
    expect(loop.queueGuidance("ok")).toBe("queued");
  });

  it("queue-full rejection at GUIDE_MAX_ENTRIES (16)", () => {
    const loop = makeLoop(new FakeProvider([]));
    (
      loop as { currentAbortController: AbortController | null }
    ).currentAbortController = new AbortController();
    for (let i = 0; i < 16; i++) {
      expect(loop.queueGuidance(`g${i}`)).toBe("queued");
    }
    expect(loop.queueGuidance("overflow")).toBe("queue-full");
  });

  it("fires onGuidanceDropped when round-cap blocks the extension", async () => {
    // At the round cap, drop queued guidance visibly instead of silently losing it.
    const provider = new FakeProvider(endTurnScript("응답"));
    const loop = makeLoop(provider);
    const injected: string[] = [];
    const dropped = vi.fn();
    const dispositions: string[] = [];
    const turnPromise = loop.runTurn(
      "q",
      {
        onGuidanceInjected: (t) => injected.push(t),
        onGuidanceDropped: dropped,
      },
      undefined,
      { ...userKeyboardTurn(), maxRounds: 1 },
    );
    await Promise.resolve();
    loop.queueGuidanceWithDisposition("late", {
      onInjected: () => dispositions.push("injected"),
      onDropped: (reason) => dispositions.push(`dropped:${reason}`),
    });
    await turnPromise;

    expect(injected).toEqual([]);
    expect(dropped).toHaveBeenCalledExactlyOnceWith("late", "step-limit");
    expect(dispositions).toEqual(["dropped:step-limit"]);
  });

  it("`hasActiveTurn()` reflects in-flight runTurn for IPC gate", async () => {
    const provider = new FakeProvider(endTurnScript("ok"));
    const loop = makeLoop(provider);
    expect(loop.hasActiveTurn()).toBe(false);
    const p = loop.runTurn("test", undefined, undefined, {
      ...userKeyboardTurn(),
    });
    await p;
    expect(loop.hasActiveTurn()).toBe(false);
  });
  it("drops guidance queued during a deferred prompt denial and never leaks it into session B", async () => {
    const provider = new FakeProvider(endTurnScript("session B response"));
    const skillOverlay = { clear: vi.fn() };
    const loop = makeLoop(provider, { skillOverlay });
    const gate = new DeferredGate<{
      decision: "allow" | "deny";
      reason: string;
    }>();
    const gateEntered = new DeferredGate<void>();
    const promptSpy = vi
      .spyOn(loop, "fireUserPromptSubmit")
      .mockImplementation(() => {
        gateEntered.resolve(undefined);
        return gate.promise;
      });
    const disposition = vi.fn();
    const rendererDropped = vi.fn();

    const deniedTurn = loop.runTurn(
      "session A",
      { onGuidanceDropped: rendererDropped },
      undefined,
      { ...userKeyboardTurn() },
    );
    await gateEntered.promise;
    expect(
      loop.queueGuidanceWithDisposition("A-only guidance", {
        onDropped: disposition,
      }),
    ).toBe("queued");
    loop.turnAdditionalDirectories = ["temporary-grant"];
    gate.resolve({ decision: "deny", reason: "policy deny" });

    await expect(deniedTurn).resolves.toMatchObject({ stopReason: "blocked" });
    expect(disposition).toHaveBeenCalledTimes(1);
    expect(disposition).toHaveBeenCalledWith("turn-ended");
    expect(rendererDropped).toHaveBeenCalledTimes(1);
    expect(rendererDropped).toHaveBeenCalledWith("A-only guidance", "turn-ended");
    expect(loop.guidanceQueue).toEqual([]);
    expect(loop.turnAdditionalDirectories).toEqual([]);
    expect(loop.hasActiveTurn()).toBe(false);

    promptSpy.mockResolvedValue({ decision: "allow", reason: "allowed" });
    const injectedInB = vi.fn();
    await loop.runTurn(
      "session B",
      { onGuidanceInjected: injectedInB },
      undefined,
      { ...userKeyboardTurn() },
    );

    expect(injectedInB).not.toHaveBeenCalled();
    expect(
      getHistory(loop).some(
        (message) =>
          typeof message.content === "string" &&
          message.content.includes("A-only guidance"),
      ),
    ).toBe(false);
    // Turn cleanup must preserve the conversation-scoped read-skill registry.
    expect(skillOverlay.clear).not.toHaveBeenCalled();
  });

  it("cleans queued guidance when SessionStart throws before the prompt gate", async () => {
    const loop = makeLoop(new FakeProvider([]));
    const lifecycleGate = new DeferredGate<void>();
    const lifecycleEntered = new DeferredGate<void>();
    vi.spyOn(loop, "fireLifecycleEvent").mockImplementation(() => {
      lifecycleEntered.resolve(undefined);
      return lifecycleGate.promise;
    });
    const disposition = vi.fn();
    const rendererDropped = vi.fn();

    const turn = loop.runTurn(
      "session start failure",
      { onGuidanceDropped: rendererDropped },
      undefined,
      { ...userKeyboardTurn() },
    );
    await lifecycleEntered.promise;
    expect(
      loop.queueGuidanceWithDisposition("queued during SessionStart", {
        onDropped: disposition,
      }),
    ).toBe("queued");
    lifecycleGate.reject(new Error("SessionStart failure"));

    await expect(turn).rejects.toThrow("SessionStart failure");
    expect(disposition).toHaveBeenCalledTimes(1);
    expect(rendererDropped).toHaveBeenCalledTimes(1);
    expect(loop.guidanceQueue).toEqual([]);
    expect(loop.hasActiveTurn()).toBe(false);
  });

  it("cleans queued guidance when preflight throws before queryLoop", async () => {
    const loop = makeLoop(new FakeProvider([]));
    const preflightGate = new DeferredGate<boolean>();
    const preflightEntered = new DeferredGate<void>();
    vi.spyOn(loop, "runPreflightGuard").mockImplementation(() => {
      preflightEntered.resolve(undefined);
      return preflightGate.promise;
    });
    const disposition = vi.fn();
    const rendererDropped = vi.fn();

    const turn = loop.runTurn(
      "preflight failure",
      { onGuidanceDropped: rendererDropped },
      undefined,
      { ...userKeyboardTurn() },
    );
    await preflightEntered.promise;
    expect(
      loop.queueGuidanceWithDisposition("queued during preflight", {
        onDropped: disposition,
      }),
    ).toBe("queued");
    preflightGate.reject(new Error("preflight failure"));

    await expect(turn).rejects.toThrow("preflight failure");
    expect(disposition).toHaveBeenCalledTimes(1);
    expect(rendererDropped).toHaveBeenCalledTimes(1);
    expect(loop.guidanceQueue).toEqual([]);
    expect(loop.hasActiveTurn()).toBe(false);
  });

  it("drops drained guidance when its round-boundary preflight throws", async () => {
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          id: "t1",
          name: "noop_tool",
          input: {},
        } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
    ]);
    const loop = makeLoop(provider);
    const injectionPreflight = new DeferredGate<boolean>();
    const injectionPreflightEntered = new DeferredGate<void>();
    let preflightCalls = 0;
    vi.spyOn(loop, "runPreflightGuard").mockImplementation(() => {
      preflightCalls += 1;
      if (preflightCalls === 1) return Promise.resolve(false);
      injectionPreflightEntered.resolve(undefined);
      return injectionPreflight.promise;
    });
    const disposition = vi.fn();
    const rendererDropped = vi.fn();

    const turn = loop.runTurn(
      "injection preflight failure",
      { onGuidanceDropped: rendererDropped },
      undefined,
      { ...userKeyboardTurn() },
    );
    await Promise.resolve();
    expect(
      loop.queueGuidanceWithDisposition("drained before preflight", {
        onDropped: disposition,
      }),
    ).toBe("queued");
    await injectionPreflightEntered.promise;
    injectionPreflight.reject(new Error("injection preflight failure"));

    await expect(turn).rejects.toThrow("injection preflight failure");
    expect(disposition).toHaveBeenCalledTimes(1);
    expect(disposition).toHaveBeenCalledWith("turn-ended");
    expect(rendererDropped).toHaveBeenCalledTimes(1);
    expect(loop.guidanceQueue).toEqual([]);
    expect(
      getHistory(loop).some(
        (message) =>
          typeof message.content === "string" &&
          message.content.includes("drained before preflight"),
      ),
    ).toBe(false);
  });

  it("keeps running guidance a failed request carried, marked as the failed turn, and counts it delivered", async () => {
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          id: "t1",
          name: "noop_tool",
          input: {},
        } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [{ type: "error", error: "synthetic provider failure" } as StreamEvent],
      [
        { type: "text_delta", text: "retry base response" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
      [
        { type: "text_delta", text: "retry consumed guidance" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
    ]);
    const loop = makeLoop(provider);
    const injected = vi.fn();
    const dropped = vi.fn();
    const rendererInjected = vi.fn();
    const rendererDropped = vi.fn();

    const failedTurn = loop.runTurn(
      "first attempt",
      {
        onGuidanceInjected: rendererInjected,
        onGuidanceDropped: rendererDropped,
      },
      undefined,
      { ...userKeyboardTurn() },
    );
    await Promise.resolve();
    expect(
      loop.queueGuidanceWithDisposition("durable child result", {
        onInjected: injected,
        onDropped: dropped,
      }),
    ).toBe("queued");

    await expect(failedTurn).resolves.toMatchObject({
      stopReason: "stream-error",
    });
    // The failed request carried the guidance, so the model has seen it: it stays and is not queued again.
    expect(injected).toHaveBeenCalledTimes(1);
    expect(dropped).not.toHaveBeenCalled();
    expect(rendererInjected).toHaveBeenCalledTimes(1);
    expect(rendererInjected).toHaveBeenCalledWith(
      "durable child result",
      { messageId: expect.any(String), roundBoundary: true },
    );
    expect(rendererDropped).not.toHaveBeenCalled();
    expect(loop.guidanceQueue).toEqual([]);
    const kept = getHistory(loop).filter(
      (message) => typeof message.content === "string" && message.content.includes("durable child result"),
    );
    expect(kept).toHaveLength(1);
    expect(kept[0]?.meta?.failedTurn).toBe(true);

    await expect(loop.runTurn(
      "second attempt",
      { onGuidanceInjected: rendererInjected },
      undefined,
      { ...userKeyboardTurn() },
    )).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(injected).toHaveBeenCalledTimes(1);
    expect(getHistory(loop).filter(
      (message) => typeof message.content === "string" && message.content.includes("durable child result"),
    )).toHaveLength(1);
  });

  it("keeps sent guidance when compaction clears the history and the turn then fails", async () => {
    const provider = new FakeProvider([
      [
        { type: "tool_call", id: "t1", name: "noop_tool", input: {} } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [{ type: "error", error: "rate limited" } as StreamEvent],
    ]);
    const loop = makeLoop(provider);
    const dropped = vi.fn();
    vi.spyOn(loop, "shouldAutoCompactForRateLimit").mockReturnValue(true);
    vi.spyOn(loop, "runPreflightGuard").mockImplementation(async (_ctx, _signal, _cb, options) => {
      if (options?.forceReason !== "rate-limit") return false;
      // Compaction clears and refills the history the way an applied boundary does, then fails.
      const rows = loop.history.getMessages().map((message) => ({ ...message, meta: { ...message.meta } }));
      loop.history.clear();
      loop.history.restore(rows);
      throw new Error("compaction failed after it rebuilt the history");
    });
    provider.beforeNextTurn = () => {
      expect(loop.queueUserGuidance("guide the model saw")).toBe("queued");
      requiredFixture(loop.guidanceQueue[0]).onDropped = dropped;
    };

    await loop.runTurn("start the agent turn", undefined, undefined, { ...userKeyboardTurn() }).catch(() => undefined);

    expect(provider.requests).toHaveLength(2);
    const seen = getHistory(loop).filter((message) => String(message.content).endsWith("guide the model saw"));
    expect(seen.map((message) => message.meta?.failedTurn)).toEqual([true]);
    expect(dropped).not.toHaveBeenCalled();
    expect(loop.guidanceQueue).toEqual([]);
  });

  it("keeps failed initialGuidance a sent request carried across an applied-compaction clone, and the next turn repeats it", async () => {
    const provider = new FakeProvider([
      [
        {
          type: "error",
          error: "initial guidance provider failure",
        } as StreamEvent,
      ],
      [
        { type: "text_delta", text: "consumed" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
    ]);
    const loop = makeLoop(provider);
    vi.spyOn(loop, "runPreflightGuard").mockImplementation(async () => {
      cloneHistoryLikeAppliedCompaction(loop);
      return true;
    });
    const initialGuidance = "[Sub-Agent: Researcher]\ndurable child result";

    await expect(
      loop.runTurn("parent request", undefined, undefined, {
        ...userKeyboardTurn(),
        initialGuidance,
        approvalReasonPrefix: "[Sub-Agent: Researcher]",
      }),
    ).resolves.toMatchObject({ stopReason: "stream-error" });
    // The failed request carried it; the row stays as part of the failed turn.
    expect(
      getHistory(loop).filter(
        (message) =>
          typeof message.content === "string" &&
          message.content.includes("durable child result"),
      ).map((message) => message.meta?.failedTurn),
    ).toEqual([true]);

    // A kept row counts as delivered, so the mailbox does not hand the report over again; the next turn repeats it.
    await expect(
      loop.runTurn("parent request", undefined, undefined, { ...userKeyboardTurn() }),
    ).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(JSON.stringify(provider.requests.at(-1))).toContain("durable child result");

    const guidanceHistory = getHistory(loop).filter(
      (message) =>
        typeof message.content === "string" &&
        message.content.includes("durable child result"),
    );
    expect(guidanceHistory.map((message) => message.meta?.failedTurn)).toEqual([true]);
  });

  it("keeps a drained mid-turn guide a failed request carried across an applied-compaction clone", async () => {
    // Compaction can replace the injected row before commit; removal must survive identity changes.
    const provider = new FakeProvider([
      [
        { type: "tool_call", id: "t1", name: "noop_tool", input: {} } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [
        { type: "error", error: "rate limited" } as StreamEvent,
      ],
    ]);
    const loop = makeLoop(provider);
    const dropped = vi.fn();
    vi.spyOn(loop, "shouldAutoCompactForRateLimit").mockReturnValue(true);
    vi.spyOn(loop, "runPreflightGuard").mockImplementation(async (_ctx, _signal, _cb, options) => {
      if (options?.forceReason !== "rate-limit") return false;
      cloneHistoryLikeAppliedCompaction(loop);
      return true;
    });
    provider.beforeNextTurn = () => {
      expect(loop.queueUserGuidance("guide across a compaction")).toBe("queued");
      const guidance = loop.guidanceQueue[0];
      if (!guidance) throw new Error("Expected native user guidance");
      guidance.onDropped = dropped;
    };

    await loop.runTurn("start the agent turn", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(
      getHistory(loop).filter(
        (message) =>
          typeof message.content === "string" &&
          message.content.includes("guide across a compaction"),
      ).map((message) => message.meta?.failedTurn),
    ).toEqual([true]);
    expect(dropped).not.toHaveBeenCalled();
    expect(loop.guidanceQueue).toEqual([]);
    expect(loop.history.getUserQuoteTexts(loop.sessionId)).not.toContain("guide across a compaction");
  });

  it("runs one preflight on a round that both drained a guide and crossed the threshold", async () => {
    // Guidance draining and round preflight must not both spend a compaction on the same round.
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "1";
    try {
      const provider = new FakeProvider([
        [
          { type: "tool_call", id: "t1", name: "noop_tool", input: {} } as StreamEvent,
          { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
        ],
        [
          { type: "text_delta", text: "done" } as StreamEvent,
          { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
        ],
      ]);
      const loop = makeLoop(provider);
      const intraTurnCalls: boolean[] = [];
      vi.spyOn(loop, "runPreflightGuard").mockImplementation(async (_ctx, _signal, _cb, options) => {
        intraTurnCalls.push(options?.intraTurn === true);
        return false;
      });
      provider.beforeNextTurn = () => {
        loop.queueGuidance("adjust course");
      };

      await loop.runTurn("start the agent turn", undefined, undefined, {
        ...userKeyboardTurn(),
      });

      expect(intraTurnCalls.filter(Boolean)).toHaveLength(0);
      expect(intraTurnCalls.length).toBeGreaterThan(0);
    } finally {
      delete process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
    }
  });

  it("keeps a failed agent-message input a sent request carried across an applied-compaction clone, and commits one retry", async () => {
    const provider = new FakeProvider([
      [
        {
          type: "error",
          error: "agent message provider failure",
        } as StreamEvent,
      ],
      [
        { type: "text_delta", text: "consumed" } as StreamEvent,
        { type: "message_complete", stopReason: "end_turn" } as StreamEvent,
      ],
    ]);
    const loop = makeLoop(provider);
    vi.spyOn(loop, "runPreflightGuard").mockImplementation(async () => {
      cloneHistoryLikeAppliedCompaction(loop);
      return true;
    });
    const mailboxInput =
      "[Sub-Agent: Researcher]\ndurable autonomous wake result";

    await expect(
      loop.runTurn(mailboxInput, undefined, undefined, {
        inputOrigin: "agent-message",
        approvalReasonPrefix: "[Sub-Agent: Researcher]",
      }),
    ).resolves.toMatchObject({ stopReason: "stream-error" });
    expect(
      getHistory(loop).filter(
        (message) =>
          typeof message.content === "string" &&
          message.content.includes("durable autonomous wake result"),
      ).map((message) => message.meta?.failedTurn),
    ).toEqual([true]);

    await expect(
      loop.runTurn(mailboxInput, undefined, undefined, {
        inputOrigin: "agent-message",
        approvalReasonPrefix: "[Sub-Agent: Researcher]",
      }),
    ).resolves.toMatchObject({ stopReason: "end_turn" });

    expect(
      getHistory(loop).filter(
        (message) =>
          typeof message.content === "string" &&
          message.content.includes("durable autonomous wake result"),
      ).map((message) => message.meta?.failedTurn),
    ).toEqual([true, undefined]);
  });

  it.each([
    {
      label: "initialGuidance",
      input: "parent request",
      injectedText: "durable post-turn guidance",
      options: {
        ...userKeyboardTurn(),
        initialGuidance: "[Sub-Agent: Researcher]\ndurable post-turn guidance",
        approvalReasonPrefix: "[Sub-Agent: Researcher]",
      },
    },
    {
      label: "agent-message",
      input: "[Sub-Agent: Researcher]\ndurable post-turn wake result",
      injectedText: "durable post-turn wake result",
      options: {
        inputOrigin: "agent-message" as const,
        approvalReasonPrefix: "[Sub-Agent: Researcher]",
      },
    },
  ])(
    "durably keeps $label, marked as the failed turn, when post-turn fails after the request carried it",
    async ({ input, injectedText, options }) => {
      const dir = mkdtempSync(join(tmpdir(), "ave-host-injection-rollback-"));
      const memoryManager = new MemoryManager({ aveDir: dir });
      memoryManager.load();
      const provider = new FakeProvider(endTurnScript("completed before post-turn failure"));
      let dirtySnapshotSaved = false;
      const loop = makeLoop(provider, {
        memoryManager,
        postTurnHookChain: {
          run: async ({
            sessionId,
            messages,
          }: {
            sessionId: string;
            messages: GenericMessage[];
          }) => {
            expect(
              messages.some(
                (message) =>
                  typeof message.content === "string" &&
                  message.content.includes(injectedText),
              ),
            ).toBe(true);
            await memoryManager.sessions.saveSession(sessionId, messages);
            dirtySnapshotSaved = true;
            throw new Error("synthetic post-turn failure");
          },
        },
      });

      try {
        await expect(
          loop.runTurn(input, undefined, undefined, options),
        ).rejects.toThrow("synthetic post-turn failure");
        expect(dirtySnapshotSaved).toBe(true);

        // The model answered it, so the row stays; the saved transcript records it as part of the failed turn.
        const persisted = (memoryManager.sessions.loadSession(loop.getSessionId()) ?? []) as GenericMessage[];
        expect(persisted.filter((message) => typeof message.content === "string" && message.content.includes(injectedText))
          .map((message) => message.meta?.failedTurn)).toEqual([true]);
        expect(getHistory(loop).filter((message) => typeof message.content === "string" && message.content.includes(injectedText))
          .map((message) => message.meta?.failedTurn)).toEqual([true]);
      } finally {
        await cleanupTmpDir(dir);
      }
    },
  );
});
