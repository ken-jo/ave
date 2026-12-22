// Verify retry effort dispatch, failure rollback and successful stream replacement.
import "./setup.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderApp } from "./render-app.js";

async function seedAssistantEntry(
  container: HTMLElement,
  api: ReturnType<typeof vi.fn> | Record<string, ReturnType<typeof vi.fn>>,
  emit: (ev: unknown) => void,
): Promise<void> {
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    fireEvent.change(textarea, { target: { value: "hi" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
  });
  await waitFor(() => expect((api as any).chatSend).toHaveBeenCalled());
  await act(async () => {
    emit({ type: "text_delta", text: "Hello from Ave" });
    emit({
      type: "assistant_round",
      text: "Hello from Ave",
      stopReason: "end_turn",
      hasToolCalls: false,
    });
    emit({ type: "done" });
  });
}

describe("Chat retry (Phase 3.2 regression net)", () => {
  it("retry button calls chatRetryEffort with thinking enabled", async () => {
    const { container, api, emitChatStream } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await seedAssistantEntry(container, api, emitChatStream);

    const retryBtn = await waitFor(() => {
      const btn = container.querySelector('button[title="다시 시도 (깊이: high)"]');
      if (!btn) throw new Error("retry button not found");
      return btn as HTMLButtonElement;
    });
    await act(async () => {
      fireEvent.click(retryBtn);
    });
    await waitFor(() => expect(api.chatRetryEffort).toHaveBeenCalled());
    const arg = api.chatRetryEffort.mock.calls[0]?.[0] as {
      enableThinking?: boolean;
      thinkingBudgetTokens?: number;
    };
    expect(arg?.enableThinking).toBe(true);
    // Resolve the active provider's ceiling when retry begins.
    expect(arg).toEqual({ enableThinking: true });
  });

  it("retry success lets new streaming replace the old assistant text", async () => {
    const { container, api, emitChatStream } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await seedAssistantEntry(container, api, emitChatStream);

    const retryBtn = await waitFor(() => {
      const btn = container.querySelector('button[title="다시 시도 (깊이: high)"]');
      if (!btn) throw new Error("retry button not found");
      return btn as HTMLButtonElement;
    });
    await act(async () => {
      fireEvent.click(retryBtn);
    });
    await waitFor(() => expect(api.chatRetryEffort).toHaveBeenCalled());
    await act(async () => {
      emitChatStream({ type: "text_delta", text: "Retried response" });
      emitChatStream({
        type: "assistant_round",
        text: "Retried response",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({ type: "done" });
    });
    await waitFor(() => {
      expect(container.textContent).toContain("Retried response");
    });
  });

  it.each([
    ["rate-limited", "재시도 실패"],
    ["input-attestation-refused", "입력을 확인할 수 없습니다."],
  ])("restores previous entries and localizes the retry refusal %s", async (error, message) => {
    const { container, api, emitChatStream } = await renderApp();
    api.chatRetryEffort.mockResolvedValueOnce({ ok: false, error });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await seedAssistantEntry(container, api, emitChatStream);

    const retryBtn = await waitFor(() => {
      const btn = container.querySelector('button[title="다시 시도 (깊이: high)"]');
      if (!btn) throw new Error("retry button not found");
      return btn as HTMLButtonElement;
    });
    await act(async () => {
      fireEvent.click(retryBtn);
    });
    await waitFor(() => expect(api.chatRetryEffort).toHaveBeenCalled());
    await waitFor(() => {
      expect(container.textContent).toContain("Hello from Ave");
      expect(container.textContent).toContain(message);
      if (error === "input-attestation-refused") expect(container.textContent).not.toContain(error);
    });
  });

  it("restores previous entries when a staged-envelope failure rejects", async () => {
    const { container, api, emitChatStream } = await renderApp();
    let rejectRetry: (reason?: unknown) => void = () => undefined;
    api.chatRetryEffort.mockImplementationOnce(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectRetry = reject;
        }),
    );
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await seedAssistantEntry(container, api, emitChatStream);

    const retryBtn = await waitFor(() => {
      const btn = container.querySelector('button[title="다시 시도 (깊이: high)"]');
      if (!btn) throw new Error("retry button not found");
      return btn as HTMLButtonElement;
    });
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    await waitFor(() => expect(api.chatRetryEffort).toHaveBeenCalled());
    await act(async () => {
      // Cover stream-first delivery of the host DLP notice.
      emitChatStream({ type: "redact_notice", count: 1, byKind: { PHONE_KR: 1 } });
    });
    await waitFor(() => expect(container.textContent).toContain("PII 1"));
    await act(async () => {
      rejectRetry(
        new Error("Error invoking remote method 'ave:chat:retry-effort': Error: missing-app-envelope"),
      );
    });

    await waitFor(() => {
      expect(api.chatRetryEffort).toHaveBeenCalled();
      expect(container.textContent).toContain("Hello from Ave");
      expect(container.textContent).toContain("missing-app-envelope");
      expect(container.textContent).toContain("PII 1");
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
