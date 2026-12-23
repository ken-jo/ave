import "./setup.js";
import { afterEach, describe, it, expect, onTestFinished, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { Mock } from "vitest";
import type { StructuredOutputRequest } from "../../src/engine/llm/types.js";
import type { ChatStreamEvent } from "../../src/lib/chat-stream-state.js";
import { renderApp } from "./render-app.js";
import { clickSidebarNavRow, collectTiles, focusTile, required, runComposerSlashAction, splitIntoTwoTiles, tourOf } from "./helpers.js";
import * as mainSurfaceStore from "../../src/ui/renderer/preview/main-surfaces.js";
import { MOCK_DEFAULT_SESSION_ID, MOCK_DEFAULT_SETTINGS } from "./mock-ave-api.js";
import { TEST_IDS, testIdSelector } from "../../src/shared/test-ids.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../src/shared/first-boot-tour.js";
import { DEFAULT_TOUR_STATE, type TourState } from "../../src/shared/tour-contract.js";
import { NO_SHORTCUT_OVERRIDES } from "../../src/shared/shortcuts.js";
import { setShortcutSettings } from "../../src/ui/renderer/hooks/use-shortcuts.js";
import { onToolTabShown } from "../../src/ui/renderer/onboarding/guide-signals.js";
import { deferStopHookRevision } from "../../src/__tests__/support/stop-hook-revision.js";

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
    expect(screen.getByTestId("app-shell")).toHaveAttribute("data-welcome-gate-evaluated-seq", "1");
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

  it.each(["model-picker-connect", "model-quick-picker-more"])("stays behind the settings that %s opens from Welcome's model list", async (button) => {
    const { api, emitTourStart, emitViewActivate } = await renderApp({ settings: {
      ...MOCK_DEFAULT_SETTINGS,
      activeChatModel: { kind: "none", reason: "no-model-selected" },
      llm: { ...MOCK_DEFAULT_SETTINGS.llm, activeChatRuntime: { kind: "subscription", provider: "codex", model: "plan-large" } },
    } });
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => { emitTourStart(FIRST_BOOT_SCENARIO_ID); });
    await act(async () => { fireEvent.click(await screen.findByTestId("welcome-dialog:choose-model")); });
    await screen.findByTestId("model-quick-picker");
    if (button === "model-picker-connect") await act(async () => { fireEvent.click(await screen.findByTestId("model-picker-tab:codex")); });
    await act(async () => { fireEvent.click(await screen.findByTestId(button)); });
    await waitFor(() => expect(document.querySelector('[data-settings-section="llm-providers"]')).not.toBeNull());
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId(TEST_IDS.welcomeDialog)).toBeNull();
    await act(async () => { emitViewActivate("home"); });
    expect(await screen.findByTestId("welcome-dialog:choose-model")).toBeTruthy();
  });

  it.each(["guide shortcut", "Open Getting Started"] as const)("the %s on Welcome's step 2 finishes it first, then opens Getting Started in front with focus in it", async (how) => {
    const { api, emitTourStart } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => { emitTourStart(FIRST_BOOT_SCENARIO_ID); });
    await act(async () => { fireEvent.click(await screen.findByTestId("welcome-dialog:continue")); });
    // Continue put focus on the step heading; the shortcut is pressed from there.
    const heading = required(document.activeElement as HTMLElement | null, "step heading");
    expect(screen.getByTestId(TEST_IDS.welcomeDialog).contains(heading)).toBe(true);
    await act(async () => {
      if (how === "guide shortcut") fireEvent.keyDown(heading, { key: "/", code: "Slash", shiftKey: true, ...primary });
      else fireEvent.click(screen.getByTestId("welcome-dialog:open-getting-started"));
    });
    await waitFor(() => expect(tourOf(api).markComplete).toHaveBeenCalledWith(FIRST_BOOT_SCENARIO_ID));
    await waitFor(() => expect(screen.queryByTestId(TEST_IDS.welcomeDialog)).toBeNull());
    await waitFor(() => expect(guideShown()).toBe(true));
    await waitFor(() => expect(screen.getByTestId("getting-started-tab").contains(document.activeElement)).toBe(true));
  });

  it("a guide shortcut that reaches the window while Welcome is open does not open Getting Started behind it", async () => {
    const { api, emitTourStart } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => { emitTourStart(FIRST_BOOT_SCENARIO_ID); });
    await screen.findByTestId(TEST_IDS.welcomeDialog);
    await pressGuideChord();
    await act(async () => { await Promise.resolve(); });
    expect(guideShown()).toBe(false);
    expect(screen.queryByTestId(TEST_IDS.welcomeDialog)).not.toBeNull();
  });

  it("replays Welcome from Getting Started in front of Settings, which does not hold it back", async () => {
    const { container, api } = await renderApp({ tourStore: { state: { ...DEFAULT_TOUR_STATE, scenarios: { [FIRST_BOOT_SCENARIO_ID]: { completedAt: "2026-01-01T00:00:00.000Z" } } } } });
    await runComposerSlashAction(container, "시작하기", "시작하기 안내 열기");
    await waitFor(() => expect(guideShown()).toBe(true));
    await act(async () => { fireEvent.click(screen.getByTestId("getting-started:replay-welcome")); });
    expect(await screen.findByTestId(TEST_IDS.welcomeDialog)).toBeTruthy();
    expect((api.tour as unknown as { start: Mock }).start).toHaveBeenCalledWith(FIRST_BOOT_SCENARIO_ID);
    expect(tourOf(api).claimAutoTip).not.toHaveBeenCalled();
    expect(tourOf(api).ackShown).not.toHaveBeenCalled();
  });

  it("starts Welcome while Settings stays open in another pane", async () => {
    const { container, api, emitTourStart, emitViewActivate } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    const [first, second] = await splitIntoTwoTiles(container);
    await focusTile(required(first ?? null, "first tile"));
    await act(async () => { emitViewActivate("settings"); });
    await waitFor(() => expect(required(first ?? null, "first tile").element.querySelector("[data-settings-section]")).not.toBeNull());
    await focusTile(required(second ?? null, "second tile"));
    await act(async () => { emitTourStart(FIRST_BOOT_SCENARIO_ID); });
    expect(await screen.findByTestId(TEST_IDS.welcomeDialog)).toBeTruthy();
  });

  it("keeps Welcome aside while the provider settings it opened stay drawn, whichever tile has focus", async () => {
    const { container, api, emitTourStart } = await renderApp({ hasApiKey: false });
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    const [first, second] = (await splitIntoTwoTiles(container)).map((tile) => required(tile ?? null, "tile"));
    await focusTile(required(first ?? null, "first tile"));
    await act(async () => { emitTourStart(FIRST_BOOT_SCENARIO_ID); });
    await act(async () => { fireEvent.click(await screen.findByTestId("welcome-dialog:open-provider-settings")); });
    const providers = await waitFor(() => required(
      required(first ?? null, "first tile").element.querySelector('[data-settings-section="llm-providers"]'), "provider settings"));

    // Moving focus to the other conversation does not leave the provider settings, which are still on screen.
    await focusTile(required(second ?? null, "second tile"));
    await act(async () => { await Promise.resolve(); });
    expect(providers.isConnected).toBe(true);
    expect(screen.queryByTestId(TEST_IDS.welcomeDialog)).toBeNull();

    // Closing them in their own tile is leaving them.
    await act(async () => {
      fireEvent.click(required(required(first ?? null, "first tile").element.querySelector<HTMLElement>('[data-testid="pane-close"]'), "close"));
    });
    expect(await screen.findByTestId(TEST_IDS.welcomeDialog)).toBeTruthy();
  });

  it("opens Getting Started from the command palette", async () => {
    const { container } = await renderApp();
    await runComposerSlashAction(container, "시작하기", "시작하기 안내 열기");
    await waitFor(() => expect(guideShown()).toBe(true));
  });

  it("completes first-reply from a reply the second pane shows, and not from a bare completion frame", async () => {
    const { container, api, emitGroupChatStream } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    const second = required((await splitIntoTwoTiles(container))[1] ?? null, "second tile");
    await act(async () => { emitGroupChatStream(second.chatGroupId, { type: "done", streamId: 40 }); });
    expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
    await act(async () => {
      emitGroupChatStream(second.chatGroupId, { type: "assistant_round", streamId: 41, text: "Hello from the second pane", messageId: "split-reply", stopReason: "end_turn", hasToolCalls: false });
      emitGroupChatStream(second.chatGroupId, { type: "done", streamId: 41, answerSucceeded: { conversationId: MOCK_DEFAULT_SESSION_ID, turnId: "local-stream/41", messageId: "split-reply" } });
    });
    await waitFor(() => expect(second.element.textContent).toContain("Hello from the second pane"));
    await waitFor(() => expect(tourOf(api).completeMilestone).toHaveBeenCalledWith("first-reply"));
  });

  it("credits the visible indexed Stop revision and suggests a reply based on that final answer", async () => {
    const { api, emitChatStream } = await renderApp({
      settings: { ...MOCK_DEFAULT_SETTINGS, features: { suggestedRepliesEnabled: true } },
    });
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    // Suggestions are skipped for a short answer, so the revision is a realistic final answer,
    // still short enough for the echoed suggestion to fit the reply length limit.
    const revisedAnswer = "Revised answer: the build passes with the pinned tools.";
    const hook = deferStopHookRevision(undefined, 0, revisedAnswer);
    const provider = required(hook.loop.provider, "test provider");
    provider.generateStructured = vi.fn(async ({ prompt }: StructuredOutputRequest) => ({
      suggestions: [`Follow up on: ${(JSON.parse(prompt) as { answer: string }).answer}`],
    }));
    const frames: ChatStreamEvent[] = [];
    const running = hook.run((frame) => {
      frames.push(frame);
      emitChatStream(frame);
    }, {
      streamId: 1, conversationId: MOCK_DEFAULT_SESSION_ID, includeSessionId: true, includeAnswerSucceeded: true,
    }, undefined, "Question");
    try {
      await act(async () => { await hook.entered; });
      expect(screen.getByText("Draft answer")).toBeInTheDocument();
      expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
      expect(screen.queryByTestId("suggested-replies-ghost")).toBeNull();
    } finally {
      await act(async () => { hook.release(); await running; });
    }
    expect(screen.getByText(revisedAnswer)).toBeVisible();
    expect(screen.queryByText("Draft answer")).toBeNull();
    await waitFor(() => expect(tourOf(api).completeMilestone.mock.calls.filter(([id]) => id === "first-reply")).toHaveLength(1));
    expect(await screen.findByTestId("suggested-replies-ghost")).toHaveTextContent(`Follow up on: ${revisedAnswer}`);
    const revised = frames.find((frame) => frame.type === "assistant_round" && frame.text === revisedAnswer);
    expect(revised).toMatchObject({ roundIndex: 1, messageId: expect.any(String) });
    expect(frames.find((frame) => frame.type === "done")?.answerSucceeded?.messageId).toBe(revised?.messageId);
    const work = within(screen.getByTestId("work-group"));
    fireEvent.click(work.getByRole("button", { expanded: false }));
    expect(work.getByText("Draft answer")).toBeVisible();
  });

  it("completes first-reply from a final answer that arrives whole, with no text before it", async () => {
    const { container, api, emitChatStream } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => {
      emitChatStream({ type: "assistant_round", streamId: 45, text: "The whole answer at once", messageId: "canonical-reply", stopReason: "end_turn", hasToolCalls: false });
    });
    await waitFor(() => expect(container.textContent).toContain("The whole answer at once"));
    expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
    await act(async () => {
      emitChatStream({ type: "done", streamId: 45, answerSucceeded: { conversationId: MOCK_DEFAULT_SESSION_ID, turnId: "local-stream/45", messageId: "canonical-reply" } });
    });
    await waitFor(() => expect(tourOf(api).completeMilestone).toHaveBeenCalledWith("first-reply"));
  });

  it("holds first-reply while Settings covers the conversation, and credits it when the user returns to it", async () => {
    const { container, api, emitChatStream, emitViewActivate } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => { emitChatStream({ type: "assistant_round", streamId: 46, text: "Answered behind Settings", messageId: "hidden-reply", stopReason: "end_turn", hasToolCalls: false }); });
    await act(async () => { emitViewActivate("settings"); });
    await waitFor(() => expect(document.querySelector("[data-settings-section]")).not.toBeNull());
    await act(async () => { emitChatStream({ type: "done", streamId: 46, answerSucceeded: { conversationId: MOCK_DEFAULT_SESSION_ID, turnId: "local-stream/46", messageId: "hidden-reply" } }); });
    await act(async () => { await Promise.resolve(); });
    expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");

    await act(async () => { emitViewActivate("home"); });
    await waitFor(() => expect(container.textContent).toContain("Answered behind Settings"));
    await waitFor(() => expect(tourOf(api).completeMilestone).toHaveBeenCalledWith("first-reply"));
  });

  it("credits a successful answer the user returns to, even after a later turn behind Settings failed", async () => {
    const { container, api, emitChatStream, emitViewActivate } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => { emitViewActivate("settings"); });
    await waitFor(() => expect(document.querySelector("[data-settings-section]")).not.toBeNull());
    await act(async () => {
      emitChatStream({ type: "assistant_round", streamId: 60, text: "The first answer", messageId: "earlier-reply", stopReason: "end_turn", hasToolCalls: false });
      emitChatStream({ type: "done", streamId: 60, answerSucceeded: { conversationId: MOCK_DEFAULT_SESSION_ID, turnId: "local-stream/60", messageId: "earlier-reply" } });
    });
    await act(async () => {
      emitChatStream({ type: "user_message", streamId: 61, text: "A queued follow-up", hostSubmitted: true, sessionId: MOCK_DEFAULT_SESSION_ID });
      emitChatStream({ type: "error", streamId: 61, error: "boom" });
    });
    await act(async () => { await Promise.resolve(); });
    expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");

    await act(async () => { emitViewActivate("home"); });
    await waitFor(() => expect(container.textContent).toContain("The first answer"));
    await waitFor(() => expect(tourOf(api).completeMilestone).toHaveBeenCalledWith("first-reply"));
  });

  it("does not complete first-reply from an interrupted turn", async () => {
    const { api, emitChatStream } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => {
      emitChatStream({ type: "text_delta", streamId: 50, text: "partial" });
      emitChatStream({ type: "done", streamId: 50, interrupted: true });
    });
    await act(async () => { await Promise.resolve(); });
    expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
  });

  it("does not complete first-reply from a failed turn", async () => {
    const { api, emitChatStream } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => {
      emitChatStream({ type: "text_delta", streamId: 51, text: "partial" });
      emitChatStream({ type: "error", streamId: 51, error: "boom" });
    });
    await act(async () => { await Promise.resolve(); });
    expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
  });

  it("does not complete first-reply from a bare completion with no answer", async () => {
    const { api, emitChatStream } = await renderApp();
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => {
      emitChatStream({ type: "assistant_round", streamId: 52, text: "", stopReason: "end_turn", hasToolCalls: false });
      emitChatStream({ type: "done", streamId: 52 });
    });
    await act(async () => { await Promise.resolve(); });
    expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
  });

  it("draws restored answers without giving them first-reply credit", async () => {
    const { api, container } = await renderApp({
      history: {
        sessionId: MOCK_DEFAULT_SESSION_ID,
        messages: [{ role: "user", content: "Past question" }, { role: "assistant", content: "Past answer" }],
      },
    });
    await waitFor(() => expect(container.textContent).toContain("Past answer"));
    expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
  });
});

describe("Getting Started tool and knowledge milestones from what the panes draw", () => {
  const terminal = { kind: "terminal", tabId: "terminal:abcd1234-1", ordinal: 1, cwd: null, url: null, projectRoot: "/ws" } as const;
  const splitLayout = (focusedId: string, surfaces: Record<string, unknown>, openSurfaces: unknown[]) => ({
    version: 3, panels: {},
    tree: { kind: "split", axis: "row", children: [{ kind: "leaf", chatGroupId: "main" }, { kind: "leaf", chatGroupId: "group-2" }], sizes: [0.5, 0.5] },
    focusedId, surfaces, openSurfaces, panelOpenIds: [], thumbnailOpenIds: [], sideTabs: {},
  });

  it("credits a terminal drawn in a pane that does not have focus", async () => {
    const { container, api } = await renderApp({
      hasApiKey: true, terminal: true,
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: splitLayout("main", { "group-2": terminal }, [terminal]) } },
    });
    await waitFor(() => expect(container.querySelector('[data-testid="pane-cell:group-2"] [data-surface-kind="terminal"]')).not.toBeNull());
    await waitFor(() => expect(tourOf(api).completeMilestone).toHaveBeenCalledWith("first-tool-tab"));
  });

  it("does not credit a tool view whose surface is gone and draws only a placeholder, even once that pane has focus", async () => {
    const useMainSurfaces = mainSurfaceStore.useMainSurfaces;
    let surfaceStore!: ReturnType<typeof useMainSurfaces>;
    vi.spyOn(mainSurfaceStore, "useMainSurfaces").mockImplementation(() => {
      surfaceStore = useMainSurfaces();
      return surfaceStore;
    });
    const { container } = await renderApp({
      hasApiKey: true, terminal: true,
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: splitLayout("main", { "group-2": terminal }, [terminal]) } },
    });
    const cell = () => required(container.querySelector<HTMLElement>('[data-testid="pane-cell:group-2"]'), "second pane cell");
    await waitFor(() => expect(cell().querySelector('[data-surface-kind="terminal"]')).not.toBeNull());
    // The terminal was credited while it was drawn and the controller saves a milestone once, so this listens to what the
    // pane itself announces from here on.
    const announced = vi.fn();
    onTestFinished(onToolTabShown(announced));
    // The surface ends behind the pane's back: the pane still names a terminal view and draws the placeholder for it.
    await act(async () => { surfaceStore.close(terminal.tabId); });
    await waitFor(() => expect(cell().querySelector('[data-testid="surface-pane-gone"]')).not.toBeNull());
    await focusTile(required(collectTiles(container).find((tile) => tile.chatGroupId === "group-2") ?? null, "second tile"));
    await act(async () => { await Promise.resolve(); });
    expect(cell().querySelector('[data-testid="surface-pane-gone"]')).not.toBeNull();
    expect(announced).not.toHaveBeenCalled();
  });

  it("credits the work board from the pane that draws it", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    const second = required((await splitIntoTwoTiles(container))[1] ?? null, "second tile");
    await focusTile(second);
    expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-knowledge-view");
    await act(async () => { await clickSidebarNavRow("features", "toolbar-work-board"); });
    await waitFor(() => expect(second.element.querySelector('[data-testid="main-pane-shell"][data-view="work-board"]')).not.toBeNull());
    await waitFor(() => expect(tourOf(api).completeMilestone).toHaveBeenCalledWith("first-knowledge-view"));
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

it("guided turn never earns reply credit before it actually succeeds", async () => {
  const { api, emitChatStream, container } = await renderApp();
  await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
  await act(async () => {
    emitChatStream({ type: "user_message", streamId: 100, text: "First turn", hostSubmitted: true, sessionId: MOCK_DEFAULT_SESSION_ID });
    emitChatStream({ type: "assistant_round", streamId: 100, text: "Pre-guidance answer", stopReason: "end_turn", hasToolCalls: false, continuesForGuidance: true });
  });
  expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
  await act(async () => {
    emitChatStream({ type: "guidance_injected", streamId: 100, text: "Update the result", roundBoundary: true, steering: true, messageId: "guidance-row" });
    emitChatStream({ type: "error", streamId: 100, error: "Follow-up provider failed" });
  });
  await waitFor(() => expect(container.textContent).toContain("Follow-up provider failed"));
  expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
});

it("terminal interruption after a canonical answer never earns reply credit", async () => {
  const { api, emitChatStream, container } = await renderApp();
  await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
  await act(async () => {
    emitChatStream({ type: "user_message", streamId: 101, text: "First turn", hostSubmitted: true, sessionId: MOCK_DEFAULT_SESSION_ID });
    emitChatStream({ type: "assistant_round", streamId: 101, text: "Committed before interruption", stopReason: "end_turn", hasToolCalls: false });
  });
  expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
  await act(async () => { emitChatStream({ type: "done", streamId: 101, interrupted: true }); });
  await waitFor(() => expect(container.textContent).toContain("Committed before interruption"));
  expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
});

it("a prompt-hook refusal sent as deltas followed by done is not an answer", async () => {
  const { api, emitChatStream, container } = await renderApp();
  await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
  await act(async () => {
    emitChatStream({ type: "user_message", streamId: 102, text: "First turn", hostSubmitted: true, sessionId: MOCK_DEFAULT_SESSION_ID });
    emitChatStream({ type: "text_delta", streamId: 102, text: "Prompt blocked by policy" });
    emitChatStream({ type: "done", streamId: 102 });
  });
  await waitFor(() => expect(container.textContent).toContain("Prompt blocked by policy"));
  expect(tourOf(api).completeMilestone).not.toHaveBeenCalledWith("first-reply");
});
