import "../../../../../test/renderer/setup.js";
import { act, fireEvent, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConversationInputQueue } from "../../../../engine/conversation-input-queue.js";
import type { ConversationInputCommand } from "../../../../shared/conversation-input-command.js";
import type { ComposerHandle } from "../../components/Composer.js";
import type { Attachment } from "../../types/attachments.js";
import { rendererShortcutPlatform } from "../use-shortcuts.js";
import { useConversationInput } from "../use-conversation-input.js";

const cases: { attachment: Attachment; marker: string }[] = [
  { attachment: { kind: "image", id: "image", n: 1, path: "/tmp/shot.png", mimeType: "image/png", width: 1, height: 1,
    bytes: 8, dataUrl: "data:image/png;base64,YQ==" }, marker: "[Image #1]" },
  { attachment: { kind: "file", id: "file", n: 1, path: "/work/example.ts", name: "example.ts", ext: "ts", bytes: 0,
    reference: true, location: { startLine: 3, endLine: 4, turnId: "prior-turn" } }, marker: "@example.ts" },
];

describe("queue Send Now with composer attachments", () => {
  it.each(cases)("retains the complete $attachment.kind draft when a row is selected", async ({ attachment, marker }) => {
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    try {
      const queue = new ConversationInputQueue();
      const id = queue.add("selected row", "queue");
      if (!id) throw new Error("Missing selected row");
      queue.select(id, true);
      const command = vi.fn(async (_input: ConversationInputCommand) => ({ ok: true as const, snapshot: queue.snapshot(), held: false, revision: 1 }));
      const onComposerWarning = vi.fn();
      const onAsk = vi.fn();
      const setQuestion = vi.fn();
      const setAttachments = vi.fn();
      const question = `Ask about ${marker}`;
      const { result } = renderHook(() => useConversationInput({
        command, composerRef: { current: { textarea: () => textarea } as ComposerHandle }, currentSessionId: "session",
        question, attachments: [attachment], streaming: true, setQuestion, setAttachments, onAsk, onAbort: vi.fn(),
        onComposerWarning,
      }));
      await waitFor(() => expect(result.current.store.getItems()).toMatchObject([{ id, selected: true }]));
      const primary = rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true };
      await act(async () => { fireEvent.keyDown(textarea, { key: "Enter", code: "Enter", ...primary }); });
      expect(command.mock.calls.map(([input]) => input.kind)).toEqual(["snapshot"]);
      expect(onAsk).not.toHaveBeenCalled();
      expect(setQuestion).not.toHaveBeenCalled();
      expect(setAttachments).not.toHaveBeenCalled();
      expect(onComposerWarning).toHaveBeenCalledOnce();
    } finally {
      textarea.remove();
    }
  });
});
