import "../../../../../test/renderer/setup.js";
import { useRef, useState } from "react";
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../../__tests__/support/deferred.js";
import { requiredFixture } from "../../../../__tests__/support/required-fixture.js";
import { ConversationInputQueue } from "../../../../engine/conversation-input-queue.js";
import { CONVERSATION_INPUT_MAX_CHARS, CONVERSATION_INPUT_MAX_ROWS } from "../../../../shared/conversation-input-limits.js";
import { MAIN_WINDOW_ROLE_QUERY_KEY, REMOTE_MAIN_WINDOW_ROLE, REMOTE_REFUSAL_EVENT } from "../../../../shared/main-window-role.js";
import { NO_SHORTCUT_OVERRIDES } from "../../../../shared/shortcuts.js";
import { t } from "../../../../i18n/runtime.js";
import type { ConversationInputCommand, ConversationInputReply, ConversationInputState } from "../../../../shared/conversation-input-command.js";
import { TurnControlButton } from "../../components/InputActionBar.js";
import { captureComposerKeyboardIntent, Composer, type ComposerHandle } from "../../components/Composer.js";
import { MessageQueuePanel } from "../../components/MessageQueuePanel.js";
import type { Attachment } from "../../types/attachments.js";
import { __resetShortcutsForTest, rendererShortcutPlatform, setShortcutSettings } from "../use-shortcuts.js";
import { useConversationInput } from "../use-conversation-input.js";
import { useComposerDraft } from "../use-composer-draft.js";
import { discardDeletedSessionDrafts } from "../../state/refused-conversation-drafts.js";

const NO_ATTACHMENTS: Attachment[] = [];
const DRAFT = { text: "typed" };
type QueueCommand = (command: ConversationInputCommand) => Promise<ConversationInputReply>;

function BusyComposer({ command, subscribe, sessionId = "session", initialAppSource, interceptSubmit, intercepts, guide }: {
  command: QueueCommand;
  subscribe?: (listener: (state: ConversationInputState) => void) => () => void;
  sessionId?: string;
  initialAppSource?: string;
  interceptSubmit?: (text: string) => boolean;
  intercepts?: (text: string) => boolean;
  guide?: Parameters<typeof useConversationInput>[0]["guide"];
}) {
  const composerRef = useRef<ComposerHandle>(null);
  const { draft, setDraft, setQuestion } = useComposerDraft();
  const question = draft.text;
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const restoreAppDraft = (text: string, appSource: string) => setDraft({ text, appSource });
  const input = useConversationInput({
    command, subscribe, composerRef, currentSessionId: sessionId, question, attachments,
    appSource: draft.appSource, draftIdentity: draft, restoreAppDraft,
    setQuestion, setAttachments, onAsk: vi.fn(), onAbort: vi.fn(), guide,
    ...(interceptSubmit ? { interceptSubmit, draftInterceptedOnSubmit: intercepts?.(question) === true } : {}),
  });
  return (
    <>
      <MessageQueuePanel
        store={input.store} onSendNow={input.sendNow} onQueueShortcut={input.handleQueueShortcut}
        heldByApproval={input.held} notice={input.notice} paused={input.paused} onResume={input.resume}
        {...(input.queueDraftOverLimit === undefined ? {} : { draftCount: input.queueDraftOverLimit.count })}
        refusedDrafts={input.refusedDrafts} canRestoreDraft={input.canRestoreDraft} onRestoreDraft={input.restoreRefusedDraft}
      />
      {initialAppSource && <button type="button" onClick={() => restoreAppDraft("app draft", initialAppSource)}>Stage app draft</button>}
      <TurnControlButton
        isBusy hasDraft={question.trim().length > 0} isSendDisabled={!question.trim()} busyEnterMode="steer"
        onSend={() => input.handleComposerSend(captureComposerKeyboardIntent())} onCancel={vi.fn()}
        {...(input.queueDraftOverLimit === undefined ? {} : { sendDisabledReason: input.queueDraftOverLimit.reason })}
      />
      <Composer
        ref={composerRef}
        text={question}
        attachments={attachments}
        onTextChange={setQuestion}
        onAttachmentsChange={setAttachments}
        allocateN={() => 1}
        saveClipboardImage={async () => ({ ok: false })}
        onSend={input.handleComposerSend}
        onSendOtherMode={input.sendOtherMode}
      />
    </>
  );
}

async function renderBusyComposer(beforeAdd: (input: Extract<ConversationInputCommand, { kind: "add" }>) => Promise<ConversationInputReply | undefined>,
  { queue = new ConversationInputQueue(), initialAppSource, interceptSubmit, intercepts }: {
    queue?: ConversationInputQueue; initialAppSource?: string;
    interceptSubmit?: (text: string) => boolean; intercepts?: (text: string) => boolean;
  } = {}) {
  let revision = 0;
  const command = vi.fn<QueueCommand>(async input => {
    if (input.kind === "add") {
      const refusal = await beforeAdd(input);
      if (refusal) return refusal;
      queue.add(input.text, input.mode);
      revision++;
    }
    return { ok: true, sessionId: "session", snapshot: queue.snapshot(), held: false, running: true, revision };
  });
  const view = (sessionId: string) => (
    <BusyComposer
      key={sessionId} sessionId={sessionId} command={command} initialAppSource={initialAppSource}
      interceptSubmit={interceptSubmit} intercepts={intercepts}
    />
  );
  const mounted = render(view("session"));
  await act(async () => {});
  const field = () => screen.getByRole<HTMLTextAreaElement>("textbox");
  const type = (text: string) => fireEvent.input(field(), { target: { value: field().value + text } });
  const sendAfter = () => fireEvent.keyDown(field(), { key: "Enter", altKey: true });
  const rows = () => screen.queryAllByTestId("message-queue-row-text").map(row => row.textContent);
  const switchSession = (sessionId: string) => act(async () => { mounted.rerender(view(sessionId)); });
  return { textarea: field(), field, type, sendAfter, rows, command, switchSession };
}

it("distinguishes the pending keyboard draft from a new one with identical text", async () => {
  const pending = deferred<void>();
  const onAsk = vi.fn<Parameters<typeof useConversationInput>[0]["onAsk"]>(() => pending.promise);
  const { result, rerender } = renderHook((draftIdentity: object) => useConversationInput({
    composerRef: useRef<ComposerHandle>(null), currentSessionId: "session", question: DRAFT.text, attachments: NO_ATTACHMENTS,
    draftIdentity, setQuestion: vi.fn(), setAttachments: vi.fn(), onAsk, onAbort: vi.fn(),
  }), { initialProps: DRAFT });
  act(() => {
    result.current.handleComposerSend(captureComposerKeyboardIntent());
    result.current.handleComposerSend(captureComposerKeyboardIntent());
  });
  expect(onAsk).toHaveBeenCalledOnce();
  const current = onAsk.mock.calls[0][2]?.canReplaceDraft;
  expect(current?.()).toBe(true);
  rerender({ ...DRAFT });
  expect(current?.()).toBe(false);
  await act(async () => { pending.resolve(); });
});

it("shows the single post-stop reservation separately until a second Stop returns it to the paused queue", async () => {
  const queue = new ConversationInputQueue();
  const afterStopId = requiredFixture(queue.add("fresh", "queue"));
  queue.pause();
  const state = { sessionId: "session", snapshot: queue.snapshot(), held: false, running: true, stopping: true } as const;
  const command = vi.fn<QueueCommand>(async () => ({ ok: true, ...state, afterStopId, revision: 1 }));
  let publish!: (next: ConversationInputState) => void;
  const subscribe = (listener: typeof publish) => { publish = listener; return () => {}; };
  await act(async () => { render(<BusyComposer command={command} subscribe={subscribe} />); });
  expect(screen.getByTestId("message-queue-row-after-stop")).toHaveTextContent(t("composerBusyEnter.queueAction"));
  expect(screen.queryByTestId("message-queue-row-send-now-button")).toBeNull();
  expect(screen.queryByTestId("message-queue-resume")).toBeNull();
  act(() => publish({ ...state, revision: 2 }));
  expect(screen.queryByTestId("message-queue-row-after-stop")).toBeNull();
  expect(screen.getByTestId("message-queue-row-text")).toHaveTextContent("fresh");
  expect(screen.getByTestId("message-queue-resume")).toBeVisible();
  expect(command.mock.calls).toEqual([[{ kind: "snapshot" }]]);
});

it("reserves typed text after the answer frame ends without clearing a later draft or adopting selected rows", async () => {
  const queue = new ConversationInputQueue();
  const earlier = requiredFixture(queue.add("earlier", "queue"));
  queue.select(earlier, true);
  queue.pause();
  const state = { ok: true, sessionId: "session", snapshot: queue.snapshot(), held: false, running: true, stopping: true, revision: 1 } as const;
  const accepted = deferred<void>();
  const command = vi.fn(async (input: ConversationInputCommand, _intent?: unknown): Promise<ConversationInputReply> => {
    if (input.kind === "interrupt") await accepted.promise;
    return state;
  });
  const setQuestion = vi.fn();
  const onAsk = vi.fn();
  const { result, rerender } = renderHook((draftIdentity: object) => useConversationInput({
    command, composerRef: useRef<ComposerHandle>(null), currentSessionId: "session",
    question: DRAFT.text, draftIdentity, attachments: NO_ATTACHMENTS,
    setQuestion, setAttachments: vi.fn(), onAsk, onAbort: vi.fn(),
  }), { initialProps: DRAFT });
  await act(async () => {});
  expect(result.current.stopping).toBe(true);
  const intent = captureComposerKeyboardIntent();
  act(() => { result.current.handleComposerSend(intent); });
  expect(command.mock.calls.at(-1)).toEqual([{
    kind: "interrupt", generation: queue.generation, afterStop: true, ids: [], draft: DRAFT,
  }, intent]);
  rerender({ ...DRAFT });
  await act(async () => { accepted.resolve(); });
  expect(setQuestion).not.toHaveBeenCalled();
  expect(onAsk).not.toHaveBeenCalled();
  expect(result.current.streaming).toBe(true);
});

it.each([
  { question: "/compact", appSource: undefined },
  { question: "from an app", appSource: "app:example" },
])("preserves $question during stop settlement without lending it a keyboard gesture", async ({ question, appSource }) => {
  const queue = new ConversationInputQueue();
  const command = vi.fn<QueueCommand>(async () => ({
    ok: true, sessionId: "session", snapshot: queue.snapshot(), held: false, running: true, stopping: true, revision: 1,
  }));
  const setQuestion = vi.fn();
  const onAsk = vi.fn();
  const { result } = renderHook(() => useConversationInput({
    command, composerRef: useRef<ComposerHandle>(null), currentSessionId: "session", question, appSource,
    attachments: NO_ATTACHMENTS, setQuestion, setAttachments: vi.fn(), onAsk, onAbort: vi.fn(),
  }));
  await act(async () => {});
  await act(async () => {
    result.current.handleComposerSend(captureComposerKeyboardIntent());
    expect(await result.current.sendSuggestion("suggestion")).toBe(false);
  });
  expect(command.mock.calls).toEqual([[{ kind: "snapshot" }]]);
  expect(setQuestion).not.toHaveBeenCalled();
  expect(onAsk).not.toHaveBeenCalled();
});

it("hands over a typing proof with a composer message and an edit, and none with a suggestion card", async () => {
  const command = vi.fn(async (_input: ConversationInputCommand, _intent?: unknown): Promise<ConversationInputReply> =>
    ({ ok: true, sessionId: "session", snapshot: queue.snapshot(), held: false, running: true, revision: 1 }));
  const queue = new ConversationInputQueue();
  const id = queue.add("waiting", "queue") ?? "";
  const { result } = renderHook(() => useConversationInput({
    command, composerRef: useRef<ComposerHandle>(null), currentSessionId: "session", question: "typed", attachments: NO_ATTACHMENTS, draftIdentity: DRAFT,
    restoreAppDraft: vi.fn(), setQuestion: vi.fn(), setAttachments: vi.fn(), onAsk: vi.fn(), onAbort: vi.fn(),
  }));
  await act(async () => {});
  await act(async () => { await result.current.sendSuggestion("a card"); });
  await act(async () => { await result.current.store.update(id, "changed"); });
  await act(async () => { result.current.handleComposerSend(captureComposerKeyboardIntent()); });
  const proof = (text: string) => command.mock.calls.find(([input]) => "text" in input && input.text === text)?.[1];
  expect(proof("a card")).toBeUndefined();
  expect([proof("changed"), proof("typed")]).toEqual([expect.objectContaining({ inputOrigin: "user-keyboard" }), expect.objectContaining({ inputOrigin: "user-keyboard" })]);
});

it.each([
  ["insertText", { typedAddresses: ["localhost 3000"] }], ["insertFromDrop", {}],
] as const)("hands over the address of this computer that the composer took with %s", async (inputType, reported) => {
  const text = `open http://localhost:3000 ${inputType}`;
  const composer = await renderBusyComposer(async () => undefined);
  const primary = rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true };
  for (const keys of [{ altKey: true }, primary]) {
    fireEvent.input(composer.field(), { target: { value: text }, inputType });
    await act(async () => { fireEvent.keyDown(composer.field(), { key: "Enter", ...keys }); });
  }
  const sent = composer.command.mock.calls.flatMap(([input]) => input.kind === "add" ? [input] : input.kind === "interrupt" && input.draft ? [input.draft] : []);
  expect(sent).toHaveLength(2);
  for (const input of sent) {
    expect(input.text).toBe(text);
    expect("typedAddresses" in input ? { typedAddresses: input.typedAddresses } : {}).toEqual(reported);
  }
});

describe("after-turn composer submissions", () => {
  afterEach(__resetShortcutsForTest);

  it.each(["default", "remapped"])("sends selected rows and the current draft from a focused unselected row with the %s shortcut", async (binding) => {
    if (binding === "remapped") {
      setShortcutSettings({ ...NO_SHORTCUT_OVERRIDES, bindings: { "composer.sendNow": "Ctrl+Shift+F9" } });
    }
    const queue = new ConversationInputQueue();
    const selected = queue.add("selected", "queue");
    if (!selected) throw new Error("Missing selected row");
    queue.select(selected, true);
    queue.add("focused", "queue");
    const composer = await renderBusyComposer(async () => undefined, { queue });
    composer.type("current draft");
    const [, row] = screen.getAllByTestId("message-queue-row");
    row.focus();
    expect(document.activeElement).toBe(row);
    composer.command.mockClear();

    fireEvent.keyDown(row, { key: "Enter", altKey: true });
    expect(composer.command).not.toHaveBeenCalled();

    const primary = rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true };
    const shortcut = binding === "default" ? { key: "Enter", ...primary } : { key: "F9", ctrlKey: true, shiftKey: true };
    await act(async () => { fireEvent.keyDown(row, shortcut); });
    expect(composer.command).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      kind: "interrupt", ids: [selected], draft: { text: "current draft" },
    }), expect.anything());
  });

  it("guides the running turn instead of opening the command menu on the same key, and only while a turn runs", async () => {
    const inject = vi.fn(async () => ({ ok: true }));
    const state = { sessionId: "session", snapshot: new ConversationInputQueue().snapshot(), held: false, revision: 1 };
    const emit = { state: (_state: ConversationInputState) => {} };
    const command: QueueCommand = async () => ({ ok: true, ...state, running: false, revision: 0 });
    const subscribe = (listener: (state: ConversationInputState) => void) => { emit.state = listener; return () => {}; };
    const element = () => <BusyComposer command={command} subscribe={subscribe} guide={{ inject }} />;
    let mounted: ReturnType<typeof render> | undefined;
    // The app's command menu listener: registered first, and it re-renders the composer.
    const openMenu = vi.fn(() => { mounted?.rerender(element()); });
    window.addEventListener("keydown", openMenu);
    try {
      mounted = render(element());
      await act(async () => {});
      const field = screen.getByRole<HTMLTextAreaElement>("textbox");
      fireEvent.input(field, { target: { value: "use the other file" } });
      const primary = rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true };
      // Dispatched outside act, as the browser does, so the re-render commits before the next listener.
      const press = async () => {
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", bubbles: true, cancelable: true, ...primary }));
        await act(async () => {});
      };
      await press();
      expect(inject, "no running turn to guide").not.toHaveBeenCalled();
      expect(openMenu).toHaveBeenCalledTimes(1);
      await act(async () => { emit.state({ ...state, running: true }); });
      await press();
      expect(inject).toHaveBeenCalledExactlyOnceWith("use the other file", expect.anything(), undefined);
      expect(openMenu).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", openMenu);
    }
  });

  it("keeps both Alt+Enter submissions in the composer across the first queue row mount", async () => {
    const composer = await renderBusyComposer(async () => undefined);
    composer.textarea.focus();
    composer.type("first queued draft");
    await act(async () => { composer.sendAfter(); });
    expect(composer.rows()).toEqual(["first queued draft"]);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

    const target = document.activeElement;
    expect(target).toBe(composer.textarea);
    if (!target) throw new Error("No focused composer");
    composer.type("second queued draft");
    await act(async () => {
      fireEvent.keyDown(target, { key: "Enter", altKey: true });
    });
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

    expect(composer.rows()).toEqual(["first queued draft", "second queued draft"]);
    expect(document.activeElement).toBe(composer.textarea);
  });

  it("ignores another chat's selected rows and clears selection when the owning row drains", async () => {
    const queueA = new ConversationInputQueue();
    const queueB = new ConversationInputQueue();
    const idA = queueA.add("row from chat A", "queue");
    if (!idA) throw new Error("Missing row in chat A");
    queueB.add("row from chat B", "queue");
    let sessionId = "chat-a";
    let revision = 0;
    const state = (id: string, queue: ConversationInputQueue) => ({
      sessionId: id, snapshot: queue.snapshot(), held: false, running: true, revision: ++revision,
    });
    const listeners = new Set<(state: ConversationInputState) => void>();
    const subscribe = (listener: (state: ConversationInputState) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    };
    const publish = (id: string, queue: ConversationInputQueue) => {
      const next = state(id, queue);
      for (const listener of listeners) listener(next);
    };
    const command = vi.fn<QueueCommand>(async input => {
      if (input.kind === "select") {
        if (sessionId === "chat-b") return { ok: true, ...state("chat-a", queueA) };
        queueA.select(input.id, input.selected);
      }
      return { ok: true, ...state(sessionId, sessionId === "chat-a" ? queueA : queueB) };
    });
    const view = () => <BusyComposer sessionId={sessionId} command={command} subscribe={subscribe} />;
    const mounted = render(view());
    await act(async () => {});
    const selectedRows = () => screen.queryAllByTestId("message-queue-row").filter(row => row.dataset.selected === "true");
    const panelHeader = () => screen.getByTestId("message-queue-panel").querySelector("button");
    const selectedLabel = t("messageQueuePanel.selectedCount", { count: 1 });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t("messageQueuePanel.selectAriaLabel", { text: "row from chat A" }), pressed: false })); });
    expect(selectedRows()).toHaveLength(1);
    expect(panelHeader()).toHaveTextContent(selectedLabel);

    sessionId = "chat-b";
    await act(async () => { mounted.rerender(view()); });
    await act(async () => { publish("chat-a", queueA); });
    expect(screen.getByTestId("message-queue-row-text")).toHaveTextContent("row from chat B");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t("messageQueuePanel.selectAriaLabel", { text: "row from chat B" }), pressed: false })); });
    expect(screen.getByTestId("message-queue-row-text")).toHaveTextContent("row from chat B");
    expect(selectedRows()).toHaveLength(0);
    expect(panelHeader()).not.toHaveTextContent(selectedLabel);
    const primary = rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true };
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", ...primary });
    expect(command.mock.calls.some(([input]) => input.kind === "interrupt")).toBe(false);

    sessionId = "chat-a";
    await act(async () => { mounted.rerender(view()); });
    expect(selectedRows()).toHaveLength(1);
    await act(async () => {
      expect(queueA.tryClaim(claim => queueA.admit(claim.requestId))).toBe(true);
      queueA.add("next row from chat A", "queue");
      publish("chat-a", queueA);
    });
    expect(screen.getByTestId("message-queue-row-text")).toHaveTextContent("next row from chat A");
    expect(selectedRows()).toHaveLength(0);
    expect(panelHeader()).not.toHaveTextContent(selectedLabel);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", ...primary });
    expect(command.mock.calls.some(([input]) => input.kind === "interrupt")).toBe(false);
  });

  it("clears selection when a row leaves the pending queue and returns after an unconsumed handoff", async () => {
    const queue = new ConversationInputQueue();
    const id = queue.add("selected steer", "steer");
    if (!id) throw new Error("Missing queued steer");
    const release = deferred<void>();
    const listeners = new Set<(state: ConversationInputState) => void>();
    let revision = 0;
    const state = () => ({ sessionId: "session", snapshot: queue.snapshot(), held: false, running: true, revision });
    const publish = () => {
      revision++;
      for (const listener of listeners) listener(state());
    };
    const subscribe = (listener: (state: ConversationInputState) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    };
    const command = vi.fn<QueueCommand>(async input => {
      if (input.kind === "select") {
        queue.select(input.id, input.selected);
        publish();
      }
      if (input.kind === "interrupt") await release.promise;
      return { ok: true, ...state() };
    });

    await act(async () => { render(<BusyComposer command={command} subscribe={subscribe} />); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t("messageQueuePanel.selectAriaLabel", { text: "selected steer" }), pressed: false })); });
    expect(screen.getByRole("button", { name: t("messageQueuePanel.selectAriaLabel", { text: "selected steer" }), pressed: true })).toBeTruthy();
    await act(async () => {
      expect(queue.tryClaim(claim => queue.handOff(claim.requestId, "handoff"), { turnId: "turn" })).toBe(true);
      publish();
      queue.settleHandoff("turn", "handoff", false);
      publish();
    });

    const textarea = screen.getByRole("textbox");
    const primary = rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true };
    fireEvent.keyDown(textarea, { key: "Enter", ...primary });
    expect(command.mock.calls.some(([input]) => input.kind === "interrupt" && input.ids.includes(id))).toBe(false);
    expect(screen.getByRole("button", { name: t("messageQueuePanel.selectAriaLabel", { text: "selected steer" }), pressed: false })).toBeTruthy();
    await act(async () => release.resolve());
  });


  it("queues exact drafts when the next submission uses Alt+Enter before the first reply", async () => {
    const pending = deferred<undefined>();
    const composer = await renderBusyComposer(() => pending.promise);

    composer.type("first queued draft");
    composer.sendAfter();
    composer.type("second queued draft");
    composer.sendAfter();
    await act(async () => { pending.resolve(undefined); });

    expect(composer.rows()).toEqual(["first queued draft", "second queued draft"]);
    expect(composer.textarea.value).toBe("");
  });

  it("queues the next keyboard draft before an intervening render or host reply", async () => {
    const pending = deferred<undefined>();
    const composer = await renderBusyComposer(() => pending.promise);

    composer.type("first queued draft");
    act(() => {
      composer.sendAfter();
      composer.type("second queued draft");
      composer.sendAfter();
    });
    await act(async () => { pending.resolve(undefined); });

    expect(composer.rows()).toEqual(["first queued draft", "second queued draft"]);
    expect(composer.textarea.value).toBe("");
  });

  it("keeps newly typed text and shows the refusal when a queued draft is rejected", async () => {
    const refusal = deferred<ConversationInputReply>();
    const composer = await renderBusyComposer(() => refusal.promise);

    composer.type("refused draft");
    composer.sendAfter();
    composer.type("newer draft");
    await act(async () => { refusal.resolve({ ok: false, error: "invalid-input" }); });

    expect(composer.textarea.value).toBe("newer draft");
    const restore = screen.getByRole<HTMLButtonElement>("button", { name: t("messageQueuePanel.restoreDraft") });
    expect(restore).toBeDisabled();
    expect(screen.getByText(t("messageQueuePanel.draftRefused", { reason: t("formatIpcError.invalidInput") }))).toBeVisible();
    expect(composer.rows()).toEqual([]);
    fireEvent.change(composer.textarea, { target: { value: "" } });
    fireEvent.click(restore);
    expect(composer.textarea.value).toBe("refused draft");
  });

  it("keeps each refusal in its original session after remount and restores its provenance on request", async () => {
    const first = deferred<ConversationInputReply>();
    const second = deferred<ConversationInputReply>();
    const beforeAdd = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const appSource = "app:fixture";
    const composer = await renderBusyComposer(beforeAdd, { initialAppSource: appSource });

    fireEvent.click(screen.getByRole("button", { name: "Stage app draft" }));
    composer.sendAfter();
    composer.type("latest draft");
    composer.sendAfter();
    await composer.switchSession("other-session");
    await act(async () => { second.resolve({ ok: false, error: "invalid-input" }); });
    await act(async () => { first.resolve({ ok: false, error: "invalid-input" }); });
    const restoreButtons = () => screen.queryAllByRole("button", { name: t("messageQueuePanel.restoreDraft") });
    expect(restoreButtons()).toHaveLength(0);
    await composer.switchSession("session");
    expect(composer.field().value).toBe("");
    expect(restoreButtons()).toHaveLength(2);
    fireEvent.click(restoreButtons()[0]);
    expect(composer.field().value).toBe("app draft");
    expect(beforeAdd).toHaveBeenCalledTimes(2);
    await act(async () => { composer.sendAfter(); });
    expect(beforeAdd).toHaveBeenLastCalledWith(expect.objectContaining({ text: "app draft", appSource }));
    fireEvent.click(restoreButtons()[0]);
    expect(composer.field().value).toBe("latest draft");
  });

  it("refuses locally when the latest host snapshot is full", async () => {
    const queue = new ConversationInputQueue();
    for (let index = 0; index < CONVERSATION_INPUT_MAX_ROWS; index++) queue.add(`queued ${index}`, "queue");
    const composer = await renderBusyComposer(async () => undefined, { queue });
    composer.type("keep this draft");
    composer.sendAfter();
    expect(composer.textarea.value).toBe("keep this draft");
    expect(composer.command.mock.calls.some(([input]) => input.kind === "add")).toBe(false);
    const count = screen.getByTestId("message-queue-count");
    expect(count).toHaveTextContent("50/50");
    expect(count).toHaveClass("border-warning-fill");
    expect(screen.getByTestId("message-queue-notice")).toHaveTextContent(t("messageQueuePanel.fullNotice"));
  });

  it("drops the full notice once the queue has room again, without another queue action", async () => {
    const queue = new ConversationInputQueue();
    for (let index = 0; index < CONVERSATION_INPUT_MAX_ROWS; index++) queue.add(`queued ${index}`, "queue");
    let push: (state: ConversationInputState) => void = () => undefined;
    const reply = (revision: number) => ({ ok: true as const, sessionId: "session", snapshot: queue.snapshot(), held: false, running: true, revision });
    render(<BusyComposer command={async () => reply(1)} subscribe={(listener) => { push = listener; return () => undefined; }} />);
    await act(async () => undefined);
    const field = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(field, { target: { value: "keep this draft" } });
    fireEvent.keyDown(field, { key: "Enter", altKey: true });
    expect(screen.getByTestId("message-queue-notice")).toHaveTextContent(t("messageQueuePanel.fullNotice"));
    queue.remove(requiredFixture(queue.snapshot().rows[0]).id);
    await act(async () => push(reply(2)));
    expect(screen.queryByText(t("messageQueuePanel.fullNotice"))).toBeNull();
  });

  it("keeps an oversized draft and its refusal beside the existing Restore action", async () => {
    const composer = await renderBusyComposer(async () => ({ ok: false, error: "invalid-input" }));
    composer.type("First draft");
    await act(async () => { composer.sendAfter(); });
    const longDraft = "x".repeat(CONVERSATION_INPUT_MAX_CHARS + 1);
    composer.type(longDraft);
    composer.sendAfter();

    expect(composer.textarea.value).toBe(longDraft);
    expect(composer.command.mock.calls.filter(([command]) => command.kind === "add")).toHaveLength(1);
    const notice = screen.getByTestId("message-queue-notice");
    expect(notice).toHaveTextContent(t("messageQueuePanel.tooLong"));
    expect(screen.getByTestId("message-queue-notice-count")).toHaveTextContent(t("messageQueuePanel.draftCount", { count: (CONVERSATION_INPUT_MAX_CHARS + 1).toLocaleString("en-US"), max: CONVERSATION_INPUT_MAX_CHARS.toLocaleString("en-US") }));
    expect(screen.queryByTestId("status-toast")).toBeNull();
    const restore = within(notice).getByRole("button", { name: t("messageQueuePanel.restoreDraft") });
    expect(restore).toBeDisabled();

    fireEvent.input(composer.field(), { target: { value: "" } });
    expect(restore).toBeEnabled();
    fireEvent.click(restore);
    expect(composer.textarea.value).toBe("First draft");
  });

  it("shows the live count and disables Send as soon as a mid-turn draft crosses the limit", async () => {
    const composer = await renderBusyComposer(async () => undefined);
    composer.type("x".repeat(CONVERSATION_INPUT_MAX_CHARS));
    expect(screen.queryByTestId("message-queue-notice")).toBeNull();
    const send = screen.getByTestId("composer-send-button");
    expect(send).toBeEnabled();
    expect(send).not.toHaveAttribute("aria-description");
    expect(send.parentElement).not.toHaveAttribute("title");

    composer.type("x");
    // Before any send is refused: the count, with locale digit grouping, and the action that would be refused is off.
    const reason = t("messageQueuePanel.tooLongCount", { count: (CONVERSATION_INPUT_MAX_CHARS + 1).toLocaleString("en-US"), max: CONVERSATION_INPUT_MAX_CHARS.toLocaleString("en-US") });
    expect(screen.getByTestId("message-queue-notice")).toHaveTextContent(t("messageQueuePanel.tooLong"));
    expect(screen.getByTestId("message-queue-notice-count")).toHaveTextContent(t("messageQueuePanel.draftCount", { count: (CONVERSATION_INPUT_MAX_CHARS + 1).toLocaleString("en-US"), max: CONVERSATION_INPUT_MAX_CHARS.toLocaleString("en-US") }));
    // The one send control carries the reason as its tooltip and accessible description; the notice above announces it.
    expect(send).toBeDisabled();
    expect(send.parentElement).toHaveAttribute("title", reason);
    expect(send).toHaveAttribute("aria-description", reason);
    composer.sendAfter();
    expect(composer.command.mock.calls.some(([input]) => input.kind === "add")).toBe(false);

    fireEvent.input(composer.field(), { target: { value: "short" } });
    expect(screen.queryByTestId("message-queue-notice")).toBeNull();
    expect(send).toBeEnabled();
  });

  it("announces crossing the limit once, and keeps the changing count out of the live region", async () => {
    const composer = await renderBusyComposer(async () => undefined);
    composer.type("x".repeat(CONVERSATION_INPUT_MAX_CHARS + 1));
    const status = within(screen.getByTestId("message-queue-notice")).getByRole("status");
    const announced = [...status.children];
    expect(status).toHaveTextContent(t("messageQueuePanel.tooLong"));
    expect(status).not.toContainElement(screen.getByTestId("message-queue-notice-count"));

    composer.type("xx");
    // Same nodes, same text: a polite region does not speak again while the user keeps typing.
    const after = within(screen.getByTestId("message-queue-notice")).getByRole("status");
    expect(after).toBe(status);
    expect([...after.children]).toEqual(announced);
    expect(after.textContent).toBe(t("messageQueuePanel.tooLong"));
    expect(screen.getByTestId("message-queue-notice-count")).toHaveTextContent(t("messageQueuePanel.draftCount", { count: (CONVERSATION_INPUT_MAX_CHARS + 3).toLocaleString("en-US"), max: CONVERSATION_INPUT_MAX_CHARS.toLocaleString("en-US") }));
  });

  it("applies no queue limit to a draft that the submit interceptor takes before enqueue", async () => {
    const taken: string[] = [];
    const intercepts = (text: string) => text.startsWith("/allow ");
    const interceptSubmit = (text: string) => { if (!intercepts(text)) return false; taken.push(text); return true; };
    const composer = await renderBusyComposer(async () => undefined, { interceptSubmit, intercepts });
    const sentence = `/allow ${"x".repeat(CONVERSATION_INPUT_MAX_CHARS)}`;
    composer.type(sentence);
    expect(screen.queryByTestId("message-queue-notice")).toBeNull();
    expect(screen.getByTestId("composer-send-button")).toBeEnabled();
    composer.sendAfter();
    expect(taken).toEqual([sentence]);
    expect(composer.command.mock.calls.some(([input]) => input.kind === "add")).toBe(false);

    // The same length that the interceptor does not take is queue-bound, so the limit applies.
    composer.type("x".repeat(CONVERSATION_INPUT_MAX_CHARS + 1));
    expect(screen.getByTestId("message-queue-notice")).toHaveTextContent(t("messageQueuePanel.tooLong"));
    expect(screen.getByTestId("composer-send-button")).toBeDisabled();
  });

  it("keeps a command that an opened computer refuses in the draft while an answer runs", async () => {
    window.history.replaceState(null, "", `?${MAIN_WINDOW_ROLE_QUERY_KEY}=${REMOTE_MAIN_WINDOW_ROLE}`);
    const refused = vi.fn();
    window.addEventListener(REMOTE_REFUSAL_EVENT, refused);
    try {
      const composer = await renderBusyComposer(async () => undefined);
      const enter = (text: string) => act(async () => {
        fireEvent.input(composer.field(), { target: { value: text } });
        fireEvent.keyDown(composer.field(), { key: "Enter" });
      });
      const added = () => composer.command.mock.calls.flatMap(([input]) => input.kind === "add" ? [input.text] : []);
      await enter("/memory");
      expect(refused).toHaveBeenCalledOnce();
      expect(added()).toEqual([]);
      expect(composer.field()).toHaveValue("/memory");
      await enter("/load 1234");
      await enter("/etc/hosts");
      expect(added()).toEqual(["/load 1234", "/etc/hosts"]);
      expect(refused).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener(REMOTE_REFUSAL_EVENT, refused);
      window.history.replaceState(null, "", "/");
    }
  });

  it("does not keep pending or refused drafts after the owning session is deleted", async () => {
    const pending = deferred<ConversationInputReply>();
    const beforeAdd = vi.fn().mockResolvedValueOnce({ ok: false, error: "invalid-input" }).mockReturnValueOnce(pending.promise);
    const composer = await renderBusyComposer(beforeAdd);
    composer.type("refused before deletion");
    await act(async () => { composer.sendAfter(); });
    expect(screen.getByRole("button", { name: t("messageQueuePanel.restoreDraft") })).toBeVisible();

    composer.type("pending at deletion");
    composer.sendAfter();
    act(() => discardDeletedSessionDrafts("session"));
    await act(async () => { pending.resolve({ ok: false, error: "session-changed" }); });
    expect(screen.queryByRole("button", { name: t("messageQueuePanel.restoreDraft") })).toBeNull();
  });
});
