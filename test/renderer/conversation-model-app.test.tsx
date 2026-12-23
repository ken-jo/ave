// The whole window: a conversation on its own model while Settings have none that could answer.
import "./setup.js";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ConversationModelView } from "../../src/shared/conversation-model.js";
import { fakeAppSettings } from "./fake-app-settings.js";
import { renderApp } from "./render-app.js";

const EASY = "claude-sonnet-4-5";

async function openWindow(own: boolean) {
  const settings = { ...fakeAppSettings(), activeChatModel: { kind: "none" as const, reason: "no-connected-provider" as const } };
  const app = await renderApp({ getSettings: async () => settings, hasApiKey: false });
  const { api, container } = app;
  const sessionId = (await api.chatGetHistory()).sessionId as string;
  const show = async (pick: ConversationModelView["pick"]) => {
    const view: ConversationModelView = {
      sessionId, pick, automatic: true, movesUp: false, auto: "ready", picksHere: true, subAgentsByTask: null, hard: "gpt-5.4", easy: EASY,
      own: own ? {
        active: { kind: "api", vendor: "claude", model: EASY },
        projection: {
          vendor: "claude", model: EASY, contextWindow: 200_000, pricing: {}, modalities: {}, imageTokenRoute: { kind: "conservative" },
          output: { requested: 8_000, requestedSource: "host-default", effective: 8_000, effectiveSource: "host-default" },
        },
        reasoning: null,
      } : null,
    };
    api.chatConversationModel.mockResolvedValue({ ok: true, view });
    await act(async () => { for (const [changed] of api.onChatConversationModelChanged.mock.calls as unknown as [() => void][]) changed(); });
  };
  const send = () => act(async () => {
    const input = container.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "hi" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  });
  return { ...app, show, send };
}

describe("a conversation on its own model", () => {
  it("names it in the composer, sends, and says under the message why it was picked", async () => {
    const { api, container, show, send } = await openWindow(true);
    await show(null);
    await waitFor(() => { expect(container.querySelector("[data-testid='iab-status-model']")?.textContent).toContain(EASY); });
    await send();
    await waitFor(() => { expect(api.chatSend).toHaveBeenCalled(); });
    await show({ first: { reason: "easy", messageId: "sent-msg-1", model: EASY } });
    await waitFor(() => { expect(container.querySelector("[data-testid='model-pick-line']")?.textContent).toContain(EASY); });
    fireEvent.click(container.querySelector("[data-testid='model-pick-change']") as HTMLElement);
    await waitFor(() => { expect(api.chatConversationModelSet).toHaveBeenCalledWith(expect.objectContaining({ choice: { kind: "hard" } })); });
  });

  it("is what lets the message go: without one the window still asks for a provider", async () => {
    const { api, show, send } = await openWindow(false);
    await show(null);
    await send();
    await act(async () => undefined);
    expect(api.chatSend).not.toHaveBeenCalled();
  });
});
