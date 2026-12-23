// Cover editor resend and rewind-without-resend separately, including rollback and restored composer text.
import "./setup.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, waitFor, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderApp } from "./render-app.js";
import { deferred, submitChatMessage } from "./helpers.js";
import { MOCK_DEFAULT_SESSION_ID } from "./mock-ave-api.js";
import { TEST_IDS, testIdSelector } from "../../src/shared/test-ids.js";

describe("Chat edit & resend (Phase 3.2 regression net)", () => {
  it("submitting a user message appends a user entry", async () => {
    const { container, api } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await submitChatMessage(container, "Hello Ave");
    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());
    await waitFor(() => {
      expect(container.textContent).toContain("Hello Ave");
    });
  });

  it("clicking pencil opens UserMessageEditor with the message text", async () => {
    const { container, api } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "first draft" } });
      fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());

    // Hover-only controls remain addressable by title.
    const editBtn = await waitFor(() => {
      const btn = container.querySelector('button[title="편집"]');
      if (!btn) throw new Error("edit button not yet rendered");
      return btn as HTMLButtonElement;
    });
    await act(async () => {
      fireEvent.click(editBtn);
    });
    await waitFor(() => {
      const textareas = container.querySelectorAll("textarea");
      expect(textareas.length).toBeGreaterThanOrEqual(2);
      const editorTa = Array.from(textareas).find(
        (t) => (t as HTMLTextAreaElement).value === "first draft",
      );
      expect(editorTa).toBeTruthy();
    });
  });

  it("cancel closes the editor without firing chatEditResend", async () => {
    const { container, api } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "will cancel" } });
      fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());

    const editBtn = await waitFor(() => {
      const btn = container.querySelector('button[title="편집"]');
      if (!btn) throw new Error("edit button not yet rendered");
      return btn as HTMLButtonElement;
    });
    await act(async () => {
      fireEvent.click(editBtn);
    });
    const cancelBtn = await waitFor(() => {
      const btns = Array.from(container.querySelectorAll("button"));
      const btn = btns.find((b) => b.textContent?.trim() === "취소");
      if (!btn) throw new Error("cancel not found");
      return btn;
    });
    await act(async () => {
      fireEvent.click(cancelBtn);
    });
    expect(api.chatEditResend).not.toHaveBeenCalled();
  });

  it("save fires chatEditResend with the new text", async () => {
    const user = userEvent.setup();
    const { container, api } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "original" } });
      fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());

    const editBtn = await waitFor(() => {
      const btn = container.querySelector('button[title="편집"]');
      if (!btn) throw new Error("edit button not yet rendered");
      return btn as HTMLButtonElement;
    });
    await act(async () => {
      fireEvent.click(editBtn);
    });

    const editorTa = await waitFor(() => {
      const tas = Array.from(container.querySelectorAll("textarea")) as HTMLTextAreaElement[];
      const ta = tas.find((t) => t.value === "original");
      if (!ta) throw new Error("editor not ready");
      return ta;
    });
    await act(async () => {
      fireEvent.change(editorTa, { target: { value: "edited text" } });
    });
    const saveBtn = await waitFor(() => {
      const btns = Array.from(container.querySelectorAll("button"));
      const btn = btns.find((b) => b.textContent?.includes("저장 후 재전송"));
      if (!btn) throw new Error("save not found");
      return btn;
    });
    await act(async () => {
      fireEvent.click(saveBtn);
    });
    await waitFor(() => {
      expect(api.chatEditResend).toHaveBeenCalled();
    });
    const [messageId, text] = (api.chatEditResend.mock.calls[0] ?? []) as unknown[];
    // Address rows by identity; see chat-row-addressing.test.ts.
    expect(messageId).toBe("sent-msg-1");
    expect(text).toBe("edited text");
    expect(user).toBeTruthy();
  });

  it("editing a message sent with a pasted text resends the pasted text too", async () => {
    const { container, api } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    const pasted = Array.from({ length: 80 }, (_, i) => `log line ${i}`).join("\n");
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.paste(textarea, { clipboardData: { items: [], files: [], types: ["text/plain"], getData: () => pasted } });
    });
    await waitFor(() => expect(textarea.value).toContain("[Pasted text #1"));
    await act(async () => { fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" }); });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());
    const [outgoing] = (api.chatSend.mock.calls[0] ?? []) as unknown[];
    const edit = await waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>('button[title="편집"]');
      if (!button) throw new Error("edit button not yet rendered");
      return button;
    });
    await act(async () => { fireEvent.click(edit); });
    await act(async () => { fireEvent.click(screen.getByTestId("user-message-editor-save")); });
    await waitFor(() => expect(api.chatEditResend).toHaveBeenCalled());
    const [, resent] = (api.chatEditResend.mock.calls[0] ?? []) as unknown[];
    expect(resent).toContain(pasted);
    expect(resent).toBe(outgoing);
  });

  it("save failure keeps editor open and surfaces error", async () => {
    const { container, api } = await renderApp();
    api.chatEditResend.mockResolvedValueOnce({ ok: false, error: "streaming-active" });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "original" } });
      fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());

    const editBtn = await waitFor(() => {
      const btn = container.querySelector('button[title="편집"]');
      if (!btn) throw new Error("edit button not yet rendered");
      return btn as HTMLButtonElement;
    });
    await act(async () => {
      fireEvent.click(editBtn);
    });

    const editorTa = await waitFor(() => {
      const tas = Array.from(container.querySelectorAll("textarea")) as HTMLTextAreaElement[];
      const ta = tas.find((t) => t.value === "original");
      if (!ta) throw new Error("editor not ready");
      return ta;
    });
    await act(async () => {
      fireEvent.change(editorTa, { target: { value: "retry edit" } });
    });
    const saveBtn = await waitFor(() => {
      const btns = Array.from(container.querySelectorAll("button"));
      const btn = btns.find((b) => b.textContent?.includes("저장 후 재전송"));
      if (!btn) throw new Error("save not found");
      return btn;
    });
    await act(async () => {
      fireEvent.click(saveBtn);
    });
    await waitFor(() => expect(api.chatEditResend).toHaveBeenCalled());

    await waitFor(() => {
      const tas = Array.from(container.querySelectorAll("textarea")) as HTMLTextAreaElement[];
      const stillOpen = tas.some((t) => t.value === "retry edit");
      expect(stillOpen).toBe(true);
      expect(container.textContent).toContain("편집 실패: 아직 응답을 생성하는 중입니다");
      expect(container.textContent).not.toContain("streaming-active");
    });
  });

  it("restores optimistic rows when a staged-envelope failure rejects", async () => {
    const { container, api, emitChatStream } = await renderApp();
    let rejectEditResend: (reason?: unknown) => void = () => undefined;
    api.chatEditResend.mockImplementationOnce(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectEditResend = reject;
        }),
    );
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "original staged turn" } });
      fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());
    await act(async () => {
      emitChatStream({ type: "text_delta", text: "existing assistant reply" });
      emitChatStream({
        type: "assistant_round",
        text: "existing assistant reply",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({ type: "done" });
    });

    const editBtn = await waitFor(() => {
      const btn = container.querySelector('button[title="편집"]');
      if (!btn) throw new Error("edit button not yet rendered");
      return btn as HTMLButtonElement;
    });
    await act(async () => {
      fireEvent.click(editBtn);
    });
    const editorTa = await waitFor(() => {
      const tas = Array.from(container.querySelectorAll("textarea")) as HTMLTextAreaElement[];
      const ta = tas.find((t) => t.value === "original staged turn");
      if (!ta) throw new Error("editor not ready");
      return ta;
    });
    await act(async () => {
      fireEvent.change(editorTa, { target: { value: "rejected staged edit" } });
    });
    const saveBtn = await waitFor(() => {
      const btn = Array.from(container.querySelectorAll("button"))
        .find((candidate) => candidate.textContent?.includes("저장 후 재전송"));
      if (!btn) throw new Error("save not found");
      return btn;
    });
    await act(async () => {
      fireEvent.click(saveBtn);
    });

    await waitFor(() => expect(api.chatEditResend).toHaveBeenCalled());
    await act(async () => {
      // Aggregate DLP notices must survive rollback regardless of stream/IPC ordering.
      emitChatStream({ type: "redact_notice", count: 1, byKind: { PHONE_KR: 1 } });
    });
    await waitFor(() => expect(container.textContent).toContain("PII 1"));
    await act(async () => {
      rejectEditResend(
        new Error("Error invoking remote method 'ave:chat:edit-resend': Error: missing-app-envelope"),
      );
    });

    await waitFor(() => {
      expect(api.chatEditResend).toHaveBeenCalled();
      expect(container.textContent).toContain("existing assistant reply");
      expect(container.textContent).toContain("missing-app-envelope");
      expect(container.textContent).toContain("PII 1");
      const tas = Array.from(container.querySelectorAll("textarea")) as HTMLTextAreaElement[];
      expect(tas.some((candidate) => candidate.value === "rejected staged edit")).toBe(true);
    });

    const cancelBtn = Array.from(container.querySelectorAll("button"))
      .find((candidate) => candidate.textContent?.trim() === "취소");
    expect(cancelBtn).toBeTruthy();
    await act(async () => {
      fireEvent.click(cancelBtn!);
    });
    await waitFor(() => {
      expect(container.textContent).toContain("original staged turn");
      expect(container.textContent).toContain("existing assistant reply");
    });
  });
});

describe("Return here — rewind without resending", () => {
  const answeredTurn = {
    sessionId: MOCK_DEFAULT_SESSION_ID,
    messages: [
      { role: "user" as const, content: "the question I want back" },
      { role: "assistant" as const, content: "an answer to be discarded" },
    ],
  };

  const returnHereButton = (container: HTMLElement) =>
    waitFor(() => {
      const btn = container.querySelector('button[title="여기로 되돌아가기"]');
      if (!btn) throw new Error("return-here button not yet rendered");
      return btn as HTMLButtonElement;
    });

  const composer = (container: HTMLElement) =>
    container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement;

  it("cuts the persisted history at the message and drops everything after it", async () => {
    const { container, api } = await renderApp({ history: answeredTurn });
    await waitFor(() => expect(container.textContent).toContain("an answer to be discarded"));

    await act(async () => {
      fireEvent.click(await returnHereButton(container));
      fireEvent.click(await screen.findByRole("button", { name: "대화만 복원" }));
    });

    await waitFor(() => expect(api.chatRewindTo).toHaveBeenCalledWith("seed-msg-0", "conversation"));
    await waitFor(() => {
      expect(container.textContent).not.toContain("an answer to be discarded");
      // Check transcript removal separately because restored text now belongs in the composer.
      expect(container.querySelectorAll('[data-testid="user-message-bubble"]')).toHaveLength(0);
    });
  });

  it("puts the message text back in the composer without sending it", async () => {
    const { container, api } = await renderApp({ history: answeredTurn });
    await waitFor(() => expect(container.textContent).toContain("an answer to be discarded"));

    await act(async () => {
      fireEvent.click(await returnHereButton(container));
      fireEvent.click(await screen.findByRole("button", { name: "대화만 복원" }));
    });

    await waitFor(() => expect(composer(container).value).toBe("the question I want back"));
    expect(api.chatSend).not.toHaveBeenCalled();
    expect(api.chatEditResend).not.toHaveBeenCalled();
  });

  it("keeps the transcript when main refuses the rewind", async () => {
    const { container, api } = await renderApp({ history: answeredTurn });
    await waitFor(() => expect(container.textContent).toContain("an answer to be discarded"));
    api.chatRewindTo.mockResolvedValueOnce({ ok: false, error: "streaming-active" });

    await act(async () => {
      fireEvent.click(await returnHereButton(container));
      fireEvent.click(await screen.findByRole("button", { name: "대화만 복원" }));
    });

    await waitFor(() => expect(container.textContent).toContain("아직 응답을 생성하는 중입니다"));
    expect(container.textContent).toContain("an answer to be discarded");
    expect(composer(container).value).toBe("");
  });

  it("restores the host's copy of the input, not the transcript's rendering of it", async () => {
    const { container, api } = await renderApp({ history: answeredTurn });
    await waitFor(() => expect(container.textContent).toContain("an answer to be discarded"));
    // Restore host-owned source text rather than the bubble's flattened rendering.
    api.chatRewindTo.mockResolvedValueOnce({ ok: true, text: "the row's own text" });

    await act(async () => {
      fireEvent.click(await returnHereButton(container));
      fireEvent.click(await screen.findByRole("button", { name: "대화만 복원" }));
    });

    await waitFor(() => expect(composer(container).value).toBe("the row's own text"));
  });

  it("surfaces the refusal when the message carries an attachment that cannot be re-staged", async () => {
    const { container, api } = await renderApp({ history: answeredTurn });
    await waitFor(() => expect(container.textContent).toContain("an answer to be discarded"));
    api.chatRewindTo.mockResolvedValueOnce({ ok: false, error: "attachment-not-restorable" });

    await act(async () => {
      fireEvent.click(await returnHereButton(container));
      fireEvent.click(await screen.findByRole("button", { name: "대화만 복원" }));
    });

    await waitFor(() =>
      expect(container.textContent).toContain("입력창으로 되돌릴 수 없는 첨부"),
    );
    expect(container.textContent).toContain("an answer to be discarded");
    expect(composer(container).value).toBe("");
  });

  it("offers three modes and discloses shell limits before restoring", async () => {
    const { container, api } = await renderApp({ history: answeredTurn });
    await waitFor(() => expect(container.textContent).toContain("an answer to be discarded"));
    fireEvent.click(await returnHereButton(container));
    expect((await screen.findByRole("dialog")).textContent).toContain("Bash");
    expect(screen.getByRole("button", { name: "대화만 복원" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "코드만 복원" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "대화와 코드 복원" })).toBeTruthy();
    expect(api.chatRewindTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "취소" }));
    expect(api.chatRewindTo).not.toHaveBeenCalled();
  });

  it("keeps the transcript and composer after code-only restoration", async () => {
    const { container, api } = await renderApp({ history: answeredTurn });
    await waitFor(() => expect(container.textContent).toContain("an answer to be discarded"));
    fireEvent.click(await returnHereButton(container));
    fireEvent.click(await screen.findByRole("button", { name: "코드만 복원" }));
    await waitFor(() => expect(api.chatRewindTo).toHaveBeenCalledWith("seed-msg-0", "code"));
    expect(container.textContent).toContain("an answer to be discarded");
    expect(composer(container).value).toBe("");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("lists conflicting paths and keeps the conversation on combined refusal", async () => {
    const { container, api } = await renderApp({ history: answeredTurn });
    await waitFor(() => expect(container.textContent).toContain("an answer to be discarded"));
    api.chatRewindTo.mockResolvedValueOnce({ ok: false, error: "code-restore-conflict", conflictingFiles: ["/workspace/src/changed.ts"] });
    fireEvent.click(await returnHereButton(container));
    fireEvent.click(await screen.findByRole("button", { name: "대화와 코드 복원" }));
    await waitFor(() => expect(container.textContent).toContain("/workspace/src/changed.ts"));
    expect(container.textContent).toContain("an answer to be discarded");
    expect(composer(container).value).toBe("");
  });

  it("is unavailable while a turn is streaming", async () => {
    const pendingSend = deferred<{ ok: true }>();
    const { container, api } = await renderApp();
    api.chatSend.mockImplementationOnce(async () => pendingSend.promise);

    await submitChatMessage(container, "still answering");
    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());

    const btn = await returnHereButton(container);
    expect(btn.disabled).toBe(true);
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(api.chatRewindTo).not.toHaveBeenCalled();

    await act(async () => {
      pendingSend.resolve({ ok: true });
      await pendingSend.promise;
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
