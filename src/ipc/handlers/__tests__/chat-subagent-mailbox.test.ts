import { trackPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { describe, expect, it, vi } from "vitest";
import type { TurnResult } from "../../../engine/conversation-loop.js";
import type { IpcDeps } from "../../types.js";
import { wrapChildReportForParentJudgment } from "../../../engine/a2a-subagent-message-codec.js";
import {
  acknowledgeParentMailboxAfterTurn,
  prepareParentMailboxTurn,
} from "../chat.js";
import { ConversationLoop } from "../../../engine/conversation-loop.js";
import type { StreamEvent } from "../../../engine/llm/types.js";
import { makeConversationLoopDeps } from "../../../engine/__tests__/conversation-loop-test-helpers.js";
import { userKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import { requiredFixture } from "../../../__tests__/support/required-fixture.js";

function mailboxEntry(
  id: string,
  formattedText: string,
  approvalLabel: string,
  childTitle?: string,
) {
  return { id, formattedText, approvalLabel, ...(childTitle ? { childTitle } : {}) };
}

function makeDeps(entries: Array<ReturnType<typeof mailboxEntry>>, heldInjections: ReadonlySet<string> = new Set()) {
  let sessionId = "parent-1";
  const peekParentMailbox = vi.fn(async () => entries);
  const acknowledgeParentMailbox = vi.fn(async () => entries.length);
  const deps = {
    conversationLoop: {
      getSessionKind: () => "main",
      getSessionId: () => sessionId,
      holdsHostInjection: (id: string) => heldInjections.has(id),
    },
    getSubAgentRunner: () => ({ peekParentMailbox, acknowledgeParentMailbox }),
  } as unknown as IpcDeps;
  return {
    deps,
    peekParentMailbox,
    acknowledgeParentMailbox,
    switchSession: (next: string) => { sessionId = next; },
  };
}

const permissionEvents = trackPermissionEvents();

const completedTurn = { text: "done", toolCalls: [], route: "default", stopReason: "end_turn" } satisfies TurnResult;

describe("parent sub-agent mailbox turns", () => {
  it("joins the current parent's durable entries and preserves per-child approval provenance", async () => {
    const fixture = makeDeps([
      mailboxEntry("message-1", "child one", "[Sub-Agent: One]"),
      mailboxEntry("message-2", "child two", "[Sub-Agent: Two]"),
    ]);

    await expect(prepareParentMailboxTurn(fixture.deps)).resolves.toEqual({
      parentSessionId: "parent-1",
      entryIds: ["message-1", "message-2"],
      hostInjectionId: expect.any(String),
      initialGuidance: wrapChildReportForParentJudgment("child one\n\nchild two"),
      displayText: "child one\n\nchild two",
      approvalReasonPrefix: "[Sub-Agent: multiple sources]",
    });
    expect(fixture.peekParentMailbox).toHaveBeenCalledWith("parent-1");
  });

  it("names the child on the snapshot when the whole mailbox came from one sub-agent", async () => {
    const single = makeDeps([
      mailboxEntry("message-1", "first", "[Sub-Agent: One]", "One"),
      mailboxEntry("message-2", "second", "[Sub-Agent: One]", "One"),
    ]);
    await expect(prepareParentMailboxTurn(single.deps)).resolves.toMatchObject({
      childTitle: "One",
    });

    const mixed = makeDeps([
      mailboxEntry("message-1", "first", "[Sub-Agent: One]", "One"),
      mailboxEntry("message-2", "second", "[Sub-Agent: Two]", "Two"),
    ]);
    const mixedTurn = await prepareParentMailboxTurn(mixed.deps);
    // Combined child reports must not attribute one child's work to another.
    expect(mixedTurn?.childTitle).toBeUndefined();
  });

  it("instructs the parent to judge the drained reports exactly once", async () => {
    const fixture = makeDeps([mailboxEntry("message-1", "child one", "[Sub-Agent: One]")]);

    const mailboxTurn = await prepareParentMailboxTurn(fixture.deps);
    const instruction = wrapChildReportForParentJudgment("");
    expect(mailboxTurn?.initialGuidance.endsWith("child one")).toBe(true);
    // Persist unwrapped report text so each consumption path adds the host instruction only once.
    expect(mailboxTurn?.initialGuidance.split(instruction.trim()).length).toBe(2);
  });

  it("keeps a single approval label when all queued messages share one child", async () => {
    const fixture = makeDeps([
      mailboxEntry("message-1", "first", "[Sub-Agent: One]"),
      mailboxEntry("message-2", "second", "[Sub-Agent: One]"),
    ]);

    const mailboxTurn = await prepareParentMailboxTurn(fixture.deps);
    expect(mailboxTurn?.approvalReasonPrefix).toBe("[Sub-Agent: One]");
  });

  it("refuses a stale snapshot when the active parent changes during the mailbox read", async () => {
    const fixture = makeDeps([mailboxEntry("message-1", "first", "[Sub-Agent: One]")]);
    fixture.peekParentMailbox.mockImplementation(async () => {
      fixture.switchSession("parent-2");
      return [mailboxEntry("message-1", "first", "[Sub-Agent: One]")];
    });

    await expect(prepareParentMailboxTurn(fixture.deps)).resolves.toBeNull();
    expect(fixture.acknowledgeParentMailbox).not.toHaveBeenCalled();
  });

  it("keeps the mailbox durable and logs when reading fails", async () => {
    const fixture = makeDeps([mailboxEntry("message-1", "first", "[Sub-Agent: One]")]);
    fixture.peekParentMailbox.mockRejectedValue(new Error("storage-unavailable"));

    await expect(prepareParentMailboxTurn(fixture.deps)).resolves.toBeNull();
    const events = permissionEvents().filter((entry) => entry.event === "subagent_mailbox_peek_failed");
    expect(events).toEqual([{ event: "subagent_mailbox_peek_failed", sessionId: "parent-1" }]);
  });

  it("acknowledges exactly the snapshot ids after a completed receiving turn", async () => {
    const fixture = makeDeps([mailboxEntry("message-1", "first", "[Sub-Agent: One]")]);
    const mailboxTurn = await prepareParentMailboxTurn(fixture.deps);

    await acknowledgeParentMailboxAfterTurn(fixture.deps, mailboxTurn, completedTurn);

    expect(fixture.acknowledgeParentMailbox).toHaveBeenCalledWith("parent-1", ["message-1"]);
  });

  it.each([
    "blocked",
    "interrupted",
    "context-error",
    "stream-error",
    "max_tokens",
    "round-cap",
    "tool_use",
    undefined,
  ] as const)(
    "does not acknowledge after a %s turn",
    async (stopReason) => {
      const fixture = makeDeps([mailboxEntry("message-1", "first", "[Sub-Agent: One]")]);
      const mailboxTurn = await prepareParentMailboxTurn(fixture.deps);

      await acknowledgeParentMailboxAfterTurn(fixture.deps, mailboxTurn, {
        ...completedTurn,
        stopReason,
      });

      expect(fixture.acknowledgeParentMailbox).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: "failed", result: { ...completedTurn, stopReason: "stream-error" } satisfies TurnResult },
    { label: "threw", result: null },
  ])("acknowledges a turn that $label but kept the row carrying the reports", async ({ result }) => {
    const held = new Set<string>();
    const fixture = makeDeps([mailboxEntry("message-1", "first", "[Sub-Agent: One]")], held);
    const mailboxTurn = requiredFixture(await prepareParentMailboxTurn(fixture.deps));
    held.add(mailboxTurn.hostInjectionId);

    await acknowledgeParentMailboxAfterTurn(fixture.deps, mailboxTurn, result);

    expect(fixture.acknowledgeParentMailbox).toHaveBeenCalledWith("parent-1", ["message-1"]);
  });

  it("delivers a report once when its turn fails after the request carried it", async () => {
    const entries = [mailboxEntry("message-1", "child finished the audit", "[Sub-Agent: Auditor]", "Auditor")];
    const provider = {
      vendor: "openai" as const,
      requests: 0,
      async *streamTurn(): AsyncIterable<StreamEvent> {
        this.requests += 1;
        yield this.requests === 1
          ? { type: "error", error: "connection reset" }
          : { type: "message_complete", stopReason: "end_turn" };
      },
    };
    const loop = new ConversationLoop(makeConversationLoopDeps());
    loop.provider = provider;
    const runner = {
      peekParentMailbox: vi.fn(async () => entries),
      acknowledgeParentMailbox: vi.fn(async (_session: string, ids: readonly string[]) => {
        for (const id of ids) entries.splice(entries.findIndex((entry) => entry.id === id), 1);
      }),
    };
    const deps = { conversationLoop: loop, getSubAgentRunner: () => runner } as unknown as IpcDeps;
    const deliver = async (text: string) => {
      const mailboxTurn = await prepareParentMailboxTurn(deps);
      const result = await loop.runTurn(text, undefined, undefined, {
        ...userKeyboardTurn(),
        ...(mailboxTurn ? {
          initialGuidance: mailboxTurn.initialGuidance,
          initialGuidanceDisplayText: mailboxTurn.displayText,
          approvalReasonPrefix: mailboxTurn.approvalReasonPrefix,
          hostInjectionId: mailboxTurn.hostInjectionId,
          subAgentReport: { title: "Auditor" },
        } : {}),
      });
      await acknowledgeParentMailboxAfterTurn(deps, mailboxTurn, result);
      return result;
    };

    await expect(deliver("what did the child find?")).resolves.toMatchObject({ stopReason: "stream-error" });
    // The failed request carried the report: the row stays, so the mailbox counts it delivered.
    expect(runner.acknowledgeParentMailbox).toHaveBeenCalledWith(loop.getSessionId(), ["message-1"]);
    await expect(deliver("try again")).resolves.toMatchObject({ stopReason: "end_turn" });

    const reports = loop.history.getMessages().filter((row) => JSON.stringify(row.content).includes("child finished the audit"));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.meta?.failedTurn).toBe(true);
  });

  it("does not acknowledge when a slash command short-circuits before guidance consumption", async () => {
    const fixture = makeDeps([mailboxEntry("message-1", "first", "[Sub-Agent: One]")]);
    const mailboxTurn = await prepareParentMailboxTurn(fixture.deps);

    await acknowledgeParentMailboxAfterTurn(fixture.deps, mailboxTurn, {
      ...completedTurn,
      route: "command",
      stopReason: undefined,
    });

    expect(fixture.acknowledgeParentMailbox).not.toHaveBeenCalled();
  });

  it("does not acknowledge after the active parent switches", async () => {
    const fixture = makeDeps([mailboxEntry("message-1", "first", "[Sub-Agent: One]")]);
    const mailboxTurn = await prepareParentMailboxTurn(fixture.deps);
    fixture.switchSession("parent-2");

    await acknowledgeParentMailboxAfterTurn(fixture.deps, mailboxTurn, completedTurn);

    expect(fixture.acknowledgeParentMailbox).not.toHaveBeenCalled();
  });

  it("preserves the mailbox and logs an acknowledgement failure", async () => {
    const fixture = makeDeps([mailboxEntry("message-1", "first", "[Sub-Agent: One]")]);
    const mailboxTurn = await prepareParentMailboxTurn(fixture.deps);
    fixture.acknowledgeParentMailbox.mockRejectedValue(new Error("storage-unavailable"));

    await acknowledgeParentMailboxAfterTurn(fixture.deps, mailboxTurn, completedTurn);

    const events = permissionEvents().filter((entry) => entry.event === "subagent_mailbox_ack_failed");
    expect(events).toEqual([{ event: "subagent_mailbox_ack_failed", sessionId: "parent-1" }]);
  });
});
