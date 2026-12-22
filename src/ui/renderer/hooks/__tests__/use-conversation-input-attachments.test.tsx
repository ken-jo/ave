import "../../../../../test/renderer/setup.js";
import { act, fireEvent, renderHook, waitFor } from "@testing-library/react";
import { t } from "../../../../i18n/runtime.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../../__tests__/support/deferred.js";
import { ConversationInputQueue } from "../../../../engine/conversation-input-queue.js";
import type { ConversationInputCommand } from "../../../../shared/conversation-input-command.js";
import type { ComposerHandle } from "../../components/Composer.js";
import type { Attachment } from "../../types/attachments.js";
import { composeOutgoing } from "../../utils/compose.js";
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
      const command = vi.fn(async (_input: ConversationInputCommand) => ({
        ok: true as const, sessionId: "session", snapshot: queue.snapshot(), held: false, running: true, revision: 1,
      }));
      const onAsk = vi.fn();
      const setQuestion = vi.fn();
      const setAttachments = vi.fn();
      const question = `Ask about ${marker}`;
      const { result } = renderHook(() => useConversationInput({
        command, composerRef: { current: { textarea: () => textarea } as ComposerHandle }, currentSessionId: "session",
        question, attachments: [attachment], setQuestion, setAttachments, onAsk, onAbort: vi.fn(),
      }));
      await waitFor(() => expect(result.current.store.getItems()).toMatchObject([{ id, selected: true }]));
      const primary = rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true };
      await act(async () => { fireEvent.keyDown(textarea, { key: "Enter", code: "Enter", ...primary }); });
      expect(command.mock.calls.map(([input]) => input.kind)).toEqual(["snapshot"]);
      expect(onAsk).not.toHaveBeenCalled();
      expect(setQuestion).not.toHaveBeenCalled();
      expect(setAttachments).not.toHaveBeenCalled();
      expect(result.current.notice).toBe(t("messageQueuePanel.sendAttachmentSeparately"));
    } finally {
      textarea.remove();
    }
  });
});

describe("busy drafts with attachments", () => {
  const release = vi.fn();
  beforeEach(() => { vi.stubGlobal("ave", { attach: { release } }); });
  afterEach(() => { vi.unstubAllGlobals(); release.mockClear(); });

  it.each(["queue", "steer", "guide"] as const)("%s hands over the same text as a normal send, however long", async action => {
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    try {
      const pasted = "  if x:\n\treturn $1\n".repeat(1000);
      const attachments: Attachment[] = [
        { kind: "paste", id: "paste", n: 1, text: pasted, lines: pasted.split("\n").length, chars: pasted.length },
        { kind: "file", id: "file", n: 2, path: "/work/example.ts", name: "example.ts", ext: "ts", bytes: 0 },
      ];
      const question = "Why? [Pasted text #1 +2001 lines] See [File #2]";
      const queue = new ConversationInputQueue();
      const command = vi.fn(async (input: ConversationInputCommand) => {
        if (input.kind === "add") queue.add(input.text, input.mode);
        return { ok: true as const, sessionId: "session", snapshot: queue.snapshot(), held: false, running: true, revision: command.mock.calls.length };
      });
      const guide = { inject: vi.fn(async (_text: string) => ({ ok: true })) };
      const { result } = renderHook(() => useConversationInput({
        command, composerRef: { current: { textarea: () => textarea } as ComposerHandle }, currentSessionId: "session",
        question, attachments, busyEnterMode: action === "queue" ? "queue" : "steer", setQuestion: vi.fn(), setAttachments: vi.fn(),
        onAsk: vi.fn(), onAbort: vi.fn(), guide,
      }));
      await act(async () => {});
      await act(async () => {
        if (action === "guide") {
          fireEvent.keyDown(textarea, { key: "k", code: "KeyK", ...(rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true }) });
        } else result.current.handleComposerSend({} as Parameters<typeof result.current.handleComposerSend>[0]);
      });
      const delivered = action === "guide" ? guide.inject.mock.calls[0]?.[0] : queue.snapshot().rows[0]?.text;
      expect(delivered).toBe(composeOutgoing({ raw: question, activePreset: null, attachments }).text);
    } finally {
      textarea.remove();
    }
  });

  it.each(["queue", "steer", "guide"] as const)("keeps a %s draft with an image or a resource and says so", async action => {
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    try {
      const resource: Attachment = { kind: "resource", id: "resource", n: 1, uri: "note://1", serverId: "notes", label: "Note", text: "body", truncated: false };
      for (const attachment of [cases[0].attachment, resource]) {
        const snapshot = { ok: true as const, sessionId: "session", snapshot: new ConversationInputQueue().snapshot(), held: false, running: true, revision: 1 };
        const command = vi.fn(async (_input: ConversationInputCommand) => snapshot);
        const guide = { inject: vi.fn(async () => ({ ok: true })) };
        const setQuestion = vi.fn();
        const setAttachments = vi.fn();
        const attachments = [attachment];
        const { result, unmount } = renderHook(() => useConversationInput({
          command, composerRef: { current: { textarea: () => textarea } as ComposerHandle }, currentSessionId: "session",
          question: "What is this?", attachments, busyEnterMode: action === "queue" ? "queue" : "steer", setQuestion, setAttachments,
          onAsk: vi.fn(), onAbort: vi.fn(), guide,
        }));
        await act(async () => {});
        await act(async () => {
          if (action === "guide") {
            fireEvent.keyDown(textarea, { key: "k", code: "KeyK", ...(rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true }) });
          } else result.current.handleComposerSend({} as Parameters<typeof result.current.handleComposerSend>[0]);
        });
        expect(command.mock.calls.map(([input]) => input.kind)).toEqual(["snapshot"]);
        expect(guide.inject).not.toHaveBeenCalled();
        expect(setQuestion).not.toHaveBeenCalled();
        expect(setAttachments).not.toHaveBeenCalled();
        expect(result.current.notice).toBe(t("messageQueuePanel.attachmentAfterResponse"));
        unmount();
      }
    } finally {
      textarea.remove();
    }
  });

  it("holds the file of a queued draft until the host refuses it, for a restore", async () => {
    const queue = new ConversationInputQueue();
    const attachments: Attachment[] = [{ kind: "file", id: "file", n: 1, path: "/work/example.ts", name: "example.ts", ext: "ts", bytes: 0 }];
    const refusal = deferred<{ ok: false; error: string }>();
    const command = vi.fn(async (input: ConversationInputCommand) => input.kind === "add" ? refusal.promise
      : { ok: true as const, sessionId: "refused", snapshot: queue.snapshot(), held: false, running: true, revision: 1 });
    const { result } = renderHook(() => useConversationInput({
      command, composerRef: { current: null }, currentSessionId: "refused", question: "See [File #1]", attachments,
      busyEnterMode: "queue", setQuestion: vi.fn(), setAttachments: vi.fn(), onAsk: vi.fn(), onAbort: vi.fn(),
    }));
    await act(async () => {});
    await act(async () => { result.current.handleComposerSend({} as Parameters<typeof result.current.handleComposerSend>[0]); });
    await act(async () => { refusal.resolve({ ok: false, error: "invalid-input" }); });
    expect(result.current.refusedDrafts).toMatchObject([{ question: "See [File #1]", attachments }]);
    expect(release).not.toHaveBeenCalled();
  });
});

describe("conversation input draft claims", () => {
  it.each(["Send Now", "Guide"] as const)("delivers a busy draft once when followed by %s", async action => {
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    try {
      const queue = new ConversationInputQueue();
      const snapshot = { ok: true as const, sessionId: "session", snapshot: queue.snapshot(), held: false, running: true, revision: 1 };
      const delayed = deferred<typeof snapshot>();
      const command = vi.fn(async (input: ConversationInputCommand) => input.kind === "add" ? delayed.promise : snapshot);
      const guide = action === "Guide" ? { inject: vi.fn(async () => ({ ok: true })) } : undefined;
      const attachments: Attachment[] = [];
      const { result, rerender } = renderHook(({ question }) => useConversationInput({
        command, composerRef: { current: { textarea: () => textarea } as ComposerHandle }, currentSessionId: "session",
        question, attachments, busyEnterMode: "queue", setQuestion: vi.fn(), setAttachments: vi.fn(),
        onAsk: vi.fn(), onAbort: vi.fn(), guide,
      }), { initialProps: { question: "Original draft" } });
      await act(async () => {});
      const primary = rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true };
      const shortcut = action === "Guide" ? { key: "k", code: "KeyK" } : { key: "Enter", code: "Enter" };
      await act(async () => {
        result.current.handleComposerSend({} as Parameters<typeof result.current.handleComposerSend>[0]);
        fireEvent.keyDown(textarea, { ...shortcut, ...primary });
      });
      expect(command.mock.calls.map(([input]) => input.kind)).toEqual(["snapshot", "add"]);
      expect(guide?.inject.mock.calls ?? []).toHaveLength(0);
      rerender({ question: "Edited draft" });
      await act(async () => { fireEvent.keyDown(textarea, { ...shortcut, ...primary }); });
      if (guide) expect(guide.inject).toHaveBeenCalledWith("Edited draft", expect.anything(), undefined);
      else expect(command).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "interrupt", draft: { text: "Edited draft" } }), expect.anything());
      await act(async () => { delayed.resolve(snapshot); });
    } finally {
      textarea.remove();
    }
  });
});
