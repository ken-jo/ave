// @vitest-environment jsdom
import { setContainerWidths } from "./setup.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "../../src/ui/renderer/App.js";
import { DEFAULT_TOUR_STATE, type TourStateReadResult } from "../../src/shared/tour-contract.js";
import type { OverlayItem } from "../../src/ui/renderer/context/OverlayContext.js";
import { deferred, splitIntoTwoTiles, toggleTileMaximized } from "./helpers.js";
import { makeMockAveApi, makeMockAveNamespace } from "./mock-ave-api.js";
import { renderApp } from "./render-app.js";
import { MAIN_CHAT_GROUP_ID } from "../../src/contract/app-contract.js";
import { TEST_IDS } from "../../src/shared/test-ids.js";

const returning = {
  ok: true,
  state: DEFAULT_TOUR_STATE,
  decision: { welcomeOutcome: null, returning: true, autoWelcome: false, releaseProposals: true },
} satisfies TourStateReadResult;

const nextProposal: OverlayItem = {
  id: "proposal:example:next",
  source: { kind: "proposal", pluginId: "example", proposalId: "next", action: { kind: "none" } },
  title: "Try the next extension feature",
  summary: "Review the next feature.",
  running: false,
  primaryActionLabel: "Continue",
  createdAt: new Date().toISOString(),
};

async function mountApp() {
  setContainerWidths({ shellWidth: 1600, canvasWidth: 1600 });
  const { api, emitOverlayShow, emitOverlayDismiss } = makeMockAveApi({ hasApiKey: true });
  const { ns } = makeMockAveNamespace();
  const boot = deferred<TourStateReadResult>();
  const listPending = vi.fn(async () => ({ ok: true, pending: [] }));
  const answer = vi.fn(async () => ({ ok: true, pending: [] }));
  Object.assign(api.tour, { getState: () => boot.promise });
  Object.assign(api.onboarding, { listPending, answer });
  vi.stubGlobal("aveApi", api);
  vi.stubGlobal("ave", ns);
  const { container } = render(<App />);
  const [other, settings] = await splitIntoTwoTiles(container);
  if (!other || !settings) throw new Error("Expected two panes");
  return { boot, listPending, answer, other, settings, emitOverlayShow, emitOverlayDismiss };
}

describe("onboarding proposals with split-pane Settings", () => {
  it("waits for visible Settings and makes the initial request when its pane is hidden", async () => {
    const { boot, listPending, other, settings } = await mountApp();
    await act(async () => { fireEvent.click(screen.getByTestId("sidebar-settings")); });
    const route = within(settings.element).getByTestId("main-pane-shell");
    expect(route).toHaveAttribute("data-view", "settings");
    await toggleTileMaximized(other);
    expect(route).not.toBeVisible();
    await toggleTileMaximized(other);
    expect(route).toBeVisible();

    await act(async () => { boot.resolve(returning); });
    expect(listPending).not.toHaveBeenCalled();

    await toggleTileMaximized(other);
    expect(route).toBeInTheDocument();
    expect(route).not.toBeVisible();
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
    await toggleTileMaximized(other);
    expect(route).toBeVisible();
    expect(listPending).toHaveBeenCalledOnce();
  });

  it("holds the next host push after acceptance until the Settings pane is hidden", async () => {
    const { boot, listPending, answer, other, settings, emitOverlayShow, emitOverlayDismiss } = await mountApp();
    await act(async () => { boot.resolve(returning); });
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
    const first: OverlayItem = {
      ...nextProposal,
      id: "proposal:example:setup",
      source: { kind: "proposal", pluginId: "example", proposalId: "setup", action: { kind: "settings", path: "appearance" } },
      title: "Configure the extension",
      primaryActionLabel: "Open Settings",
    };
    answer.mockImplementation(async () => {
      emitOverlayShow(nextProposal);
      return { ok: true, pending: [] };
    });
    act(() => emitOverlayShow(first));
    await act(async () => {
      fireEvent.click(within(settings.element).getByRole("button", { name: "Open Settings" }));
    });
    expect(answer).toHaveBeenCalledExactlyOnceWith("example:setup", "accepted", expect.any(String));
    const route = within(settings.element).getByTestId("main-pane-shell");
    expect(route).toBeVisible();
    expect(screen.queryByText(nextProposal.title)).toBeNull();

    await toggleTileMaximized(other);
    expect(route).not.toBeVisible();
    expect(await within(other.element).findByText(nextProposal.title)).toBeVisible();

    await toggleTileMaximized(other);
    expect(route).toBeVisible();
    const later = { ...nextProposal, id: "proposal:example:later", title: "A later proposal" };
    act(() => {
      emitOverlayDismiss(nextProposal.id);
      emitOverlayShow(later);
    });
    expect(screen.queryByText(later.title)).toBeNull();
    await toggleTileMaximized(other);
    expect(await within(other.element).findByText(later.title)).toBeVisible();
  });
});

describe("a first-task proposal's message", () => {
  const SENTENCE = "Set up document search for this folder,\nthen tell me what it covers.";
  const firstTask: OverlayItem = {
    ...nextProposal,
    id: "proposal:example:first-task",
    source: { kind: "proposal", pluginId: "example", proposalId: "first-task", action: { kind: "composer", prompt: `  ${SENTENCE}\n` } },
    primaryActionLabel: "Set it up",
  };

  async function showFirstTask(hasApiKey = true, prompt?: string) {
    const app = await renderApp({ hasApiKey });
    const answer = vi.fn(async () => ({ ok: true as const, pending: [] }));
    Object.assign(app.api.onboarding, { answer });
    const composer = await screen.findByTestId<HTMLTextAreaElement>(TEST_IDS.composerTextarea);
    fireEvent.change(composer, { target: { value: "my own draft" } });
    const card: OverlayItem = prompt === undefined ? firstTask
      : { ...firstTask, source: { kind: "proposal", pluginId: "example", proposalId: "first-task", action: { kind: "composer", prompt } } };
    act(() => app.emitOverlayShow(card));
    const shown = (await screen.findByTestId("overlay-card-send-text")).textContent;
    const press = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: "Set it up" })); });
    return { ...app, answer, composer, shown, press };
  }

  it("sends the shown sentence, keeps the draft, and closes the card once the host took it", async () => {
    const app = await showFirstTask();
    app.api.chatSend.mockImplementation(() => new Promise(() => {}));
    expect(app.shown).toBe(SENTENCE);
    await app.press();
    await app.press();

    expect(app.api.chatSend).toHaveBeenCalledOnce();
    const [text, attachments, origin, , , options] = app.api.chatSend.mock.calls[0] as unknown[];
    expect([text, attachments, origin]).toEqual([app.shown, [], "user-keyboard"]);
    expect(screen.getByTestId("overlay-card-send-text")).toBeVisible();
    expect(app.answer).not.toHaveBeenCalled();

    const { sendRequestId } = options as { sendRequestId: string };
    await act(async () => { app.emitChatStream({ type: "user_message", streamId: 1, text: SENTENCE, sendRequestId }); });
    expect(screen.queryByTestId("overlay-card-send-text")).toBeNull();
    expect(app.answer).toHaveBeenCalledExactlyOnceWith("example:first-task", "accepted", expect.any(String));
    expect(app.composer.value).toBe("my own draft");
  });

  it("spells out hidden characters on the card and sends the sentence unchanged", async () => {
    const prompt = "Index my \u202Enotes\u200B";
    const app = await showFirstTask(true, prompt);
    app.api.chatSend.mockImplementation(() => new Promise(() => {}));
    expect(app.shown).toBe("Index my \u27e8U+202E\u27e9notes\u27e8U+200B\u27e9");
    await app.press();
    expect((app.api.chatSend.mock.calls[0] as unknown[])[0]).toBe(prompt);
  });

  it("joins the queue while an answer runs", async () => {
    const app = await showFirstTask();
    await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });
    await app.press();

    expect(app.api.chatQueueInput).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "add", mode: "steer", text: app.shown }), undefined);
    expect(app.api.chatSend).not.toHaveBeenCalled();
    expect(app.answer).toHaveBeenCalledExactlyOnceWith("example:first-task", "accepted", expect.any(String));
    expect(app.composer.value).toBe("my own draft");
  });

  it.each([
    ["the queue refuses it", async (app: Awaited<ReturnType<typeof showFirstTask>>) => {
      await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });
      app.api.chatQueueInput.mockResolvedValueOnce({ ok: false, error: "queue-full" });
    }],
    ["the host refuses it", async (app: Awaited<ReturnType<typeof showFirstTask>>) => {
      app.api.chatSend.mockResolvedValueOnce({ ok: false, error: "session-mismatch" } as never);
    }],
  ])("keeps the card unanswered when %s", async (_case, refuse) => {
    const app = await showFirstTask();
    await refuse(app);
    await app.press();
    expect(screen.getByTestId("overlay-card-send-text")).toBeVisible();
    expect(app.answer).not.toHaveBeenCalled();
    expect(app.composer.value).toBe("my own draft");
  });

  it("keeps the card and opens provider setup when no model is set", async () => {
    const app = await showFirstTask(false);
    await app.press();
    expect(app.api.chatSend).not.toHaveBeenCalled();
    expect(app.answer).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("main-pane-shell").map(pane => pane.dataset.view)).toContain("settings");
  });
});
