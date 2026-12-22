import { withTurnAdmission } from "../../../__tests__/support/turn-admission.js";
import { keyboardSurface } from "../../../__tests__/support/user-keyboard-turn.js";
import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";
import type { IpcDeps } from "../../types.js";
import {
  handleChatSend,
  type ChatSendContext,
} from "../chat.js";
import { collectPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { turnOptions } from "./chat-test-helpers.js";
import * as fileMentionContext from "../file-mention-context.js";
import { createConversationActivityCoordinator } from "../../../engine/conversation-activity-coordinator.js";

const completedTurn = {
  text: "done",
  toolCalls: [],
  route: "default",
  stopReason: "end_turn",
} as const;

function makeFixture(piiRedactEnabled: boolean) {
  const runTurn = withTurnAdmission(vi.fn(async (..._args: unknown[]) => completedTurn));
  const sink = vi.fn();
  const deps = {
    conversationLoop: {
      getSessionId: () => "session-redaction-attachments",
      getSessionKind: () => "subagent",
      runTurn,
    },
    settingsService: {
      get: (key: string) =>
        key === "privacy" ? { piiRedactEnabled } : undefined,
    },
  } as unknown as IpcDeps;
  const activity = createConversationActivityCoordinator();
  const context: ChatSendContext = {
    keyboardSurface,
    createStreamEventSink: () => sink,
    allocateStreamId: () => 43,
    trackStreamTurn: activity.trackTurn,
    onTurnSettled: activity.onTurnSettled,
  };
  return { deps, context, runTurn, sink };
}

function redactNotices(sink: ReturnType<typeof vi.fn>) {
  return sink.mock.calls.filter(
    ([event]) => (event as { kind?: unknown } | undefined)?.kind === "privacy.redacted",
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("chat send attachment PII redaction", () => {
  it("publishes completion only after follow-up work can acquire admission", async () => {
    const fixture = makeFixture(false);
    const activity = createConversationActivityCoordinator();
    fixture.context.trackStreamTurn = (factory) => activity.trackTurn(factory);
    fixture.context.onTurnSettled = activity.onTurnSettled;
    const busyAtCompletion: boolean[] = [];
    fixture.context.createStreamEventSink = () => (event) => {
      fixture.sink(event);
      if (event.kind === "turn.completed") busyAtCompletion.push(activity.isBusy());
    };
    await handleChatSend(fixture.deps, { input: "queued", inputOrigin: "queue-auto" }, fixture.context);
    expect(busyAtCompletion).toEqual([false]);
  });
  it("redacts resolved file context and the independently persisted display text", async () => {
    const fixture = makeFixture(true);
    const expansion = vi.spyOn(fileMentionContext, "expandFileMentionContext").mockResolvedValueOnce({
      input: "point here alice@example.com\n<file-context>call 010-1234-5678</file-context>",
      displayText: "point here alice@example.com",
    });
    await handleChatSend(fixture.deps, { input: "point here", inputOrigin: "user-keyboard", userActivation: true }, fixture.context);
    expect(expansion).toHaveBeenCalledOnce();
    expect(fixture.runTurn.mock.calls[0][0]).toBe("point here [REDACTED:EMAIL]\n<file-context>call [REDACTED:PHONE]</file-context>");
    expect(turnOptions(fixture.runTurn).displayText).toBe("point here [REDACTED:EMAIL]");
  });
  it("does not resolve file mentions for a refused overlapping turn", async () => {
    const fixture = makeFixture(true);
    const expansion = vi.spyOn(fileMentionContext, "expandFileMentionContext");
    fixture.context.trackStreamTurn = () => Promise.reject(new Error("streaming-active"));
    await expect(handleChatSend(fixture.deps, { input: "point here", inputOrigin: "user-keyboard", userActivation: true }, fixture.context)).rejects.toThrow("streaming-active");
    expect(expansion).not.toHaveBeenCalled();
    expect(fixture.runTurn).not.toHaveBeenCalled();
  });
  it("redacts input and text attachments, aggregates one notice, and preserves non-text parts", async () => {
    const fixture = makeFixture(true);
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const rawInput = "email alice@example.com";
    const firstResource =
      '<mcp-resource trust="untrusted-server-data" uri="mcp://alice@example.com/resource-one">call 010-1234-5678</mcp-resource>';
    const secondResource =
      '<mcp-resource trust="untrusted-server-data" uri="mcp://example/resource-two">card 4111 1111 1111 1111</mcp-resource>';
    const image = { type: "image", image: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" };
    const file = { type: "file", data: "data:application/octet-stream;base64,YmluYXJ5LWFzLXRleHQ=", mimeType: "application/octet-stream" };
    const attachments = [
      { type: "text", text: firstResource },
      image,
      file,
      { type: "text", text: secondResource },
    ];

    await expect(handleChatSend(
      fixture.deps,
      {
        input: rawInput,
        attachments,
        inputOrigin: "user-keyboard",
        userActivation: true,
      },
      fixture.context,
    )).resolves.toEqual(completedTurn);

    const call = fixture.runTurn.mock.calls[0] as unknown[];
    const options = turnOptions(fixture.runTurn);
    const providerAttachments = options.attachments as unknown[];
    expect(call[0]).toBe("email [REDACTED:EMAIL]");
    expect(providerAttachments).toEqual([
      {
        type: "text",
        text:
          '<mcp-resource trust="untrusted-server-data" uri="mcp://[REDACTED:EMAIL]/resource-one">call [REDACTED:PHONE]</mcp-resource>',
      },
      image,
      file,
      {
        type: "text",
        text:
          '<mcp-resource trust="untrusted-server-data" uri="mcp://example/resource-two">card [REDACTED:CC]</mcp-resource>',
      },
    ]);
    expect(JSON.stringify([call[0], providerAttachments])).not.toContain("alice@example.com");
    expect(JSON.stringify([call[0], providerAttachments])).not.toContain("010-1234-5678");
    expect(JSON.stringify([call[0], providerAttachments])).not.toContain("4111 1111 1111 1111");
    expect(turnOptions(fixture.runTurn)).toMatchObject({
      requestAnchorRawIntent: rawInput,
    });

    expect(redactNotices(fixture.sink)).toEqual([
      [
        {
          kind: "privacy.redacted",
          count: 4,
          byKind: { EMAIL: 2, PHONE_KR: 1, CREDIT_CARD: 1 },
        },
      ],
    ]);

    const auditEntries = capture.events.filter(({ event }) => event === "dlp_redaction");
    expect(auditEntries).toHaveLength(3);
    expect(auditEntries.reduce((total, entry) => total + Number(entry.totalRedactions), 0)).toBe(4);
    const serializedAudit = JSON.stringify(auditEntries);
    expect(serializedAudit).not.toContain("alice@example.com");
    expect(serializedAudit).not.toContain("010-1234-5678");
    expect(serializedAudit).not.toContain("4111 1111 1111 1111");
    expect(serializedAudit).not.toContain("mcp://alice@example.com/resource-one");
  });

  it("keeps PII-bearing text attachments byte-for-byte when privacy redaction is disabled", async () => {
    const fixture = makeFixture(false);
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const rawInput = "email alice@example.com";
    const attachments = [
      {
        type: "text",
        text:
          '<mcp-resource trust="untrusted-server-data" uri="mcp://example/resource">call 010-1234-5678</mcp-resource>',
      },
    ];

    await expect(handleChatSend(
      fixture.deps,
      {
        input: rawInput,
        attachments,
        inputOrigin: "user-keyboard",
        userActivation: true,
      },
      fixture.context,
    )).resolves.toEqual(completedTurn);

    const call = fixture.runTurn.mock.calls[0] as unknown[];
    expect(call[0]).toBe(rawInput);
    expect(turnOptions(fixture.runTurn).attachments).toEqual(attachments);
    expect(redactNotices(fixture.sink)).toEqual([]);
    expect(capture.events.filter(({ event }) => event === "dlp_redaction")).toEqual([]);
  });

  it("does not emit a notice or audit record for clean input and text attachments", async () => {
    const fixture = makeFixture(true);
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const attachments = [
      {
        type: "text",
        text:
          '<mcp-resource trust="untrusted-server-data" uri="mcp://example/resource">clean context</mcp-resource>',
      },
    ];

    await expect(handleChatSend(
      fixture.deps,
      {
        input: "summarize this resource",
        attachments,
        inputOrigin: "user-keyboard",
        userActivation: true,
      },
      fixture.context,
    )).resolves.toEqual(completedTurn);

    const call = fixture.runTurn.mock.calls[0] as unknown[];
    expect(call[0]).toBe("summarize this resource");
    expect(turnOptions(fixture.runTurn).attachments).toEqual(attachments);
    expect(redactNotices(fixture.sink)).toEqual([]);
    expect(capture.events.filter(({ event }) => event === "dlp_redaction")).toEqual([]);
  });

  it("does not emit a notice or audit record when the turn lease rejects the send", async () => {
    const fixture = makeFixture(true);
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const rejectedContext: ChatSendContext = {
      ...fixture.context,
      trackStreamTurn: () => Promise.reject(new Error("streaming-active")),
    };

    await expect(handleChatSend(
      fixture.deps,
      {
        input: "email alice@example.com",
        attachments: [{ type: "text", text: "call 010-1234-5678" }],
        inputOrigin: "user-keyboard",
        userActivation: true,
      },
      rejectedContext,
    )).rejects.toThrow("streaming-active");

    expect(fixture.runTurn).not.toHaveBeenCalled();
    expect(redactNotices(fixture.sink)).toEqual([]);
    expect(capture.events.filter(({ event }) => event === "dlp_redaction")).toEqual([]);
  });
});
