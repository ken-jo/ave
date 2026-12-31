import { receivedKeyboardIntent } from "../../../__tests__/support/user-keyboard-turn.js";
import { describe, expect, it, vi } from "vitest";
import type { IpcDeps } from "../../types.js";
import {
  handleChatSend,
  type ChatSendContext,
} from "../chat.js";
import { formatAppMessageEnvelope } from "../../../shared/mcp-app-message-source.js";
import { turnOptions } from "./chat-test-helpers.js";
import { createConversationActivityCoordinator } from "../../../engine/conversation-activity-coordinator.js";

const completedTurn = {
  text: "done",
  toolCalls: [],
  route: "default",
  stopReason: "end_turn",
} as const;

function makeFixture() {
  const runTurn = vi.fn(async (..._args: unknown[]) => completedTurn);
  const sink = vi.fn();
  const deps = {
    conversationLoop: {
      getSessionId: () => "session-anchor",
      getSessionKind: () => "subagent",
      runTurn,
    },
    settingsService: {
      get: (key: string) =>
        key === "privacy" ? { piiRedactEnabled: true } : undefined,
    },
  } as unknown as IpcDeps;
  const activity = createConversationActivityCoordinator();
  const context: ChatSendContext = {
    keyboardIntent: receivedKeyboardIntent(),
    createStreamEventSink: () => sink,
    allocateStreamId: () => 41,
    trackStreamTurn: activity.trackTurn,
    onTurnSettled: activity.onTurnSettled,
  };
  return { deps, context, runTurn, sink };
}

describe("what a chat send tells the turn about its text", () => {
  it("says which words the person typed where the proof does not: a suggestion card, a queued row", async () => {
    const sent = async (payload: object, context: Partial<ChatSendContext> = {}) => {
      const fixture = makeFixture();
      await handleChatSend(fixture.deps, { input: "go on", inputOrigin: "user-keyboard", userActivation: true, ...payload }, { ...fixture.context, ...context });
      const [, , , options] = fixture.runTurn.mock.calls[0] as unknown as [unknown, unknown, unknown, { typedText?: readonly string[] }];
      return options.typedText;
    };
    expect(await sent({})).toBeUndefined();
    expect(await sent({ suggested: true })).toEqual([]);
    expect(await sent({}, { queueAdmission: { delivery: "interrupt", typedText: ["mail alice@example.com"], typedAddresses: [], canEnter: () => true, enter: () => undefined } }))
      .toEqual(["mail [REDACTED:EMAIL]"]);
  });

  it("passes on the addresses that were typed in the composer, and none it did not report", async () => {
    const sent = async (payload: object, context: Partial<ChatSendContext> = {}) => {
      const fixture = makeFixture();
      await handleChatSend(fixture.deps, { input: "go on", inputOrigin: "user-keyboard", userActivation: true, ...payload }, { ...fixture.context, ...context });
      const [, , , options] = fixture.runTurn.mock.calls[0] as unknown as [unknown, unknown, unknown, { typedAddresses?: readonly string[] }];
      return options.typedAddresses;
    };
    expect(await sent({})).toEqual([]);
    expect(await sent({ typedAddresses: ["localhost 3000", 7] })).toEqual(["localhost 3000"]);
    expect(await sent({}, { queueAdmission: { delivery: "interrupt", typedText: [], typedAddresses: ["localhost 1"], canEnter: () => true, enter: () => undefined } }))
      .toEqual(["localhost 1"]);
  });
});

describe("chat RequestAnchor trust boundary", () => {
  it("passes raw verified keyboard intent only as the anchor seed while the provider path is DLP-redacted", async () => {
    const fixture = makeFixture();
    const rawInput = "contact alice@example.com before deleting the build output";

    await expect(handleChatSend(
      fixture.deps,
      {
        input: rawInput,
        inputOrigin: "user-keyboard",
        userActivation: true,
      },
      fixture.context,
    )).resolves.toEqual(completedTurn);

    expect(fixture.runTurn).toHaveBeenCalledOnce();
    const call = fixture.runTurn.mock.calls[0] as unknown[];
    expect(call[0]).toBe(
      "contact [REDACTED:EMAIL] before deleting the build output",
    );
    expect(call[0]).not.toContain("alice@example.com");
    expect(turnOptions(fixture.runTurn)).toMatchObject({
      inputOrigin: "user-keyboard",
      requestAnchorRawIntent: rawInput,
    });
    expect(fixture.sink).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "privacy.redacted", count: 1 }),
    );
  });

  it("rejects an unverified keyboard activation before an anchor seed can reach runTurn", async () => {
    const fixture = makeFixture();

    await expect(handleChatSend(
      fixture.deps,
      {
        input: "delete the build output",
        inputOrigin: "user-keyboard",
        userActivation: false,
      },
      fixture.context,
    )).resolves.toEqual({ ok: false, error: "user-keyboard-required" });

    expect(fixture.runTurn).not.toHaveBeenCalled();
  });

  it.each([
    [
      "queue",
      {
        input: "queued follow-up",
        inputOrigin: "queue-auto",
      },
    ],
    [
      "plugin",
      {
        input:
          '<imported-from-proactive source="overlay:test">plugin request</imported-from-proactive>',
        inputOrigin: "plugin-emitted",
      },
    ],
    [
      "app",
      {
        input: formatAppMessageEnvelope("app request", "app:test-server"),
        inputOrigin: "app-emitted",
      },
    ],
  ] as const)(
    "does not pass an anchor seed for %s input",
    async (_label, payload) => {
      const fixture = makeFixture();

      await expect(
        handleChatSend(fixture.deps, payload, fixture.context),
      ).resolves.toEqual(completedTurn);

      expect(fixture.runTurn).toHaveBeenCalledOnce();
      expect(turnOptions(fixture.runTurn)).not.toHaveProperty(
        "requestAnchorRawIntent",
      );
    },
  );
});
