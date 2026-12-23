import "../../../../test/renderer/setup.js";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderApp } from "../../../../test/renderer/render-app.js";
import { TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";
import { MAIN_CHAT_GROUP_ID } from "../../../contract/app-contract.js";
import { ChatGroupSessionRegistry } from "../components/chat-group-session-registry.js";
import { t } from "../../../i18n/runtime.js";
import { guidanceDropNotice } from "../../../i18n/guidance-drop-notice.js";
import { requiredFixture } from "../../../__tests__/support/required-fixture.js";

function suggestion(text: string, serverId = "fixture") {
  return {
    id: `app:${serverId}:${text}`, source: { kind: "app", serverId, eventId: text },
    title: serverId, summary: text, running: false, createdAt: "2026-11-06T00:00:00Z", composerDraft: true,
    pendingPrompt: `<app-message source="app:${serverId}">\n${text}\n</app-message>`,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("conversation app draft suggestions", () => {
  it("keeps typing focus and politely offers keyboard-reachable replacement above the composer", async () => {
    const user = userEvent.setup();
    const { container, api, emitOverlayShow } = await renderApp({ hasApiKey: true });
    const textarea = await waitFor(() => {
      const field = container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea));
      expect(field).not.toBeNull();
      return field!;
    });
    await user.click(textarea);
    await user.keyboard("My draft");
    await act(async () => emitOverlayShow(suggestion("Review this")));
    const banner = await waitFor(() => {
      const element = container.querySelector<HTMLElement>('[data-testid="app-draft-banner"]');
      expect(element).not.toBeNull();
      return element!;
    });
    expect(document.activeElement).toBe(textarea);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(within(banner).getByRole("status").getAttribute("aria-live")).toBe("polite");
    expect(banner.textContent).toContain("fixture");
    expect(banner.compareDocumentPosition(textarea) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.keyboard(" continues ");
    expect(textarea.value).toBe("My draft continues ");
    expect(document.activeElement).toBe(textarea);
    expect(api.chatSend).not.toHaveBeenCalled();
    expect(banner.isConnected).toBe(true);
    const dismiss = within(banner).getByRole("button", { name: t("app.dismissAppDraft") });
    // Natural tab order reaches both actions; the live announcement does not enter it.
    dismiss.focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(within(banner).getByRole("button", { name: t("app.replaceAppDraft") }));
    await user.keyboard("{Enter}");
    expect(textarea.value).toBe("Review this");
    expect(document.activeElement).toBe(textarea);
    expect(container.querySelector('[data-testid="app-draft-banner"]')).toBeNull();
  });

  it("shows only the latest suggestion without changing an existing user draft", async () => {
    const { container, emitOverlayShow } = await renderApp({ hasApiKey: true });
    const textarea = await waitFor(() => {
      const field = container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea));
      expect(field).not.toBeNull();
      return field!;
    });
    fireEvent.change(textarea, { target: { value: "User draft" } });
    await act(async () => { emitOverlayShow(suggestion("Older")); emitOverlayShow(suggestion("Latest", "other")); });
    const banner = await waitFor(() => {
      const element = container.querySelector<HTMLElement>('[data-testid="app-draft-banner"]');
      expect(element?.textContent).toContain("Latest");
      return element!;
    });
    expect(container.querySelectorAll('[data-testid="app-draft-banner"]')).toHaveLength(1);
    expect(banner.textContent).not.toContain("Older");
    expect(textarea.value).toBe("User draft");
    fireEvent.click(within(banner).getByRole("button", { name: t("app.dismissAppDraft") }));
    expect(textarea.value).toBe("User draft");
    expect(container.querySelector('[data-testid="app-draft-banner"]')).toBeNull();
  });

  it("keeps an app draft that arrives while the conversation is still loading", async () => {
    const published = vi.spyOn(ChatGroupSessionRegistry.prototype, "publish");
    let load = (_history: { sessionId: string; messages: never[] }): void => {};
    const history = new Promise<{ sessionId: string; messages: never[] }>((resolve) => { load = resolve; });
    const { container, api, emitOverlayShow } = await renderApp({ hasApiKey: true, currentSession: "previous", history });
    const composer = () => container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea));
    await waitFor(() => expect(api.chatGetHistory).toHaveBeenCalled());
    await waitFor(() => expect(composer()).not.toBeNull());
    await act(async () => emitOverlayShow(suggestion("Review this")));
    expect(composer()).toHaveValue("Review this");
    expect(published.mock.calls.some(([, handle]) => handle.currentSessionId !== "")).toBe(false);
    await act(async () => load({ sessionId: "previous", messages: [] }));
    await waitFor(() => expect(published.mock.calls.some(([group, handle]) =>
      group === MAIN_CHAT_GROUP_ID && handle.currentSessionId === "previous")).toBe(true));
    expect(composer()).toHaveValue("Review this");
    expect(api.chatNew).not.toHaveBeenCalled();
  });

  it("refuses a tile-targeted opening with unsent input and preserves app provenance in an eligible tile", async () => {
    const published = vi.spyOn(ChatGroupSessionRegistry.prototype, "publish");
    const { container, api } = await renderApp({ hasApiKey: true,
      currentSession: "previous", history: { sessionId: "previous", messages: [{ index: 0, role: "user", content: "Earlier turn" }] },
    });
    await waitFor(() => expect(published.mock.calls.some(([group, handle]) => group === MAIN_CHAT_GROUP_ID && handle.currentSessionId === "previous")).toBe(true));
    const textarea = container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea))!;
    fireEvent.change(textarea, { target: { value: "Keep previous draft" } });
    api.chatGetHistory.mockResolvedValue({ sessionId: "next", messages: [] });
    const handle = published.mock.calls.filter(([group]) => group === MAIN_CHAT_GROUP_ID).at(-1)![1];
    const opening = { draft: "New app draft", appSource: "app:fixture" };
    await act(async () => { await expect(handle.startNewChat(undefined, opening)).resolves.toBe(false); });
    expect(textarea).toHaveValue("Keep previous draft");
    expect(api.chatNew).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "" } });
    await act(async () => { await expect(handle.startNewChat(undefined, opening)).resolves.toBe(true); });
    await waitFor(() => expect(textarea.value).toBe("New app draft"));
    await act(async () => { fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" }); });
    expect(api.chatSend.mock.lastCall?.[0]).toContain('<app-message source="app:fixture">');
    expect(container.querySelector('[data-testid="app-draft-banner"]')).toBeNull();
  });

  /** Accept an app draft and send it into the running turn with the guide shortcut. */
  async function guideAppDraft() {
    const app = await renderApp({ hasApiKey: true });
    const textarea = await waitFor(() => requiredFixture(
      app.container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea))));
    await act(async () => app.emitOverlayShow(suggestion("Review this")));
    await waitFor(() => expect(textarea).toHaveValue("Review this"));
    await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });
    await act(async () => { fireEvent.keyDown(textarea, { key: "k", code: "KeyK", ctrlKey: true }); });
    await waitFor(() => expect(app.api.chatGuide).toHaveBeenCalledWith("Review this", undefined, "app:fixture"));
    await waitFor(() => expect(textarea).toHaveValue(""));
    return app;
  }

  const appCards = (container: HTMLElement) => within(container).queryAllByText("app:fixture", { exact: true });

  it("shows a guided app draft once, when it is delivered, and once after a reload", async () => {
    const { container, emitChatStream, unmount } = await guideAppDraft();
    expect(appCards(container)).toHaveLength(0);
    const envelope = suggestion("Review this").pendingPrompt;
    await act(async () => { emitChatStream({ type: "guidance_injected", text: envelope, messageId: "row-1" }); });
    await waitFor(() => expect(appCards(container)).toHaveLength(1));
    unmount();
    const reloaded = await renderApp({ hasApiKey: true, currentSession: "previous", history: { sessionId: "previous", messages: [
      { index: 0, role: "user", content: envelope, meta: { messageId: "row-1", hostInput: "guidance", displayText: envelope } },
    ] } });
    await waitFor(() => expect(appCards(reloaded.container)).toHaveLength(1));
  });

  it("shows no card for a guided app draft that the turn dropped", async () => {
    const { container, emitChatStream } = await guideAppDraft();
    await act(async () => { emitChatStream({ type: "guidance_dropped", text: suggestion("Review this").pendingPrompt, guidanceDropReason: "turn-ended" }); });
    await waitFor(() => expect(container.textContent).toContain(guidanceDropNotice("turn-ended", "Review this")));
    expect(appCards(container)).toHaveLength(0);
  });
});
