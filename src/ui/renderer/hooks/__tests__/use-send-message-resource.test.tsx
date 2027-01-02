// @vitest-environment jsdom
/** Keep server-resource fences out of the user input field; main's resource bound measures content parts. Refused sends
 * must preserve recoverable composer state. */
import "../../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, renderHook } from "@testing-library/react";
import { useSendMessage, type UseSendMessageDeps } from "../use-send-message.js";
import { useChatState } from "../use-chat-state.js";
import { discardDeletedSessionDrafts, getRefusedDrafts, hasPendingQueueDraft } from "../../state/refused-conversation-drafts.js";
import { takeComposerDraft } from "../../state/composer-draft-store.js";
import { makeMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import { deferred } from "../../../../__tests__/support/deferred.js";
import type { AveApi } from "../../types.js";
import { MCP_RESOURCE_FENCE_OPEN } from "../../../../shared/mcp-resource-bounds.js";
import type { Attachment } from "../../types/attachments.js";
import type { UserContentPart } from "../../../../engine/llm/types.js";
import { DEFAULT_SUBSCRIPTION_RUNTIME_CAPABILITIES, type SubscriptionChatRuntimeSelection } from "../../../../shared/subscription-runtime.js";
import { selectSubscriptionRuntimeUiPolicy } from "../../utils/subscription-runtime-ui-policy.js";
import { resolveComposerRuntimeGates } from "../../components/ChatComposerDock.js";

const FENCE = [
  `${MCP_RESOURCE_FENCE_OPEN} server="hr-mcp" uri="file:///policy.md">`,
  "SERVER BODY",
  "</mcp-resource>",
].join("\n");

const RESOURCE: Attachment = {
  id: "r1",
  n: 1,
  kind: "resource",
  serverId: "hr-mcp",
  uri: "file:///policy.md",
  label: "policy.md",
  text: FENCE,
  truncated: false,
};

const RAW_LOCAL_ATTACHMENTS: Attachment[] = [
  {
    id: "image-1",
    n: 1,
    kind: "image",
    path: "C:/work/diagram.png",
    mimeType: "image/png",
    width: 2,
    height: 2,
    bytes: 4,
    dataUrl: "data:image/png;base64,AAAA",
  },
  {
    id: "file-2",
    n: 2,
    kind: "file",
    path: "C:/work/brief.txt",
    name: "brief.txt",
    ext: "txt",
    bytes: 12,
  },
];

function setup(options?: {
  chatSend?: ReturnType<typeof vi.fn>;
  currentSessionIdRef?: { current: string };
  sessionLoad?: ReturnType<typeof vi.fn>;
  api?: Partial<AveApi>;
  attachments?: Attachment[];
  activeSubscriptionRuntime?: SubscriptionChatRuntimeSelection | null;
  subscriptionChatReady?: boolean | null;
  subscriptionImagesReady?: boolean;
  subscriptionFilesReady?: boolean;
  subscriptionRuntimePolicy?: UseSendMessageDeps["subscriptionRuntimePolicy"];
  llmVendor?: UseSendMessageDeps["llmVendor"];
  llmModel?: UseSendMessageDeps["llmModel"];
  llmRouteModalities?: UseSendMessageDeps["llmRouteModalities"];
  checkApiKey?: UseSendMessageDeps["checkApiKey"];
  activeChatModel?: UseSendMessageDeps["activeChatModel"];
  settingsReady?: boolean;
  streaming?: boolean;
  handleCompactCommand?: UseSendMessageDeps["handleCompactCommand"];
  /** Drive the real transcript hook instead of mocks for its entry functions. */
  realChatState?: boolean;
}) {
  const attachments = options?.attachments ?? [RESOURCE];
  const { api: mockApi, emitChatStream } = makeMockAveApi();
  const chatSend = options?.chatSend ?? vi.fn(async (...args: unknown[]) => {
    const { sendRequestId } = args[5] as { sendRequestId?: string };
    if (sendRequestId) emitChatStream({ type: "user_message", streamId: 2, text: String(args[0]), messageId: "accepted", sendRequestId });
    return { ok: true };
  });
  const chatAbort = vi.fn(async () => ({ ok: true }));
  const resetStreamAccumulators = vi.fn();
  const markLastAssistantInterrupted = vi.fn();
  const unmarkLastAssistantInterrupted = vi.fn();
  const appendSystemEntry = vi.fn();
  const setQuestion = vi.fn();
  const onOpenSettings = vi.fn();
  const activeSubscriptionRuntime = options?.activeSubscriptionRuntime ?? null;
  const subscriptionRuntimePolicy = options?.subscriptionRuntimePolicy
    ?? selectSubscriptionRuntimeUiPolicy({
      activeSubscriptionRuntime,
      settingsLoaded: true,
      capabilities: activeSubscriptionRuntime === null || options?.subscriptionChatReady === null
        ? null
        : {
          ...DEFAULT_SUBSCRIPTION_RUNTIME_CAPABILITIES,
          chat: options?.subscriptionChatReady ?? false,
          images: options?.subscriptionImagesReady ?? false,
          imageAttachmentLimits: options?.subscriptionImagesReady
            ? {
              maxCount: 5,
              maxBytesPerImage: 25 * 1024 * 1024,
              maxTotalBytes: 25 * 1024 * 1024,
            }
            : null,
          files: options?.subscriptionFilesReady ?? false,
        },
    });
  const setAttachments = vi.fn();
  const beginStreamingRequest = vi.fn(() => 1);
  const dropUserEntry = vi.fn();
  const appendUserEntry = vi.fn();
  const setErrorWithThought = vi.fn();

  const api = { ...mockApi, chatSend, chatAbort, ...options?.api } as unknown as AveApi;
  const deps = {
    api,
    t: (key: string) => key,
    streaming: options?.streaming ?? false,
    markLastAssistantInterrupted,
    unmarkLastAssistantInterrupted,
    appendSystemEntry,
    checkApiKey: options?.checkApiKey ?? (async () => true),
    // The real composer output for "summarize [Resource #1]" plus one resource: the marker stays in the body, the fence rides
    // as its own part.
    composeOutgoing: (raw: string, sent: Attachment[]) => ({
      text: raw,
      attachments: sent.flatMap((attachment): UserContentPart[] => {
        if (attachment.kind === "resource") {
          return [{ type: "text", text: attachment.text }];
        }
        if (attachment.kind === "image") {
          return [{
            type: "image",
            image: attachment.dataUrl,
            mimeType: attachment.mimeType,
            width: attachment.width,
            height: attachment.height,
            bytes: attachment.bytes,
          }];
        }
        return [];
      }),
    }),
    appendUserEntry,
    dropUserEntry,
    resetStreamAccumulators,
    beginStreamingRequest,
    finishStreamingRequest: vi.fn(),
    captureHostStreamOwnership: () => () => true,
    setErrorWithThought,
    handleCompactCommand: options?.handleCompactCommand ?? vi.fn(),
    sessionLoad: options?.sessionLoad ?? vi.fn(),
    applyLoadedSession: vi.fn(),
    currentSessionId: "fixture-session",
    currentSessionIdRef: options?.currentSessionIdRef ?? { current: "fixture-session" },
    canSend: () => true,
    refreshSessions: vi.fn(),
    attachments,
    setAttachments,
    llmVendor: options?.llmVendor ?? "anthropic",
    llmModel: options?.llmModel ?? "claude-sonnet-4-5",
    ...(options?.llmRouteModalities !== undefined ? { llmRouteModalities: options.llmRouteModalities } : {}),
    llmReadyWithoutApiKey: true,
    activeChatModel: options?.activeChatModel
      ?? { kind: "api", vendor: "claude", model: options?.llmModel ?? "claude-sonnet-4-5" },
    subscriptionRuntimePolicy,
    settingsReady: options?.settingsReady ?? true,
    onOpenSettings,
    setQuestion,
    handleAskRef: { current: null },
  } as unknown as UseSendMessageDeps;

  let chat: ReturnType<typeof useChatState> | null = null;
  const { result } = renderHook(() => {
    const chatState = useChatState(api, () => {});
    chat = chatState;
    return useSendMessage(options?.realChatState
      ? {
        ...deps,
        appendUserEntry: chatState.appendUserEntry,
        dropUserEntry: chatState.dropUserEntry,
        resetStreamAccumulators: chatState.resetStreamAccumulators,
        markLastAssistantInterrupted: chatState.markLastAssistantInterrupted,
        unmarkLastAssistantInterrupted: chatState.unmarkLastAssistantInterrupted,
        appendSystemEntry: chatState.appendSystemEntry,
        setErrorWithThought: chatState.setErrorWithThought,
      }
      : deps);
  });
  return {
    result, chatSend, chatAbort, setQuestion, setAttachments, onOpenSettings, dropUserEntry, appendUserEntry, setErrorWithThought,
    beginStreamingRequest,
    resetStreamAccumulators, markLastAssistantInterrupted, unmarkLastAssistantInterrupted, appendSystemEntry,
    chat: () => chat as unknown as ReturnType<typeof useChatState>,
    emitChatStream,
  };
}

describe("handleAsk — a turn carrying an attached resource", () => {
  it("uses the same location selector for the optimistic echo and refused-send removal", async () => {
    const attachments: Attachment[] = [{ id: "ref", n: 1, kind: "file", path: "src/app.ts", name: "app.ts",
      ext: "ts", bytes: 0, reference: true,
      location: { startLine: 3, endLine: 5, turnId: "turn-1", hunkId: "hunk-1" } }];
    const refused = vi.fn(async () => ({ ok: false, error: "file-reference-stale" }));
    const { result, appendUserEntry, dropUserEntry, setQuestion, setAttachments } = setup({ attachments, chatSend: refused });
    await act(async () => { await result.current.handleAsk("explain [File #1]"); });
    const display = 'explain [File #1 — path: "src/app.ts" — lines: 3-5 — turn: "turn-1" — hunk: "hunk-1"]';
    expect(appendUserEntry).toHaveBeenCalledWith(display, undefined, expect.any(String));
    expect(dropUserEntry).toHaveBeenCalledWith(display, appendUserEntry.mock.calls[0][2]);
    expect(setQuestion.mock.calls.at(-1)?.[0]("")).toBe("explain [File #1]");
    expect(setAttachments.mock.calls.at(-1)?.[0]([])).toEqual(attachments);
  });

  it("tells the host when the text comes from a suggestion card", async () => {
    const { result, chatSend } = setup();
    const intent = { inputOrigin: "user-keyboard" as const, token: "t" };
    await act(async () => { await result.current.handleAsk("typed", "default", intent); });
    await act(async () => { await result.current.handleAsk("chosen", "default", intent, { preserveComposer: true }); });
    expect(chatSend.mock.calls.map((call) => (call[5] as { suggested?: true }).suggested)).toEqual([undefined, true]);
  });

  it("passes the fence as an ATTACHMENT and never inside the input string", async () => {
    const { result, chatSend } = setup();

    await act(async () => {
      await result.current.handleAsk("summarize [Resource #1]");
    });

    expect(chatSend).toHaveBeenCalledTimes(1);
    const [input, parts] = chatSend.mock.calls[0] as [string, UserContentPart[]];
    // The bound main enforces counts fences in the PARTS. If a future change folds the two arguments together, this is the
    // assertion that notices — `composeOutgoing`'s own tests cannot, because they never see this call.
    expect(input).toBe("summarize [Resource #1]");
    expect(input).not.toContain(MCP_RESOURCE_FENCE_OPEN);
    expect(input).not.toContain("SERVER BODY");
    expect(parts).toEqual([{ type: "text", text: FENCE }]);
  });

  it.each(["too-many-resource-attachments", "session-owner-unavailable", "session-owner-retry", "turn-cancelled-before-start"])("restores the draft AND its attachments when the send is refused (%s)", async reason => {
    // The composer is cleared before the awaited send, which commits and lets the
    // marker-sync effect drop every attachment. Restoring only the text would leave
    // `[Resource #1]` in the draft with nothing behind it — a dangling reference that
    // resends as a marker the model cannot resolve.
    const chatSend = vi.fn(async () => {
      throw new Error(`Error invoking remote method 'ave:chat:send': Error: ${reason}`);
    });
    const { result, setQuestion, setAttachments, dropUserEntry } = setup({ chatSend });

    await act(async () => {
      await result.current.handleAsk("summarize [Resource #1]");
    });

    expect(dropUserEntry).toHaveBeenCalledWith("summarize [Resource #1]", expect.any(String));
    // Both halves restored, and both as updaters so a draft started during the send wins.
    const restoredText = setQuestion.mock.calls[setQuestion.mock.calls.length - 1]?.[0] as (current: string) => string;
    expect(typeof restoredText).toBe("function");
    expect(restoredText("")).toBe("summarize [Resource #1]");
    expect(restoredText("something the user typed")).toBe("something the user typed");

    expect(setAttachments).toHaveBeenCalled();
    const restoredParts = setAttachments.mock.calls[setAttachments.mock.calls.length - 1]?.[0] as (c: Attachment[]) => Attachment[];
    expect(typeof restoredParts).toBe("function");
    expect(restoredParts([])).toEqual([RESOURCE]);
    expect(restoredParts([RESOURCE])).toEqual([RESOURCE]);
  });

  it("empties the field immediately but retains the input through the matching receipt", async () => {
    const pending = deferred<void>();
    const chatSend = vi.fn(async (..._args: unknown[]) => {
      await pending.promise;
      throw new Error("answer failed");
    });
    const s = setup({ chatSend });
    const text = "summarize [Resource #1]";
    let turn: Promise<void> | undefined;
    await act(async () => {
      turn = s.result.current.handleAsk(text);
    });
    expect(s.appendUserEntry).toHaveBeenCalledWith(text, undefined, expect.any(String));
    expect(s.setQuestion.mock.calls).toEqual([[""]]);
    expect(s.setAttachments.mock.calls).toEqual([[[]]]);
    const { sendRequestId } = chatSend.mock.calls[0][5] as { sendRequestId: string };
    act(() => s.emitChatStream({ type: "user_message", streamId: 1, text, sendRequestId: "other" }));
    expect(hasPendingQueueDraft("fixture-session")).toBe(true);
    act(() => s.emitChatStream({ type: "user_message", streamId: 2, text, sendRequestId }));
    expect(hasPendingQueueDraft("fixture-session")).toBe(false);
    await act(async () => {
      pending.resolve();
      await turn;
    });
    expect(s.setQuestion).toHaveBeenCalledOnce();
    expect(s.setAttachments).toHaveBeenCalledOnce();
    expect(getRefusedDrafts("fixture-session")).toEqual([]);
    expect(s.dropUserEntry).not.toHaveBeenCalled();
    expect(s.setErrorWithThought).toHaveBeenCalledOnce();
  });

  it("retains a refused draft for manual recovery when the user has typed another one", async () => {
    let available = true;
    const reason = "turn-cancelled-before-start";
    const chatSend = vi.fn(async () => {
      available = false;
      throw new Error(`Error: ${reason}`);
    });
    const s = setup({ chatSend });
    const text = "summarize [Resource #1]";
    try {
      await act(async () => s.result.current.handleAsk(text, "default", undefined, { canReplaceDraft: () => available }));
      expect(s.chatSend).toHaveBeenCalledOnce();
      expect(s.setQuestion.mock.calls).toEqual([[""]]);
      expect(s.setAttachments.mock.calls).toEqual([[[]]]);
      expect(s.dropUserEntry).toHaveBeenCalledOnce();
      expect(hasPendingQueueDraft("fixture-session")).toBe(false);
      expect(getRefusedDrafts("fixture-session")).toEqual([
        expect.objectContaining({ question: text, attachments: [RESOURCE], error: reason }),
      ]);
    } finally {
      discardDeletedSessionDrafts("fixture-session");
    }
  });

  it("acknowledges staged composer history only after host admission", async () => {
    const onAccepted = vi.fn();
    const s = setup({ attachments: [], settingsReady: false });
    await act(async () => s.result.current.handleAsk('<app-message source="app:fixture">review</app-message>', "app-message", undefined, { onAccepted }));
    expect(onAccepted).not.toHaveBeenCalled();
    expect(s.chatSend).not.toHaveBeenCalled();
  });

  it("notifies the staged composer to restore plain draft text after a refusal", async () => {
    const onAccepted = vi.fn();
    const onRefused = vi.fn();
    const s = setup({ attachments: [], chatSend: vi.fn(async () => ({ ok: false, error: "streaming-active" })) });
    await act(async () => s.result.current.handleAsk('<app-message source="app:fixture">review</app-message>', "app-message", undefined, { onAccepted, onRefused }));
    expect(onAccepted).not.toHaveBeenCalled();
    expect(onRefused).toHaveBeenCalledOnce();
    expect(s.chatSend.mock.calls[0]?.[2]).toBe("app-emitted");
  });

  it("never puts a staged envelope in the composer when a staged send throws", async () => {
    // For a staged mode the first argument IS the provenance envelope, not anything the
    // user typed. Handing it back as a draft would offer server-authored text as the
    // user's own words — the laundering this feature exists to prevent, reintroduced by
    // a repair for a UX complaint.
    const envelope = `<mcp-prompt source="mcp-prompt:hr-mcp">\nrun the audit\n</mcp-prompt>`;
    const chatSend = vi.fn(async () => {
      throw new Error("Error invoking remote method 'ave:chat:send': Error: missing-mcp-prompt-envelope");
    });
    const { result, setQuestion, dropUserEntry } = setup({ chatSend, attachments: [] });

    await act(async () => {
      await result.current.handleAsk(envelope, "mcp-prompt");
    });

    // The clear at send time is the only call; nothing restores the envelope.
    for (const [value] of setQuestion.mock.calls) {
      const restored = typeof value === "function" ? (value as (c: string) => string)("") : value;
      expect(restored).not.toContain("mcp-prompt source=");
      expect(restored).not.toContain("run the audit");
    }
    // The staged bubble is not dropped either — a staged turn renders as an imported trigger card, which this repair does not
    // own.
    expect(dropUserEntry).not.toHaveBeenCalled();
  });

  it("blocks unsupported subscription image and file egress without changing the draft", async () => {
    const confirm = vi.spyOn(window, "confirm");
    try {
      const {
        result,
        chatSend,
        setQuestion,
        setAttachments,
        setErrorWithThought,
      } = setup({
        attachments: RAW_LOCAL_ATTACHMENTS,
        activeSubscriptionRuntime: { kind: "subscription", provider: "codex" },
        subscriptionChatReady: true,
      });

      await act(async () => {
        await result.current.handleAsk("review [Image #1] [File #2]");
      });

      expect(confirm).not.toHaveBeenCalled();
      expect(chatSend).not.toHaveBeenCalled();
      // The block happens before composer clearing and cleanup, preserving the exact draft + attachments until this runtime
      // supports raw upload.
      expect(setQuestion).not.toHaveBeenCalled();
      expect(setAttachments).not.toHaveBeenCalled();
      expect(setErrorWithThought).toHaveBeenCalledWith("app.subscriptionAttachmentUnsupported");
    } finally {
      confirm.mockRestore();
    }
  });

  it("blocks a verified subscription image that exceeds its negotiated byte budget", async () => {
    const subscriptionRuntimePolicy = selectSubscriptionRuntimeUiPolicy({
      activeSubscriptionRuntime: { kind: "subscription", provider: "codex" },
      settingsLoaded: true,
      capabilities: {
        ...DEFAULT_SUBSCRIPTION_RUNTIME_CAPABILITIES,
        chat: true,
        images: true,
        imageAttachmentLimits: {
          maxCount: 5,
          maxBytesPerImage: 3,
          maxTotalBytes: 3,
        },
      },
    });
    const { result, chatSend, setQuestion, setAttachments, setErrorWithThought } = setup({
      attachments: RAW_LOCAL_ATTACHMENTS.filter((attachment) => attachment.kind === "image"),
      subscriptionRuntimePolicy,
    });

    await act(async () => {
      await result.current.handleAsk("review [Image #1]");
    });

    expect(chatSend).not.toHaveBeenCalled();
    expect(setQuestion).not.toHaveBeenCalled();
    expect(setAttachments).not.toHaveBeenCalled();
    expect(setErrorWithThought).toHaveBeenCalledWith("app.subscriptionAttachmentUnsupported");
  });

  it("sends a verified subscription image without consulting the inactive API-key model", async () => {
    const confirm = vi.spyOn(window, "confirm");
    try {
      const { result, chatSend, setErrorWithThought } = setup({
        attachments: RAW_LOCAL_ATTACHMENTS.filter((attachment) => attachment.kind === "image"),
        activeSubscriptionRuntime: { kind: "subscription", provider: "codex" },
        subscriptionChatReady: true,
        subscriptionImagesReady: true,
        subscriptionFilesReady: false,
        llmVendor: "openai",
        llmModel: "gpt-3.5-turbo",
      });

      await act(async () => {
        await result.current.handleAsk("review [Image #1]");
      });

      expect(confirm).not.toHaveBeenCalled();
      expect(setErrorWithThought).not.toHaveBeenCalled();
      expect(chatSend).toHaveBeenCalledTimes(1);
      const [, parts] = chatSend.mock.calls[0] as [string, UserContentPart[]];
      expect(parts).toEqual([expect.objectContaining({ type: "image", image: "data:image/png;base64,AAAA" })]);
    } finally {
      confirm.mockRestore();
    }
  });

  it("does not send while the initial runtime settings snapshot is unresolved", async () => {
    const checkApiKey = vi.fn(async () => true);
    const { result, chatSend } = setup({
      attachments: [],
      settingsReady: false,
      checkApiKey,
    });

    await act(async () => {
      await result.current.handleAsk("wait for authoritative runtime selection");
    });

    expect(checkApiKey).not.toHaveBeenCalled();
    expect(chatSend).not.toHaveBeenCalled();
  });

  it("does not send to a vendor default when main reports no connected provider", async () => {
    // The keyless gate and a stored key for some other vendor must not make a first-run send go out on a model nobody chose;
    // the user is taken to provider setup and the draft stays.
    const checkApiKey = vi.fn(async () => true);
    const { result, chatSend, onOpenSettings, setQuestion } = setup({
      attachments: [],
      activeChatModel: { kind: "none", reason: "no-connected-provider" },
      checkApiKey,
    });

    await act(async () => {
      await result.current.handleAsk("hello on a fresh profile");
    });

    expect(chatSend).not.toHaveBeenCalled();
    expect(onOpenSettings).toHaveBeenCalledWith("llm");
    expect(setQuestion).not.toHaveBeenCalledWith("");
  });

  it("does not consult an inactive stored API key when subscription chat is unavailable", async () => {
    const checkApiKey = vi.fn(async () => true);
    const { result, chatSend } = setup({
      attachments: [],
      activeSubscriptionRuntime: { kind: "subscription", provider: "codex" },
      subscriptionChatReady: false,
      checkApiKey,
    });

    await act(async () => {
      await result.current.handleAsk("do not fall back to the legacy key");
    });

    expect(checkApiKey).not.toHaveBeenCalled();
    expect(chatSend).not.toHaveBeenCalled();
  });

  it("does not consult an inactive stored API key while subscription chat verification is pending", async () => {
    const checkApiKey = vi.fn(async () => true);
    const { result, chatSend } = setup({
      attachments: [],
      activeSubscriptionRuntime: { kind: "subscription", provider: "codex" },
      subscriptionChatReady: null,
      checkApiKey,
    });

    await act(async () => {
      await result.current.handleAsk("do not fall back while login status is pending");
    });

    expect(checkApiKey).not.toHaveBeenCalled();
    expect(chatSend).not.toHaveBeenCalled();
  });
});

describe("handleAsk — the host refuses the send with a resolved value", () => {
  it.each([
    ["the command port's { ok: false }", { ok: false, error: "session-mismatch" }, "formatIpcError.sessionMismatch"],
    ["the taken-lease { error } frame", { error: "streaming-active" }, "formatIpcError.streamingActive"],
    ["an invalid keyboard record", { ok: false, error: "input-attestation-refused" }, "formatIpcError.inputAttestationRefused"],
    ["an expired keyboard intent", { ok: false, error: "user-keyboard-required" }, "app.sendNeedsKeyboard"],
  ])("takes the bubble back and tells the user — %s", async (_label, frame, expectedKey) => {
    const chatSend = vi.fn(async () => frame);
    const { result, setQuestion, dropUserEntry, setErrorWithThought } = setup({ chatSend, attachments: [] });

    await act(async () => {
      await result.current.handleAsk("a question");
    });

    expect(dropUserEntry).toHaveBeenCalledWith("a question", expect.any(String));
    expect(setErrorWithThought).toHaveBeenCalledWith(expectedKey);
    const restore = setQuestion.mock.calls[setQuestion.mock.calls.length - 1]?.[0] as (current: string) => string;
    expect(restore("")).toBe("a question");
  });

  it("parks a late refused send under its original conversation after a switch", async () => {
    const currentSessionIdRef = { current: "fixture-session" };
    const chatSend = vi.fn(async () => {
      currentSessionIdRef.current = "replacement-session";
      return { ok: false, error: "session-mismatch" };
    });
    const { result, setQuestion, dropUserEntry } = setup({ chatSend, currentSessionIdRef, attachments: [] });

    await act(async () => { await result.current.handleAsk("original text"); });

    expect(setQuestion.mock.calls).toEqual([[""]]);
    expect(dropUserEntry).not.toHaveBeenCalled();
    expect(takeComposerDraft("fixture-session").text).toBe("original text");
    expect(takeComposerDraft("replacement-session").text).toBe("");
  });

  it("keeps the attachments with a late refusal in the original session instead of parking stripped markers", async () => {
    const currentSessionIdRef = { current: "fixture-session" };
    const chatSend = vi.fn(async () => {
      currentSessionIdRef.current = "replacement-session";
      return { ok: false, error: "session-mismatch" };
    });
    const s = setup({ chatSend, currentSessionIdRef, attachments: [RESOURCE] });
    const text = "summarize [Resource #1]";
    try {
      await act(async () => s.result.current.handleAsk(text));
      expect(s.setQuestion.mock.calls).toEqual([[""]]);
      expect(s.setAttachments.mock.calls).toEqual([[[]]]);
      expect(s.dropUserEntry).not.toHaveBeenCalled();
      expect(takeComposerDraft("fixture-session").text).toBe("");
      expect(getRefusedDrafts("fixture-session")).toEqual([expect.objectContaining({ question: text, attachments: [RESOURCE] })]);
      expect(getRefusedDrafts("replacement-session")).toEqual([]);
    } finally {
      discardDeletedSessionDrafts("fixture-session");
    }
  });

  it.each([
    { text: "answer", toolCalls: [], route: "llm" },
    { text: "", toolCalls: [], route: "default", stopReason: "interrupted" },
  ])("accepts the completed send when the conversation moved before its user frame: %j", async answer => {
    const currentSessionIdRef = { current: "fixture-session" };
    const chatSend = vi.fn(async () => {
      currentSessionIdRef.current = "replacement-session";
      return answer;
    });
    const s = setup({ chatSend, currentSessionIdRef, attachments: [RESOURCE] });
    const onAccepted = vi.fn();
    const onRefused = vi.fn();
    await act(async () => {
      await s.result.current.handleAsk("summarize [Resource #1]", "default", undefined, { onAccepted, onRefused });
    });
    expect(onAccepted).toHaveBeenCalledOnce();
    expect(onRefused).not.toHaveBeenCalled();
    expect(s.setQuestion.mock.calls).toEqual([[""]]);
    expect(s.setAttachments.mock.calls).toEqual([[[]]]);
    expect(getRefusedDrafts("fixture-session")).toEqual([]);
    expect(hasPendingQueueDraft("fixture-session")).toBe(false);
    expect(takeComposerDraft("fixture-session").text).toBe("");
    expect(chatSend).toHaveBeenCalledOnce();
  });

  it.each([
    undefined,
    { ok: true },
    { text: "answer", toolCalls: [] },
    { ok: false, error: "turn-cancelled-before-start" },
    { text: "", stopReason: "interrupted" },
    { text: "", stopReason: "interrupted", projectWorkRevoked: true },
    { ok: false, error: "project-scope-changed" },
  ])("restores the input when a turn ends before admission: %j", async answer => {
    const chatSend = vi.fn(async () => answer);
    const s = setup({ chatSend });
    const onAccepted = vi.fn();
    const onRefused = vi.fn();
    await act(async () => {
      await s.result.current.handleAsk("a question", "default", undefined, { onAccepted, onRefused });
    });
    expect(onAccepted).not.toHaveBeenCalled();
    expect(onRefused).toHaveBeenCalledOnce();
    expect(s.dropUserEntry).toHaveBeenCalledWith("a question", s.appendUserEntry.mock.calls[0][2]);
    expect(s.setQuestion.mock.calls.at(-1)?.[0]("")).toBe("a question");
    expect(s.setAttachments.mock.calls.at(-1)?.[0]([])).toEqual([RESOURCE]);
    expect(s.setErrorWithThought).toHaveBeenCalledOnce();
  });
});

describe("handleAsk — a send while a turn is still running", () => {
  it("interrupts an explicitly submitted app draft while preserving its envelope and provenance", async () => {
    const s = setup({ streaming: true, attachments: [] });
    const intent = { inputOrigin: "user-keyboard" as const, token: "gesture" };
    const envelope = '<app-message source="app:fixture">new direction</app-message>';
    await act(async () => s.result.current.handleAsk(envelope, "app-message", intent, { injectHint: "interrupt" }));
    expect(s.chatSend).toHaveBeenCalledWith(envelope, [], "app-emitted", intent, undefined, { expectedSessionId: "fixture-session", interrupt: true });
    expect(s.markLastAssistantInterrupted).toHaveBeenCalledOnce();
  });

  it("does not interrupt an app draft without explicit keyboard authority", async () => {
    const s = setup({ streaming: true, attachments: [] });
    await act(async () => s.result.current.handleAsk("app text", "app-message", undefined, { injectHint: "interrupt" }));
    expect(s.chatSend.mock.calls[0]?.[2]).toBe("app-emitted");
    expect(s.chatSend.mock.calls[0]?.[5]).toEqual({ expectedSessionId: "fixture-session" });
    expect(s.markLastAssistantInterrupted).not.toHaveBeenCalled();
  });

  it("asks the host to interrupt inside the same call instead of awaiting an abort first", async () => {
    const { result, chatSend, chatAbort, resetStreamAccumulators, markLastAssistantInterrupted } = setup({
      streaming: true,
      attachments: [],
    });

    await act(async () => {
      await result.current.handleAsk("new direction");
    });

    expect(chatAbort).not.toHaveBeenCalled();
    expect(markLastAssistantInterrupted).toHaveBeenCalledTimes(1);
    expect(chatSend).toHaveBeenCalledTimes(1);
    expect(chatSend.mock.calls[0]?.[5]).toEqual({ expectedSessionId: "fixture-session", interrupt: true, sendRequestId: expect.any(String) });
    // The interrupted turn's closing frame finalizes its own entry from the accumulators; clearing them here would leave that
    // entry open.
    expect(resetStreamAccumulators).not.toHaveBeenCalled();
  });

  it("marks the running turn only once the send actually goes out — a command handled locally leaves it alone", async () => {
    const handleCompactCommand = vi.fn(async () => true);
    const { result, chatSend, markLastAssistantInterrupted } = setup({
      streaming: true, attachments: [], handleCompactCommand,
    });

    await act(async () => {
      await result.current.handleAsk("/compact");
    });

    expect(handleCompactCommand).toHaveBeenCalledWith("/compact");

    expect(chatSend).not.toHaveBeenCalled();
    expect(markLastAssistantInterrupted).not.toHaveBeenCalled();
  });

  it("takes the marker back and notes the refusal beside the live answer when the host declines the interrupt", async () => {
    const chatSend = vi.fn(async () => ({ ok: false, error: "user-keyboard-required" }));
    const {
      result, markLastAssistantInterrupted, unmarkLastAssistantInterrupted, appendSystemEntry,
      setErrorWithThought, dropUserEntry, setQuestion,
    } = setup({ chatSend, streaming: true, attachments: [] });

    await act(async () => {
      await result.current.handleAsk("new direction");
    });

    expect(markLastAssistantInterrupted).toHaveBeenCalledTimes(1);
    expect(unmarkLastAssistantInterrupted).toHaveBeenCalledTimes(1);
    expect(appendSystemEntry).toHaveBeenCalledWith("app.sendNeedsKeyboard");
    // The running turn's entry stays open for its own stream; an error close here would split the answer.
    expect(setErrorWithThought).not.toHaveBeenCalled();
    expect(dropUserEntry).toHaveBeenCalledTimes(1);
    const restore = setQuestion.mock.calls.at(-1)?.[0] as ((q: string) => string) | string;
    expect(typeof restore === "function" ? restore("") : restore).toBe("new direction");
  });

  it("keeps the badge when the host refused only after it had already stopped the turn", async () => {
    const chatSend = vi.fn(async () => ({ ok: false, error: "session-mismatch", interrupted: true }));
    const {
      result, markLastAssistantInterrupted, unmarkLastAssistantInterrupted, appendSystemEntry, setErrorWithThought,
    } = setup({ chatSend, streaming: true, attachments: [] });

    await act(async () => {
      await result.current.handleAsk("new direction");
    });

    expect(markLastAssistantInterrupted).toHaveBeenCalledTimes(1);
    expect(unmarkLastAssistantInterrupted).not.toHaveBeenCalled();
    expect(appendSystemEntry).toHaveBeenCalledTimes(1);
    expect(setErrorWithThought).not.toHaveBeenCalled();
  });

  it("takes the marker back when an interrupting send fails for any other reason", async () => {
    const chatSend = vi.fn(async () => { throw new Error("ipc channel closed"); });
    const { result, markLastAssistantInterrupted, unmarkLastAssistantInterrupted } = setup({ chatSend, streaming: true, attachments: [] });

    await act(async () => {
      await result.current.handleAsk("new direction");
    });

    expect(markLastAssistantInterrupted).toHaveBeenCalledTimes(1);
    expect(unmarkLastAssistantInterrupted).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("keeps the interrupt's own receipt when the previous send is refused (receipt first %s)", async receiptFirst => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const chatSend = vi.fn((..._args: unknown[]) => first.promise)
      .mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const s = setup({ chatSend, streaming: true, realChatState: true });
    const text = "identical [Resource #1]";
    const refused = vi.fn();
    const accepted = vi.fn();
    let a: Promise<void> | undefined;
    let b: Promise<void> | undefined;
    try {
      await act(async () => { a = s.result.current.handleAsk(text, "default", undefined, { onRefused: refused }); });
      await act(async () => { b = s.result.current.handleAsk(text, "default", undefined, { onAccepted: accepted }); });
      const [idA, idB] = chatSend.mock.calls.map(call => (call[5] as { sendRequestId: string }).sendRequestId);
      expect(idA).not.toBe(idB);
      expect(s.chat().entries).toMatchObject([{ awaitingHostId: idA }, { awaitingHostId: idB }]);
      const receive = () => act(() => s.emitChatStream({ type: "user_message", streamId: 2, text, sendRequestId: idB, messageId: "second" }));
      if (receiptFirst) {
        receive();
        expect(s.chat().entries).toMatchObject([{ awaitingHostId: idA }, { messageId: "second" }]);
      }
      await act(async () => {
        first.resolve({ ok: false, error: "turn-cancelled-before-start" });
        await a;
      });
      if (!receiptFirst) receive();
      await act(async () => {
        second.resolve({ text: "done", stopReason: "end_turn" });
        await b;
      });
      expect(s.chat().entries).toMatchObject([{ kind: "user", text, messageId: "second" }]);
      expect(s.chat().entries[0]).not.toHaveProperty("awaitingHostId");
      expect(refused).toHaveBeenCalledOnce();
      expect(accepted).toHaveBeenCalledOnce();
      expect(hasPendingQueueDraft("fixture-session")).toBe(false);
      expect(getRefusedDrafts("fixture-session")).toEqual([
        expect.objectContaining({ question: text, attachments: [RESOURCE] }),
      ]);
    } finally {
      discardDeletedSessionDrafts("fixture-session");
    }
  });

  it("in the real transcript: the streaming answer wears the badge and the new question lands after it", async () => {
    const pending = deferred<unknown>();
    const chatSend = vi.fn((..._args: unknown[]) => pending.promise);
    const { result, chat, emitChatStream } = setup({ chatSend, streaming: true, attachments: [], realChatState: true });
    act(() => chat().appendUserEntry("first"));
    act(() => emitChatStream({ type: "text_delta", streamId: 1, text: "partial answer" }));
    let turn: Promise<void> | undefined;
    await act(async () => { turn = result.current.handleAsk("second"); });
    expect(chat().entries.map((e) => e.kind)).toEqual(["user", "assistant", "user"]);
    expect(chat().entries[1]).toMatchObject({ text: "partial answer", interrupted: true, streaming: true });
    expect(chat().entries[2]).toMatchObject({ kind: "user", text: "second" });
    const { sendRequestId } = chatSend.mock.calls[0][5] as { sendRequestId: string };
    await act(async () => {
      emitChatStream({ type: "user_message", streamId: 2, text: "second", messageId: "accepted", sendRequestId });
      pending.resolve({ ok: true });
      await turn;
    });
    expect(chat().entries[1]).toMatchObject({ interrupted: true, streaming: false });
    expect(chat().entries[2]).toMatchObject({ messageId: "accepted" });
  });

  it("in the real transcript: a refusal at admission takes the badge back and leaves a note, not a bubble", async () => {
    const chatSend = vi.fn(async () => ({ ok: false, error: "user-keyboard-required" }));
    const { result, chat, emitChatStream } = setup({ chatSend, streaming: true, attachments: [], realChatState: true });
    act(() => chat().appendUserEntry("first"));
    act(() => emitChatStream({ type: "text_delta", streamId: 1, text: "partial answer" }));

    await act(async () => {
      await result.current.handleAsk("second");
    });

    expect(chat().entries.map((e) => e.kind)).toEqual(["user", "assistant", "system"]);
    expect(chat().entries[1]).toMatchObject({ text: "partial answer", streaming: true });
    expect(chat().entries[1]).not.toHaveProperty("interrupted");
    expect(chat().entries[2]).toMatchObject({ text: "app.sendNeedsKeyboard" });
  });

  it("in the real transcript: a refusal after the abort keeps the badge on the cut-short answer", async () => {
    const chatSend = vi.fn(async () => ({ ok: false, error: "session-mismatch", interrupted: true }));
    const { result, chat, emitChatStream } = setup({ chatSend, streaming: true, attachments: [], realChatState: true });
    act(() => chat().appendUserEntry("first"));
    act(() => emitChatStream({ type: "text_delta", streamId: 1, text: "partial answer" }));

    await act(async () => {
      await result.current.handleAsk("second");
    });
    act(() => emitChatStream({ type: "done", streamId: 1 }));

    expect(chat().entries.map((e) => e.kind)).toEqual(["user", "assistant", "system"]);
    expect(chat().entries[1]).toMatchObject({ text: "partial answer", interrupted: true, streaming: false });
  });

  it("starts a fresh turn from empty accumulators and no interrupt flag when nothing is running", async () => {
    const { result, chatSend, resetStreamAccumulators, markLastAssistantInterrupted } = setup({ attachments: [] });

    await act(async () => {
      await result.current.handleAsk("first question");
    });

    expect(markLastAssistantInterrupted).not.toHaveBeenCalled();
    expect(chatSend.mock.calls[0]?.[5]).toEqual({ expectedSessionId: "fixture-session", sendRequestId: expect.any(String) });
    expect(resetStreamAccumulators).toHaveBeenCalledTimes(1);
  });
});

describe("handleAsk — /load", () => {
  it("reports a session that could not be opened instead of finishing as if it had", async () => {
    const sessionLoad = vi.fn(async () => false);
    const chatSessions = vi.fn(async () => ({
      current: "s-current",
      sessions: [{ id: "s-held-by-another-tile", modifiedAt: "2026-08-28T00:00:00.000Z", title: "", sessionKind: "main" }],
    }));
    const { result, chatSend, setErrorWithThought } = setup({
      sessionLoad,
      api: { chatSessions } as unknown as Partial<AveApi>,
    });

    await act(async () => {
      await result.current.handleAsk("/load s-held");
    });

    expect(sessionLoad).toHaveBeenCalledWith("s-held-by-another-tile", expect.any(Function));
    expect(setErrorWithThought).toHaveBeenCalledWith("app.sessionLoadFailed");
    expect(chatSend).not.toHaveBeenCalled();
  });
});

describe("handleAsk — images on a model that cannot read them", () => {
  const TEXT_ONLY = { llmVendor: "openai" as const, llmModel: "gpt-3.5-turbo" };
  const IMAGE_ONLY = RAW_LOCAL_ATTACHMENTS.filter((attachment) => attachment.kind === "image");

  it("refuses the send outright and leaves the draft and its attachments alone", async () => {
    // The refusal is what the user gets instead of a question: nothing is dropped on the way to a text-only model, and nothing
    // is taken from the composer, so removing the images or switching models is a one-step recovery.
    const {
      result, chatSend, setQuestion, setAttachments, setErrorWithThought, beginStreamingRequest,
    } = setup({ attachments: IMAGE_ONLY, ...TEXT_ONLY });

    await act(async () => {
      await result.current.handleAsk("review [Image #1]");
    });

    expect(chatSend).not.toHaveBeenCalled();
    // Above the turn counter and the stream lease: no lease is taken, so none has to be handed back, and the composer never
    // blinks empty.
    expect(beginStreamingRequest).not.toHaveBeenCalled();
    expect(setQuestion).not.toHaveBeenCalled();
    expect(setAttachments).not.toHaveBeenCalled();
    expect(setErrorWithThought).toHaveBeenCalledWith("app.visionNotSupported llmTab.imageInputRecovery");
  });

  it("refuses images a model's name would let through when the catalog lists it as text only", async () => {
    // GPT-4 (2023) reads no images; the name rules matched it as gpt-4*.
    const { result, chatSend, setErrorWithThought } = setup({ attachments: IMAGE_ONLY, llmVendor: "openai", llmModel: "gpt-4" });

    await act(async () => {
      await result.current.handleAsk("review [Image #1]");
    });

    expect(chatSend).not.toHaveBeenCalled();
    expect(setErrorWithThought).toHaveBeenCalledWith("app.visionNotSupported llmTab.imageInputRecovery");
  });

  it("sends images when the route's endpoint reports the model reads them", async () => {
    const { result, chatSend, setErrorWithThought } = setup({
      attachments: IMAGE_ONLY,
      ...TEXT_ONLY,
      llmRouteModalities: { inputModalities: { input: ["text", "image"], source: "provider-reported" } },
    });

    await act(async () => {
      await result.current.handleAsk("review [Image #1]");
    });

    expect(setErrorWithThought).not.toHaveBeenCalled();
    expect(chatSend).toHaveBeenCalledTimes(1);
  });

  it("disables the composer's send on the same condition the send path refuses", () => {
    const gates = (llmModel: string, llmRouteModalities?: UseSendMessageDeps["llmRouteModalities"]) => resolveComposerRuntimeGates({
      settingsLoaded: true,
      attachments: IMAGE_ONLY,
      llmVendor: "openai",
      llmModel,
      ...(llmRouteModalities !== undefined ? { llmRouteModalities } : {}),
    }).draftImagesRejectedByModel;
    expect(gates("gpt-4")).toBe(true);
    expect(gates("gpt-3.5-turbo", { inputModalities: { input: ["text", "image"], source: "provider-reported" } })).toBe(false);
    expect(gates("gpt-4o")).toBe(false);
  });

  it("sends once the images are gone, on the same text-only model", async () => {
    const { result, chatSend, setErrorWithThought } = setup({ attachments: [], ...TEXT_ONLY });

    await act(async () => {
      await result.current.handleAsk("review the brief");
    });

    expect(setErrorWithThought).not.toHaveBeenCalled();
    expect(chatSend).toHaveBeenCalledTimes(1);
  });
});

describe("handleAsk — a suggestion sent beside the composer", () => {
  it("sends the text alone, reports the host's admission before the turn ends, and leaves the draft", async () => {
    let endTurn: (value: unknown) => void = () => undefined;
    const chatSend = vi.fn((..._args: unknown[]) => new Promise(resolve => { endTurn = resolve; }));
    const { result, setQuestion, setAttachments, emitChatStream } = setup({ attachments: RAW_LOCAL_ATTACHMENTS, chatSend });
    const onAccepted = vi.fn();
    const onRefused = vi.fn();
    let turn: Promise<void> | undefined;
    await act(async () => {
      turn = result.current.handleAsk("Set up search", "default", undefined, { preserveComposer: true, onAccepted, onRefused });
    });

    const [text, parts, origin, , , options] = chatSend.mock.calls[0] ?? [];
    expect([text, parts, origin]).toEqual(["Set up search", [], "user-keyboard"]);
    const { sendRequestId } = options as { sendRequestId: string };
    act(() => emitChatStream({ type: "user_message", streamId: 1, text: "other", sendRequestId: "another-send" }));
    expect(onAccepted).not.toHaveBeenCalled();
    act(() => emitChatStream({ type: "user_message", streamId: 2, text: "Set up search", sendRequestId }));
    expect(onAccepted).toHaveBeenCalledOnce();

    await act(async () => { endTurn({ ok: true }); await turn; });
    expect(onRefused).not.toHaveBeenCalled();
    expect(setQuestion).not.toHaveBeenCalled();
    expect(setAttachments).not.toHaveBeenCalled();
  });

  it("reports a refusal without putting the text in the composer", async () => {
    const { result, setQuestion, setAttachments, dropUserEntry, setErrorWithThought } = setup({
      chatSend: vi.fn(async () => ({ ok: false, error: "session-mismatch" })),
    });
    const onAccepted = vi.fn();
    const onRefused = vi.fn();
    await act(async () => {
      await result.current.handleAsk("Set up search", "default", undefined, { preserveComposer: true, onAccepted, onRefused });
    });
    expect(onRefused).toHaveBeenCalledOnce();
    expect(onAccepted).not.toHaveBeenCalled();
    expect(dropUserEntry).toHaveBeenCalledWith("Set up search", expect.any(String));
    expect(setErrorWithThought).toHaveBeenCalledOnce();
    expect(setQuestion).not.toHaveBeenCalled();
    expect(setAttachments).not.toHaveBeenCalled();
  });
});

describe("the renderer asks nothing through the browser", () => {
  it("has no browser confirmation call left anywhere under src/", () => {
    // Both remaining call sites were removed: a stored permission decision is
    // revoked at once, and a text-only model refuses images rather than offering
    // to drop them. The browser dialog blocks the renderer JS thread and its
    // Chromium alert ignores window focus on macOS, so a new one is a defect
    // whatever it asks. The update dialog is a main-process `showMessageBox`.
    const SRC_DIR = resolve(fileURLToPath(import.meta.url), "../../../../..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.tsx?$/.test(entry.name)) {
          const text = readFileSync(full, "utf-8");
          for (const [index, line] of text.split("\n").entries()) {
            // Prose naming the removed call is not the removed call. Comments carry the WHY of its absence, so scanning them would
            // make the explanation itself the violation.
            const code = line
              .replace(/^\s*\*.*$/, "")
              .replace(/\/\/.*$/, "")
              .replace(/\/\*.*$/, "");
            if (/(?:^|[^.\w])(?:window\.|globalThis\.)?confirm\s*\(/.test(code)) {
              offenders.push(`${full}:${index + 1}`);
            }
          }
        }
      }
    };
    walk(SRC_DIR);
    expect(offenders).toEqual([]);
  });
});
