import "../../../../../test/renderer/setup.js";
import { useRef, useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../../../__tests__/support/deferred.js";
import { ConversationInputQueue } from "../../../../engine/conversation-input-queue.js";
import { t } from "../../../../i18n/runtime.js";
import type { ConversationInputCommand, ConversationInputReply } from "../../../../shared/conversation-input-command.js";
import { BusyEnterModeRow } from "../../components/BusyEnterModeRow.js";
import { Composer, type ComposerHandle } from "../../components/Composer.js";
import { MessageQueuePanel } from "../../components/MessageQueuePanel.js";
import type { Attachment } from "../../types/attachments.js";
import { useConversationInput } from "../use-conversation-input.js";

type QueueCommand = (command: ConversationInputCommand) => Promise<ConversationInputReply>;

function BusyComposer({ command, onWarning }: { command: QueueCommand; onWarning: (message: string) => void }) {
  const composerRef = useRef<ComposerHandle>(null);
  const [question, setQuestion] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const input = useConversationInput({
    command, composerRef, currentSessionId: "session", question, attachments, streaming: true,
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
    return { ok: true, snapshot: queue.snapshot(), held: false, revision };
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
