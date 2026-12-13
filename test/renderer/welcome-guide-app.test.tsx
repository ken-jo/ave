import "./setup.js";
import { afterEach, describe, it, expect } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { Mock } from "vitest";
import { renderApp } from "./render-app.js";
import { focusTile, required, runComposerSlashAction, splitIntoTwoTiles } from "./helpers.js";
import type { MockAveApi } from "./mock-ave-api.js";
import { TEST_IDS, testIdSelector } from "../../src/shared/test-ids.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../src/shared/first-boot-tour.js";
import { DEFAULT_TOUR_STATE, type TourState } from "../../src/shared/tour-contract.js";
import { NO_SHORTCUT_OVERRIDES } from "../../src/shared/shortcuts.js";
import { setShortcutSettings } from "../../src/ui/renderer/hooks/use-shortcuts.js";

type TourMocks = Record<"getState" | "markSeen" | "markComplete" | "dismiss" | "completeMilestone" | "setGuideHidden", Mock>;
/** The mock API types each namespace as one `Mock`; this names the tour calls the suite reads. */
const tourOf = (api: MockAveApi) => api.tour as unknown as TourMocks;
const guideShown = () => document.querySelector('[data-settings-section="getting-started-milestones"]') !== null;
const rail = () => document.querySelector('[data-testid="sidebar-getting-started"]');
const primary = /Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
const pressGuideChord = () => act(async () => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", code: "Slash", shiftKey: true, bubbles: true, cancelable: true, ...primary }));
});

afterEach(() => {
  setShortcutSettings(NO_SHORTCUT_OVERRIDES);
});

// The Welcome and Getting Started units are tested with props fed by hand; this suite drives them through the App.
describe("Welcome and Getting Started in the App", () => {
  it("shows Welcome on the start event, and Skip saves the outcome and opens proposals", async () => {
    // A store with no outcome: the host holds proposals back until Welcome yields.
    const { api, emitTourStart } = await renderApp({ hasApiKey: false, tourStore: { state: DEFAULT_TOUR_STATE } });
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    const listPending = (api.onboarding as unknown as { listPending: Mock }).listPending;
    await act(async () => { await Promise.resolve(); });
    expect(listPending).not.toHaveBeenCalled();

    await act(async () => { emitTourStart(FIRST_BOOT_SCENARIO_ID); });
    const dialog = await screen.findByTestId(TEST_IDS.welcomeDialog);
    expect(tourOf(api).markSeen).toHaveBeenCalledWith(FIRST_BOOT_SCENARIO_ID);

    await act(async () => { fireEvent.click(screen.getByTestId("welcome-dialog:skip")); });
    await waitFor(() => expect(tourOf(api).dismiss).toHaveBeenCalledWith(FIRST_BOOT_SCENARIO_ID));
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
    await waitFor(() => expect(dialog.isConnected).toBe(false));
  });

  it("Go to chat puts the caret in the focused pane's composer, not the first one in the window", async () => {
    const { container, api, emitTourStart } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    const second = required((await splitIntoTwoTiles(container))[1] ?? null, "second tile");
    await focusTile(second);
    await act(async () => { emitTourStart(FIRST_BOOT_SCENARIO_ID); });
    fireEvent.click(await screen.findByTestId("welcome-dialog:continue"));
    await act(async () => { fireEvent.click(screen.getByTestId("welcome-dialog:go-to-chat")); });
    await waitFor(() => expect(tourOf(api).markComplete).toHaveBeenCalledWith(FIRST_BOOT_SCENARIO_ID));
    const secondComposer = second.element.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea));
    expect(secondComposer).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(secondComposer));
  });

  it("returns from provider settings through the app and shows the readiness the app found after it", async () => {
    const { api, emitTourStart, emitViewActivate } = await renderApp({ hasApiKey: false });
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => { emitTourStart(FIRST_BOOT_SCENARIO_ID); });
    expect((await screen.findByTestId("welcome-dialog:provider-status")).getAttribute("data-ready")).toBe("false");
    await act(async () => { fireEvent.click(screen.getByTestId("welcome-dialog:open-provider-settings")); });
    await waitFor(() => expect(screen.queryByTestId(TEST_IDS.welcomeDialog)).toBeNull());
    await waitFor(() => expect(document.querySelector('[data-settings-section="llm-providers"]')).not.toBeNull());

    // The user saved a key while settings was open; the app's probes only answer after they leave it.
    let answer: (value: boolean) => void = () => undefined;
    (api.hasApiKey as Mock).mockImplementation(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    await act(async () => { emitViewActivate("home"); });
    const status = await screen.findByTestId("welcome-dialog:provider-status");
    expect(status.getAttribute("data-ready")).toBe("false");
    (api.hasApiKey as Mock).mockResolvedValue(true);
    await act(async () => { answer(true); });
    await waitFor(() => expect(screen.getByTestId("welcome-dialog:provider-status").getAttribute("data-ready")).toBe("true"));
    expect(screen.getByTestId("welcome-dialog:continue")).toBeTruthy();
  });

  it("opens Getting Started from the command palette", async () => {
    const { container } = await renderApp();
    await runComposerSlashAction(container, "시작하기", "시작하기 안내 열기");
    await waitFor(() => expect(guideShown()).toBe(true));
  });

  it("completes first-reply from a reply shown in the second pane, and not from a bare completion frame", async () => {
    const { container, api, emitGroupChatStream } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    const second = required((await splitIntoTwoTiles(container))[1] ?? null, "second tile");
    await act(async () => { emitGroupChatStream(second.chatGroupId, { type: "done", streamId: 40 }); });
    expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
    await act(async () => {
      emitGroupChatStream(second.chatGroupId, { type: "text_delta", streamId: 41, text: "Hello from the second pane" });
      emitGroupChatStream(second.chatGroupId, { type: "done", streamId: 41 });
    });
    await waitFor(() => expect(tourOf(api).completeMilestone).toHaveBeenCalledWith("first-reply"));
  });

  it("does not complete first-reply from an interrupted or failed turn", async () => {
    const { api, emitChatStream } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => {
      emitChatStream({ type: "text_delta", streamId: 50, text: "partial" });
      emitChatStream({ type: "done", streamId: 50, interrupted: true });
      emitChatStream({ type: "text_delta", streamId: 51, text: "partial" });
      emitChatStream({ type: "error", streamId: 51, error: "boom" });
    });
    expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
  });
});

describe("Getting Started visibility across a reload", () => {
  it("hide, reopen from the guide shortcut, reload, and re-enable, read back from the stored state", async () => {
    const store: { state: TourState } = {
      state: { ...DEFAULT_TOUR_STATE, scenarios: { [FIRST_BOOT_SCENARIO_ID]: { completedAt: "2026-01-01T00:00:00.000Z" } } },
    };
    const first = await renderApp({ tourStore: store });
    await waitFor(() => expect(rail()).not.toBeNull());
    await act(async () => { fireEvent.click(rail() as HTMLElement); });
    await waitFor(() => expect(guideShown()).toBe(true));
    const toggle = () => screen.getByTestId("getting-started:show-in-sidebar");
    await act(async () => { fireEvent.click(toggle()); });
    await waitFor(() => expect(store.state.guideHidden).toBe(true));
    await waitFor(() => expect(rail()).toBeNull());

    // Hidden, the guide is still one chord away; opening it changes nothing that was saved.
    await act(async () => { first.emitViewActivate("home"); });
    await waitFor(() => expect(guideShown()).toBe(false));
    await pressGuideChord();
    await waitFor(() => expect(guideShown()).toBe(true));
    expect(store.state.guideHidden).toBe(true);

    first.unmount();
    cleanup();
    await renderApp({ tourStore: store });
    await waitFor(() => expect(document.querySelector(testIdSelector(TEST_IDS.composerTextarea))).not.toBeNull());
    expect(rail()).toBeNull();
    await pressGuideChord();
    await waitFor(() => expect(guideShown()).toBe(true));
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    await act(async () => { fireEvent.click(toggle()); });
    await waitFor(() => expect(store.state.guideHidden).toBe(false));
    await waitFor(() => expect(rail()).not.toBeNull());
  });

  it("follows a remapped guide chord while the rail is hidden, and a cleared one opens nothing", async () => {
    const store = { state: { ...DEFAULT_TOUR_STATE, guideHidden: true } };
    const { emitViewActivate } = await renderApp({
      tourStore: store,
      settings: { shortcuts: { toggleWindow: null, enabled: false, bindings: { "app.startTour": "CommandOrControl+Shift+G" } } },
    });
    await waitFor(() => expect(document.querySelector(testIdSelector(TEST_IDS.composerTextarea))).not.toBeNull());
    expect(rail()).toBeNull();
    const pressG = () => act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "g", code: "KeyG", shiftKey: true, bubbles: true, cancelable: true, ...primary }));
    });
    await pressGuideChord();
    expect(guideShown()).toBe(false);
    await pressG();
    await waitFor(() => expect(guideShown()).toBe(true));

    await act(async () => { emitViewActivate("home"); });
    await waitFor(() => expect(guideShown()).toBe(false));
    act(() => setShortcutSettings({ ...NO_SHORTCUT_OVERRIDES, bindings: { "app.startTour": "" } }));
    await pressG();
    await pressGuideChord();
    expect(guideShown()).toBe(false);
  });
});
