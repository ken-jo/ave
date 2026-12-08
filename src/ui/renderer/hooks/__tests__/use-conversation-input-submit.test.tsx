import "../../../../../test/renderer/setup.js";
import { useRef, useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../../../__tests__/support/deferred.js";
import { ConversationInputQueue } from "../../../../engine/conversation-input-queue.js";
import { t } from "../../../../i18n/runtime.js";
import type { ConversationInputCommand, ConversationInputReply, ConversationInputState } from "../../../../shared/conversation-input-command.js";
import { BusyEnterModeRow } from "../../components/BusyEnterModeRow.js";
import { Composer, type ComposerHandle } from "../../components/Composer.js";
import { MessageQueuePanel } from "../../components/MessageQueuePanel.js";
import type { Attachment } from "../../types/attachments.js";
import { rendererShortcutPlatform } from "../use-shortcuts.js";
import { useConversationInput } from "../use-conversation-input.js";

type QueueCommand = (command: ConversationInputCommand) => Promise<ConversationInputReply>;

function BusyComposer({ command, onWarning, subscribe }: {
  command: QueueCommand;
  onWarning: (message: string) => void;
  subscribe?: (listener: (state: ConversationInputState) => void) => () => void;
}) {
  const composerRef = useRef<ComposerHandle>(null);
  const [question, setQuestion] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const input = useConversationInput({
    command, subscribe, composerRef, currentSessionId: "session", question, attachments,
    setQuestion, setAttachments, onAsk: vi.fn(), onAbort: vi.fn(), onComposerWarning: onWarning,
  });
  return (
    <>
      <MessageQueuePanel store={input.store} onSendNow={input.sendNow} heldByApproval={input.held} />
      <BusyEnterModeRow mode="steer" onSendOtherMode={input.sendOtherMode} disabled={!question.trim()} />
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

async function renderBusyComposer(beforeAdd: () => Promise<ConversationInputReply | undefined>) {
  const queue = new ConversationInputQueue();
  let revision = 0;
  const command: QueueCommand = async input => {
    if (input.kind === "add") {
      const refusal = await beforeAdd();
      if (refusal) return refusal;
      queue.add(input.text, input.mode);
      revision++;
    }
    return { ok: true, snapshot: queue.snapshot(), held: false, running: true, revision };
  };
  const warning = vi.fn();
  await act(async () => { render(<BusyComposer command={command} onWarning={warning} />); });
  const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
  const type = (text: string) => fireEvent.change(textarea, { target: { value: textarea.value + text } });
  const sendAfter = () => fireEvent.keyDown(textarea, { key: "Enter", altKey: true });
  const rows = () => screen.queryAllByTestId("message-queue-row-text").map(row => row.textContent);
  return { textarea, type, sendAfter, rows, warning };
}

describe("after-turn composer submissions", () => {
  it("clears selection when a row leaves the pending queue and returns after an unconsumed handoff", async () => {
    const queue = new ConversationInputQueue();
    const id = queue.add("selected steer", "steer");
    if (!id) throw new Error("Missing queued steer");
    const release = deferred<void>();
    const listeners = new Set<(state: ConversationInputState) => void>();
    let revision = 0;
    const state = () => ({ snapshot: queue.snapshot(), held: false, running: true, revision });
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

    await act(async () => { render(<BusyComposer command={command} subscribe={subscribe} onWarning={vi.fn()} />); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t("messageQueuePanel.selectAriaLabel") })); });
    expect(screen.getByRole("button", { name: t("messageQueuePanel.deselectAriaLabel") })).toBeTruthy();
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
    expect(screen.getByRole("button", { name: t("messageQueuePanel.selectAriaLabel") })).toBeTruthy();
    await act(async () => release.resolve());
  });


  it.each(["Alt+Enter", "Send after"] as const)("queues exact drafts when the next submission uses %s before the first reply", async action => {
    const pending = deferred<undefined>();
    const composer = await renderBusyComposer(() => pending.promise);

    composer.type("first queued draft");
    composer.sendAfter();
    composer.type("second queued draft");
    if (action === "Alt+Enter") composer.sendAfter();
    else fireEvent.click(screen.getByTestId("composer-busy-enter-other"));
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
    expect(composer.warning).toHaveBeenCalledWith(t("formatIpcError.invalidInput"));
    expect(composer.rows()).toEqual([]);
  });

  it("restores the latest refused submission into an empty composer", async () => {
    const first = deferred<ConversationInputReply>();
    const second = deferred<ConversationInputReply>();
    const beforeAdd = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const composer = await renderBusyComposer(beforeAdd);

    composer.type("older draft");
    composer.sendAfter();
    composer.type("latest draft");
    composer.sendAfter();
    await act(async () => { first.resolve({ ok: false, error: "invalid-input" }); });
    expect(composer.textarea.value).toBe("");
    await act(async () => { second.resolve({ ok: false, error: "invalid-input" }); });
    expect(composer.textarea.value).toBe("latest draft");
  });
});
