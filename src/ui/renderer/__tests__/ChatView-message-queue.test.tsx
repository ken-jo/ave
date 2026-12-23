import "../../../../test/renderer/setup.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/renderer/render-app.js";
import { TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";
import { MAIN_CHAT_GROUP_ID } from "../../../contract/app-contract.js";

describe("ChatView ⌘K guide", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls the guide IPC with the composer text and clears it on success", async () => {
    const { container, api, emitChatQueueRunning } = await renderApp({ hasApiKey: true });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await act(async () => { emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });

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
    const { container, api, emitChatQueueRunning } = await renderApp({ hasApiKey: true });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await act(async () => { emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });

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
    const { container, api, emitChatQueueRunning } = await renderApp({ hasApiKey: true });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await act(async () => { emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });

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
