import { t } from "../../i18n/index.js";
import { trackPermissionEvents } from "../../__tests__/support/permission-events.js";
import { describe, expect, it, vi } from "vitest";
import {
  createInMemoryFeatureNamespace as createInMemoryNamespace,
} from "../../__tests__/test-helpers.js";
import { A2ATaskState } from "../../shared/a2a.js";
import { isSafeStructuralId } from "../../shared/dlp-safe-id.js";
import { A2AAgentMessageBus } from "../../engine/a2a-agent-message-bus.js";
import { A2A_PARENT_RECIPIENT } from "../../engine/a2a-agent-message-envelope.js";
import { A2AAgentMessageMailbox } from "../../engine/a2a-agent-message-mailbox.js";
import { createAgentSpawnTool } from "../agent-spawn.js";
import { createAgentSendTool } from "../agent-send.js";
import { UUID_PATTERN } from "../../shared/uuid.js";

function parentContext() {
  return {
    cwd: process.cwd(),
    extraAllowedDirectories: [],
    metadata: {
      sessionId: "parent-session",
      spawnDepth: 0,
      supportsA2AParentDelivery: true,
    },
  };
}

function childContext() {
  return {
    cwd: process.cwd(),
    extraAllowedDirectories: [],
    metadata: {
      sessionId: "sub-question",
      spawnDepth: 1,
    },
  };
}


const permissionEvents = trackPermissionEvents();

describe("agent_spawn background routing", () => {
  it("delivers both concurrent child page results and an explicit failure to the parent", async () => {
    const deliverToParent = vi.fn(async () => ({ ok: true as const, disposition: "queued" }));
    const spawn = vi.fn(async (input: { title: string }, callbacks: { onLinked?: (value: { childSessionId: string }) => void }) => {
      const childSessionId = `sub-${input.title}`;
      callbacks.onLinked?.({ childSessionId });
      return { ok: input.title !== "failed", summary: input.title === "failed" ? "" : `${input.title} https://example.test/${input.title}`,
        error: input.title === "failed" ? "browser control stopped by human takeover" : undefined,
        toolCallCount: 1, turnCount: 1, childSessionId, entries: [] };
    });
    const tool = createAgentSpawnTool({ getRunner: () => ({ spawn, deliverToParent }) as never, emit: () => undefined });
    await Promise.all(["first", "second", "failed"].map((title) => tool.execute({ title, instructions: "read the title", background: true }, parentContext())));
    await vi.waitFor(() => expect(deliverToParent).toHaveBeenCalledTimes(3));
    const delivered = JSON.stringify(deliverToParent.mock.calls);
    expect(delivered).toContain("first https://example.test/first");
    expect(delivered).toContain("second https://example.test/second");
    expect(delivered).toContain("browser control stopped by human takeover");
    expect(delivered).toContain(A2ATaskState.FAILED);
  });
  it("passes the host background mode to both fresh spawn and resume", async () => {
    const spawnPending = new Promise<never>(() => undefined);
    const resumePending = new Promise<never>(() => undefined);
    const spawn = vi.fn(() => spawnPending);
    const resume = vi.fn((
      _resumeId: string,
      _instructions: string,
      _title: string,
      callbacks: {
        onLinked?: (input: { childSessionId: string }) => void;
        onReady?: (input: { childSessionId: string }) => void;
      },
    ) => {
      callbacks.onLinked?.({ childSessionId: "sub-resume" });
      callbacks.onReady?.({ childSessionId: "sub-resume" });
      return resumePending;
    });
    const tool = createAgentSpawnTool({
      getRunner: () => ({ spawn, resume }) as never,
      emit: () => undefined,
    });

    const fresh = await tool.execute({
      title: "background child",
      instructions: "do work",
      background: true,
    }, parentContext());
    expect(fresh.isError).toBe(false);
    expect(JSON.parse(fresh.output)).toMatchObject({ background: true, next: {
      agent_status: expect.stringContaining(JSON.stringify({ id: JSON.parse(fresh.output).spawnId })), agent_interrupt: expect.any(String), agent_list: expect.any(String),
    } });
    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({
      background: true,
      originSessionId: "parent-session",
    }), expect.any(Object));

    const resumed = await tool.execute({
      resumeId: "sub-resume",
      instructions: "continue",
      background: true,
    }, parentContext());
    expect(resumed.isError).toBe(false);
    expect(JSON.parse(resumed.output)).toMatchObject({
      background: true,
      resumeId: "sub-resume",
    });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0]?.[6]).toBe(true);
  });
  it("keeps a background question waiting event without projecting a duplicate parent message", async () => {
    const deliverToParent = vi.fn();
    const emit = vi.fn();
    const spawn = vi.fn(async (
      _input: unknown,
      callbacks: { onLinked?: (input: { childSessionId: string }) => void },
    ) => {
      callbacks.onLinked?.({ childSessionId: "sub-question" });
      return {
        summary: "Need input",
        toolCallCount: 1,
        turnCount: 1,
        childSessionId: "sub-question",
        entries: [],
        ok: true,
        stopReason: "input-required" as const,
        suspension: {
          reason: "question" as const,
          prompt: "Which option?",
          resumeId: "sub-question",
        },
      };
    });
    const tool = createAgentSpawnTool({
      getRunner: () => ({ spawn, deliverToParent }) as never,
      emit,
    });

    const handle = await tool.execute({
      title: "question child",
      instructions: "ask",
      background: true,
    }, parentContext());
    expect(handle.isError).toBe(false);
    for (let attempt = 0; attempt < 20 && !emit.mock.calls.some(
      ([event]) => event.type === "done",
    ); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: "done",
      status: "waiting",
      taskState: "TASK_STATE_INPUT_REQUIRED",
      suspension: expect.objectContaining({ reason: "question" }),
      // Route each frame to the conversation that spawned it.
      parentSessionId: "parent-session",
    }));
    expect(emit.mock.calls.every(([event]) => (event as { parentSessionId?: string }).parentSessionId === "parent-session")).toBe(true);
    expect(deliverToParent).not.toHaveBeenCalled();
  });
  it("delivers actionable text when the child run produced no summary", async () => {
    const deliverToParent = vi.fn(async (
      _delivery: { message: { parts: Array<{ text?: string }> } },
    ) => ({ ok: true as const, disposition: "queued" }));
    const emit = vi.fn();
    const spawn = vi.fn(async (
      _input: unknown,
      callbacks: { onLinked?: (input: { childSessionId: string }) => void },
    ) => {
      callbacks.onLinked?.({ childSessionId: "sub-silent" });
      // A resumed child that ended a run without a final assistant message.
      return {
        summary: "",
        toolCallCount: 2,
        turnCount: 1,
        childSessionId: "sub-silent",
        entries: [],
        ok: true,
      };
    });
    const tool = createAgentSpawnTool({
      getRunner: () => ({ spawn, deliverToParent }) as never,
      emit,
    });

    await expect(tool.execute({
      title: "silent child",
      instructions: "work",
      background: true,
    }, parentContext())).resolves.toMatchObject({ isError: false });
    for (let attempt = 0; attempt < 20 && deliverToParent.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(deliverToParent).toHaveBeenCalledTimes(1);
    const text = deliverToParent.mock.calls[0]?.[0].message.parts[0]?.text ?? "";
    expect(text.trim().length).toBeGreaterThan(0);
    expect(text).toContain("sub-silent");
    expect(text).toContain(A2ATaskState.COMPLETED);
  });
  it("keeps background delivery ids DLP-clean and correlated with renderer events", async () => {
    const deliverToParent = vi.fn(async (input: {
      message: { messageId: string; metadata?: unknown };
    }) => ({
      ok: true as const,
      disposition: "mailbox" as const,
      messageId: input.message.messageId,
    }));
    const emit = vi.fn();
    const spawn = vi.fn(async (
      _input: unknown,
      callbacks: { onLinked?: (input: { childSessionId: string }) => void },
    ) => {
      callbacks.onLinked?.({ childSessionId: "sub-completed" });
      return {
        summary: "Finished",
        toolCallCount: 1,
        turnCount: 1,
        childSessionId: "sub-completed",
        entries: [],
        ok: true,
        stopReason: "end_turn" as const,
      };
    });
    const tool = createAgentSpawnTool({
      getRunner: () => ({ spawn, deliverToParent }) as never,
      emit,
    });

    await expect(tool.execute({
      title: "completed child",
      instructions: "finish",
      background: true,
    }, parentContext())).resolves.toMatchObject({ isError: false });
    for (let attempt = 0; attempt < 20 && deliverToParent.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(deliverToParent).toHaveBeenCalledTimes(1);
    const delivered = deliverToParent.mock.calls[0]?.[0].message;
    const metadata = delivered?.metadata as { spawnId?: string } | undefined;
    const spawnId = metadata?.spawnId ?? "";
    expect(delivered?.messageId)
      .toMatch(UUID_PATTERN);
    expect(isSafeStructuralId(delivered?.messageId ?? "")).toBe(true);
    expect(isSafeStructuralId(spawnId)).toBe(true);
    const events = emit.mock.calls.map(([event]) => event as { type: string; spawnId: string });
    expect(events.find((event) => event.type === "start")?.spawnId).toBe(spawnId);
    expect(events.find((event) => event.type === "done")?.spawnId).toBe(spawnId);
  });
  it("dispatches the terminal renderer frame from the runner's completion step, not after the run resolves", async () => {
    // Publish the terminal frame with the terminal state so polling cannot observe completion before the panel.
    const emit = vi.fn();
    const terminalFramesAtCompletion = { done: -1 };
    const result = {
      summary: "Finished",
      toolCallCount: 1,
      turnCount: 1,
      childSessionId: "sub-ordered",
      entries: [],
      ok: true,
      stopReason: "end_turn" as const,
    };
    const spawn = vi.fn(async (
      _input: unknown,
      callbacks: {
        onLinked?: (input: { childSessionId: string }) => void;
        onTerminal?: (result: unknown) => void;
      },
    ) => {
      callbacks.onLinked?.({ childSessionId: "sub-ordered" });
      callbacks.onTerminal?.(result);
      terminalFramesAtCompletion.done = emit.mock.calls.filter(
        ([event]) => event.type === "done",
      ).length;
      // Allow polling during the scheduling gap.
      await new Promise((resolve) => setTimeout(resolve, 0));
      return result;
    });
    const tool = createAgentSpawnTool({
      getRunner: () => ({ spawn, deliverToParent: vi.fn() }) as never,
      emit,
    });

    await expect(tool.execute({
      title: "ordered child",
      instructions: "finish",
    }, parentContext())).resolves.toMatchObject({ isError: false });

    expect(terminalFramesAtCompletion.done).toBe(1);
    // Awaiting the run must not emit a second terminal frame.
    expect(emit.mock.calls.filter(([event]) => event.type === "done")).toHaveLength(1);
    expect(emit.mock.calls.filter(([event]) => event.type === "error")).toHaveLength(0);
  });
  it("delivers a background question once across agent_send and result projection", async () => {
    const namespace = createInMemoryNamespace();
    const mailbox = new A2AAgentMessageMailbox(namespace.handle);
    let metadataCommitted = false;
    const parentDeliver = vi.fn(async (input: {
      message: { messageId: string; metadata?: unknown };
    }) => {
      expect(metadataCommitted).toBe(true);
      expect(input.message.metadata).toMatchObject({
        taskState: A2ATaskState.INPUT_REQUIRED,
        suspension: { reason: "question", resumeId: "sub-question" },
      });
      return {
      ok: true as const,
      disposition: "mailbox" as const,
      messageId: input.message.messageId,
      };
    });
    const bus = new A2AAgentMessageBus({
      parentBus: { deliverToParent: parentDeliver } as never,
      mailbox,
      resolveSender: vi.fn(async () => ({
        originSessionId: "parent-session",
        childSessionId: "sub-question",
        title: "question child",
        background: true,
        taskState: A2ATaskState.WORKING,
      })),
      resolvePeer: vi.fn() as never,
    });
    let stagedQuestion: Parameters<typeof bus.commitStagedQuestion>[0] | undefined;
    const agentSend = createAgentSendTool({
      getRuntime: () => ({
        sendAgentMessage: async (input) => {
          const staged = await bus.stageQuestion(input);
          if (!staged.ok) return staged.result;
          stagedQuestion = staged.stage;
          return staged.result;
        },
        auditAgentSendDrop: (input) => bus.auditToolDrop(input),
        reserveQuestionWait: async () => ({
          ok: true as const,
          token: Symbol("question"),
        }),
        cancelQuestionWait: async () => undefined,
      }),
    });
    const resultProjector = vi.fn();
    const emit = vi.fn();
    const spawn = vi.fn(async (
      _input: unknown,
      callbacks: { onLinked?: (input: { childSessionId: string }) => void },
    ) => {
      callbacks.onLinked?.({ childSessionId: "sub-question" });
      const sent = await agentSend.execute({
        to: A2A_PARENT_RECIPIENT,
        parts: [{ text: "Which option?" }],
        waitForReply: true,
      }, childContext());
      expect(JSON.parse(sent.output)).toMatchObject({
        disposition: "question-staged",
      });
      expect(sent).toMatchObject({
        isError: false,
        metadata: {
          rawResult: {
            kind: "a2a-input-required",
            version: 1,
            reason: "question",
            prompt: "Which option?",
          },
        },
      });
      if (!stagedQuestion) throw new Error("question was not staged");
      metadataCommitted = true;
      await expect(bus.commitStagedQuestion(stagedQuestion)).resolves.toMatchObject({
        ok: true,
        disposition: "parent",
      });
      return {
        summary: "Need input",
        toolCallCount: 1,
        turnCount: 1,
        childSessionId: "sub-question",
        entries: [],
        ok: true,
        stopReason: "input-required" as const,
        suspension: {
          reason: "question" as const,
          prompt: "Which option?",
          resumeId: "sub-question",
        },
      };
    });
    const tool = createAgentSpawnTool({
      getRunner: () => ({
        spawn,
        deliverToParent: resultProjector,
      }) as never,
      emit,
    });

    await expect(tool.execute({
      title: "question child",
      instructions: "ask",
      background: true,
    }, parentContext())).resolves.toMatchObject({ isError: false });
    for (let attempt = 0; attempt < 20 && !emit.mock.calls.some(
      ([event]) => event.type === "done",
    ); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(parentDeliver).toHaveBeenCalledTimes(1);
    expect(resultProjector).not.toHaveBeenCalled();
    const stored = namespace.getStored() as {
      trees: Array<{ originSessionId: string; messageCount: number }>;
    };
    expect(stored.trees).toEqual([{
      originSessionId: "parent-session",
      messageCount: 1,
    }]);
    const deliveredEdges = permissionEvents().filter((entry) => entry.event === "agent_message_delivery"
      && entry.sessionId === "parent-session" && entry.outcome === "delivered" && entry.reasonCode === "parent");
    expect(deliveredEdges).toHaveLength(1);
  });

  it("tells the conversation how a background helper goes on after a passing provider failure", async () => {
    const emit = vi.fn();
    const deliverToParent = vi.fn(async () => undefined);
    const spawn = vi.fn(async (_input: unknown, callbacks?: { onLinked?: (link: { childSessionId: string }) => void }) => {
      callbacks?.onLinked?.({ childSessionId: "sub-paused" });
      return {
        summary: "Service Unavailable", error: "Service Unavailable", toolCallCount: 1, turnCount: 1, childSessionId: "sub-paused", entries: [],
        ok: false, stopReason: "stream-error" as const, suspension: { reason: "provider" as const, resumeId: "sub-paused" },
      };
    });
    const tool = createAgentSpawnTool({ getRunner: () => ({ spawn, deliverToParent }) as never, emit });
    await tool.execute({ title: "helper", instructions: "work", background: true }, parentContext());
    await vi.waitFor(() => expect(deliverToParent).toHaveBeenCalledOnce());
    const [{ message }] = deliverToParent.mock.calls[0] as unknown as [{ message: { parts: Array<{ text: string }>; metadata: unknown } }];
    expect(message.metadata).toMatchObject({ taskState: "TASK_STATE_INPUT_REQUIRED" });
    expect(message.parts[0]?.text).toContain(t("be_agentSpawn.providerPausedGuidance"));
    expect(message.parts[0]?.text).toContain("resumeId: sub-paused");
  });
});
