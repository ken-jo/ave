import "../../../../test/renderer/setup.js";
import { MAIN_CHAT_GROUP_ID } from "../../../contract/app-contract.js";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderApp } from "../../../../test/renderer/render-app.js";
import { TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";
import { AccessibilitySignalEngine, setAccessibilitySignalEngineForTest } from "../accessibility-signal-engine.js";
import type { AccessibilitySignalId } from "../../../shared/accessibility-signals.js";

afterEach(() => {
  setAccessibilitySignalEngineForTest(null);
  vi.restoreAllMocks();
});

/** The window is in the background, so the default "when unfocused" turn-finished signal plays for an agent's turn. */
async function renderBackgroundApp() {
  const play = vi.fn(async (_id: AccessibilitySignalId) => {});
  setAccessibilitySignalEngineForTest(new AccessibilitySignalEngine({ isWindowFocused: () => false, play }));
  const app = await renderApp({ hasApiKey: true });
  const textarea = await waitFor(() => {
    const field = app.container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea));
    if (!field) throw new Error("composer textarea not rendered");
    return field;
  });
  // A send that stays in flight keeps the turn running, as a real turn does until its stream closes.
  app.api.chatSend.mockImplementation(() => new Promise(() => {}));
  const send = async (text: string) => {
    fireEvent.change(textarea, { target: { value: text } });
    const button = await waitFor(() => {
      const element = app.container.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]');
      if (!element) throw new Error("send button not rendered");
      return element;
    });
    await act(async () => { fireEvent.click(button); });
  };
  const startTurn = async () => {
    await send("first");
    await act(async () => {
      app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true);
      app.emitChatStream({ type: "text_delta", streamId: 1, text: "partial answer" });
    });
    return waitFor(() => {
      const stop = app.container.querySelector<HTMLButtonElement>('[data-testid="composer-cancel-button"]');
      if (!stop) throw new Error("stop button not rendered");
      return stop;
    });
  };
  // The send-now key while a turn runs (⌘⏎ on a Mac, Ctrl+Enter here, a non-Mac renderer): the user's own interruption
  // ("inject now"), as opposed to Enter, which queues.
  const interrupt = async (text: string) => {
    fireEvent.change(textarea, { target: { value: text } });
    await act(async () => { fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true }); });
  };
  return { ...app, play, send, startTurn, interrupt };
}

describe("ChatGroupSession accessibility signals", () => {
  it("hears an agent turn that ends on its own", async () => {
    const app = await renderBackgroundApp();
    await app.startTurn();
    await act(async () => { app.emitChatStream({ type: "done", streamId: 1 }); });
    expect(app.play.mock.calls).toEqual([["turnFinished"]]);
  });

  it("stays silent for a turn the user stopped with the stop button", async () => {
    const app = await renderBackgroundApp();
    const chatAbort = vi.fn(async () => ({ ok: true }));
    (app.api as unknown as { chatAbort: typeof chatAbort }).chatAbort = chatAbort;
    const stop = await app.startTurn();
    await act(async () => {
      app.emitChatStream({ type: "assistant_round", streamId: 1, text: "Committed answer", stopReason: "end_turn", continuesForGuidance: true });
      app.emitChatStream({ type: "guidance_injected", streamId: 1, text: "Steering prompt", steering: true, roundBoundary: true });
      app.emitChatStream({ type: "text_delta", streamId: 1, text: "Interrupted continuation" });
      fireEvent.click(stop);
    });
    expect(chatAbort).toHaveBeenCalledTimes(1);
    await act(async () => { app.emitChatStream({ type: "done", streamId: 1, interrupted: true }); });
    expect(app.container.textContent).toContain("Committed answer");
    expect(app.container.querySelectorAll('[data-testid="assistant-interrupted-badge"]')).toHaveLength(1);
    expect(app.play).not.toHaveBeenCalled();
  });

  it("stays silent for a turn an interrupting send cut short, then hears the next turn", async () => {
    const app = await renderBackgroundApp();
    await app.startTurn();
    const snapshot = await app.api.chatQueueInput.mock.results[0]?.value;
    expect(snapshot).toMatchObject({ ok: true, snapshot: expect.any(Object) });
    app.api.chatQueueInput.mockResolvedValueOnce(snapshot);
    await app.interrupt("new direction");
    expect(app.api.chatQueueInput).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "interrupt", draft: { text: "new direction" } }),
      expect.objectContaining({ inputOrigin: "user-keyboard" }),
    );
    await act(async () => { app.emitChatStream({ type: "done", streamId: 1 }); });
    expect(app.play).not.toHaveBeenCalled();
    await act(async () => {
      app.emitChatStream({ type: "user_message", streamId: 2, text: "new direction", origin: "user-keyboard", hostSubmitted: true });
      app.emitChatStream({ type: "text_delta", streamId: 2, text: "new answer" });
      app.emitChatStream({ type: "done", streamId: 2 });
    });
    expect(app.play.mock.calls).toEqual([["turnFinished"]]);
  });

  it("still hears a turn whose queue interrupt is refused", async () => {
    const app = await renderBackgroundApp();
    await app.startTurn();
    app.api.chatQueueInput.mockResolvedValueOnce({ ok: false, error: "queue-blocked" });
    await app.interrupt("unadmitted draft");
    await act(async () => { app.emitChatStream({ type: "done", streamId: 1 }); });
    expect(app.play.mock.calls).toEqual([["turnFinished"]]);
  });

  it("still hears a turn whose stop never reached the host", async () => {
    const app = await renderBackgroundApp();
    (app.api as unknown as { chatAbort: () => Promise<unknown> }).chatAbort = vi.fn(async () => { throw new Error("ipc channel closed"); });
    const stop = await app.startTurn();
    await act(async () => { fireEvent.click(stop); });
    await act(async () => { app.emitChatStream({ type: "done", streamId: 1 }); });
    expect(app.play.mock.calls).toEqual([["turnFinished"]]);
  });
});
