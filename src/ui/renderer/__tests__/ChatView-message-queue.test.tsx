import "../../../../test/renderer/setup.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/renderer/render-app.js";
import { approvalRequest, clearQueueStoreHandle, deferred, getQueueStore, submitChatMessage } from "../../../../test/renderer/helpers.js";
import { MOCK_DEFAULT_SESSION_ID } from "../../../../test/renderer/mock-ave-api.js";
import { TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";

describe("ChatView message queue (enqueue while streaming → drains after)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearQueueStoreHandle();
  });

  it("enqueues an Enter submit during streaming (no new chatSend) and drains it as queue-auto on done", async () => {
    const pendingSend = deferred<{ ok: true }>();
    const { container, api, emitChatStream } = await renderApp({
      hasApiKey: true,
      // dev+e2e exposes the live message-queue store on window so the enqueue step can be asserted directly against store state.
      aveEnv: { isDev: true, isE2E: true },
    });

    // First turn: keep chatSend pending so streaming stays true while we type the second message.
    api.chatSend.mockImplementationOnce(async () => pendingSend.promise);
    await submitChatMessage(container, "첫 질문");
    await waitFor(() => expect(api.chatSend).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(container.querySelector('[data-testid="work-group"]')?.textContent).toContain("생각 중...");
    });

    await waitFor(() => expect(getQueueStore()).toBeDefined());

    // Second Enter while streaming → enqueued, NOT sent.
    await submitChatMessage(container, "대기 중 추가 요청");
    await waitFor(() => expect(getQueueStore()!.size()).toBe(1));
    expect(api.chatSend).toHaveBeenCalledTimes(1);

    // Stream done → queue drains as a fresh turn with inputOrigin "queue-auto".
    await act(async () => {
      emitChatStream({ type: "done" });
    });

    await waitFor(() => expect(api.chatSend).toHaveBeenCalledTimes(2));
    const drainCall = api.chatSend.mock.calls[1];
    expect(drainCall[0]).toContain("대기 중 추가 요청");
    expect(drainCall[2]).toBe("queue-auto");
    // Queue emptied by the drain.
    expect(getQueueStore()!.size()).toBe(0);

    await act(async () => {
      pendingSend.resolve({ ok: true });
      await Promise.resolve();
    });
  });

  it("keeps holding a queued row while a view covers the conversation, and delivers it once the child's approval settles", async () => {
    const pendingSend = deferred<{ ok: true }>();
    const { container, api, emitChatStream, emitApproval, emitApprovalSettled, emitViewActivate, emitAgentSpawnEvent } = await renderApp({
      hasApiKey: true,
      aveEnv: { isDev: true, isE2E: true },
    });
    const docks = () => container.querySelectorAll('[data-testid="approval-dock"]').length;
    api.chatSend.mockImplementationOnce(async () => pendingSend.promise);
    await submitChatMessage(container, "첫 질문");
    await waitFor(() => expect(api.chatSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getQueueStore()).toBeDefined());
    await submitChatMessage(container, "대기 중 추가 요청");
    await waitFor(() => expect(getQueueStore()?.size()).toBe(1));

    // A background child this conversation spawned parks on an approval; it outlives the parent's turn.
    await act(async () => {
      emitAgentSpawnEvent({ spawnId: "held-child", type: "start", taskState: "TASK_STATE_SUBMITTED", title: "Child",
        parentSessionId: MOCK_DEFAULT_SESSION_ID, childSessionId: "sub-held-child" });
    });
    await act(async () => { emitApproval(approvalRequest({ id: "req-child", sessionId: "sub-held-child" })); });
    await waitFor(() => expect(docks()).toBe(1));
    await act(async () => { emitChatStream({ type: "done" }); });
    // Settings covers the conversation, so the card moves to the pane's settle slot; the approval is still live.
    await act(async () => { emitViewActivate("settings"); });
    await waitFor(() => expect(container.querySelector('[data-testid="chat-surface"]')?.getAttribute("data-visible")).toBe("false"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(docks()).toBe(1);
    expect(api.chatSend).toHaveBeenCalledTimes(1);
    expect(getQueueStore()?.size()).toBe(1);

    await act(async () => { emitApprovalSettled("req-child"); });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalledTimes(2));
    expect(api.chatSend.mock.calls[1][0]).toContain("대기 중 추가 요청");
    expect(api.chatSend.mock.calls[1][2]).toBe("queue-auto");

    await act(async () => { pendingSend.resolve({ ok: true }); await Promise.resolve(); });
  });

  it("retains a refused queue-auto row without restoring it into the composer or duplicating a pending drain", async () => {
    const firstSend = deferred<{ ok: true }>();
    const refusedDrain = deferred<{ error: string }>();
    const { container, api, emitChatStream } = await renderApp({
      hasApiKey: true,
      aveEnv: { isDev: true, isE2E: true },
    });
    api.chatSend
      .mockImplementationOnce(async () => firstSend.promise)
      .mockImplementationOnce(async () => refusedDrain.promise);

    await submitChatMessage(container, "first");
    await waitFor(() => expect(api.chatSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getQueueStore()).toBeDefined());
    await submitChatMessage(container, "keep queued");
    await waitFor(() => expect(getQueueStore()?.size()).toBe(1));

    await act(async () => { emitChatStream({ type: "done" }); });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalledTimes(2));
    await act(async () => { emitChatStream({ type: "done" }); });
    expect(api.chatSend).toHaveBeenCalledTimes(2);

    await act(async () => {
      refusedDrain.resolve({ error: "streaming-active" });
      await Promise.resolve();
    });
    await waitFor(() => expect(getQueueStore()?.getPending().map((item) => item.text)).toEqual(["keep queued"]));
    const textarea = container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement;
    expect(textarea.value).toBe("");
    expect(api.chatSend).toHaveBeenCalledTimes(2);

    await act(async () => {
      firstSend.resolve({ ok: true });
      await Promise.resolve();
    });
  });

  it("commits a queue row announced by the host even when the invoke later rejects", async () => {
    const firstSend = deferred<{ ok: true }>();
    let rejectDrain: (error: Error) => void = () => {};
    const admittedDrain = new Promise<never>((_resolve, reject) => { rejectDrain = reject; });
    const { container, api, emitChatStream } = await renderApp({
      hasApiKey: true,
      aveEnv: { isDev: true, isE2E: true },
    });
    api.chatSend
      .mockImplementationOnce(async () => firstSend.promise)
      .mockImplementationOnce(async () => admittedDrain);

    await submitChatMessage(container, "first");
    await waitFor(() => expect(api.chatSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getQueueStore()).toBeDefined());
    await submitChatMessage(container, "accepted queue row");
    await waitFor(() => expect(getQueueStore()?.size()).toBe(1));
    await act(async () => { emitChatStream({ type: "done" }); });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalledTimes(2));

    await act(async () => {
      const options = api.chatSend.mock.calls[1]?.[5] as { sendRequestId?: string } | undefined;
      expect(options?.sendRequestId).toEqual(expect.any(String));
      emitChatStream({ type: "user_message", origin: "queue-auto", text: "accepted queue row", messageId: "queue-row", sendRequestId: options?.sendRequestId });
    });
    await waitFor(() => expect(getQueueStore()?.size()).toBe(0));
    await act(async () => {
      rejectDrain(new Error("post-entry bookkeeping failed"));
      await admittedDrain.catch(() => undefined);
    });
    expect(getQueueStore()?.size()).toBe(0);
    expect(container.textContent).toContain("accepted queue row");
    await act(async () => { emitChatStream({ type: "done" }); });
    expect(api.chatSend).toHaveBeenCalledTimes(2);

    await act(async () => {
      firstSend.resolve({ ok: true });
      await Promise.resolve();
    });
  });

  it.each([undefined, "previous-request"])("retains queued rows when an unrelated prelude precedes a rejected invoke (%s)", async (sendRequestId) => {
    const firstSend = deferred<{ ok: true }>();
    let rejectDrain: (error: Error) => void = () => {};
    const refusedDrain = new Promise<never>((_resolve, reject) => { rejectDrain = reject; });
    const { container, api, emitChatStream } = await renderApp({
      hasApiKey: true, aveEnv: { isDev: true, isE2E: true },
    });
    api.chatSend.mockImplementationOnce(async () => firstSend.promise).mockImplementationOnce(async () => refusedDrain);
    await submitChatMessage(container, "first");
    await waitFor(() => expect(api.chatSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getQueueStore()).toBeDefined());
    await submitChatMessage(container, "keep queued after rejection");
    await waitFor(() => expect(getQueueStore()?.size()).toBe(1));
    await act(async () => { emitChatStream({ type: "done" }); });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalledTimes(2));
    await act(async () => {
      emitChatStream({ type: "user_message", origin: "queue-auto", text: "previous request", messageId: "previous-row", sendRequestId });
      rejectDrain(new Error("request refused before admission"));
      await refusedDrain.catch(() => undefined);
    });
    await waitFor(() => expect(getQueueStore()?.getPending().map((row) => row.text)).toEqual(["keep queued after rejection"]));
    expect(api.chatSend).toHaveBeenCalledTimes(2);
    await act(async () => { firstSend.resolve({ ok: true }); await firstSend.promise; });
  });

  it("does not enqueue when idle — an Enter submit sends immediately", async () => {
    const { container, api } = await renderApp({
      hasApiKey: true,
      aveEnv: { isDev: true, isE2E: true },
    });
    await waitFor(() => expect(getQueueStore()).toBeDefined());

    await submitChatMessage(container, "즉시 전송");

    await waitFor(() => expect(api.chatSend).toHaveBeenCalledTimes(1));
    expect(api.chatSend.mock.calls[0][0]).toContain("즉시 전송");
    expect(getQueueStore()!.size()).toBe(0);
  });
});

describe("ChatView ⌘K guide", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls the guide IPC with the composer text and clears it on success", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    const textarea = container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "다음 라운드에서 표를 만들어줘" } });
    });

    await act(async () => {
      fireEvent.keyDown(textarea, { key: "k", code: "KeyK", ctrlKey: true });
    });

    await waitFor(() => {
      // The shortcut forwards its gesture's keyboard intent snapshot; preload consumes it and main verifies it.
      expect(api.chatGuide).toHaveBeenCalledWith("다음 라운드에서 표를 만들어줘", expect.objectContaining({ inputOrigin: "user-keyboard" }), undefined);
    });
    await waitFor(() => expect(textarea.value).toBe(""));
  });

  it("is a no-op when the composer is empty (guide IPC not called)", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    const textarea = container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    await act(async () => {
      fireEvent.keyDown(textarea, { key: "k", code: "KeyK", ctrlKey: true });
    });

    // Give any async guide dispatch a tick to (not) happen.
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.chatGuide).not.toHaveBeenCalled();
  });

  it("does not route global guide shortcuts through an approval dock covering this composer", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    const textarea = container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "keep this draft" } });
    const dock = document.createElement("section");
    dock.dataset.testid = "approval-dock";
    // The card that covers THIS composer lives in the composer's own surface; one in another surface is not its business (see
    // blockingSurfaceCovers).
    textarea.closest("[data-approval-scope]")!.append(dock);

    try {
      fireEvent.keyDown(textarea, { key: "k", code: "KeyK", ctrlKey: true });
      await act(async () => {
        await Promise.resolve();
      });
      expect(api.chatGuide).not.toHaveBeenCalled();
      expect(textarea.value).toBe("keep this draft");
    } finally {
      dock.remove();
    }
  });
});


describe("automatic compaction notice surface", () => {
  it("renders failure in the owning transcript while the answer continues", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await act(async () => {
      emitChatStream({ type: "compact_started", streamId: 1 });
      emitChatStream({ type: "compact_failed", streamId: 1 });
      emitChatStream({ type: "text_delta", text: "Usable chat answer", streamId: 1 });
      emitChatStream({ type: "done", streamId: 1 });
    });
    const notice = [...container.querySelectorAll('[data-testid="system-entry"]')].find((element) => /압축|compaction/.test(element.textContent ?? ""));
    expect(notice).toBeDefined();
    expect(notice!.closest('[data-testid="chat-transcript-log"]')).not.toBeNull();
    expect(notice!.closest('[data-testid="composer-toast-dock"]')).toBeNull();
    expect(container.textContent).toContain("Usable chat answer");
  });
});
