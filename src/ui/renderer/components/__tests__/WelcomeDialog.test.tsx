import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WELCOME_TYPING_QUIET_MS, WelcomeDialog, type WelcomeDialogProps } from "../WelcomeDialog.js";
import { t } from "../../../../i18n/runtime.js";
import { __resetShortcutsForTest, setShortcutSettings } from "../../hooks/use-shortcuts.js";
import { NO_SHORTCUT_OVERRIDES } from "../../../../shared/shortcuts.js";
import type { WelcomeRequest } from "../../hooks/use-onboarding-tour-controller.js";
import { ApprovalDock } from "../permissions/ApprovalDock.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../../../components/ui/dialog.js";
import {
  OnboardingSurfaceVisibilityContext,
  countOnboardingBlockers,
  getOnboardingBlockerCount,
  registerPendingSurface,
  useOnboardingBlocker,
} from "../../../../components/ui/modal-presence.js";

const auto = (seq: number, releaseHold: () => void = () => undefined): WelcomeRequest =>
  ({ seq, kind: "automatic", invoker: null, releaseHold });
const replay = (seq: number, invoker: HTMLElement | null): WelcomeRequest =>
  ({ seq, kind: "replay", invoker, releaseHold: () => undefined });

/** A pane's Settings view as it registers in the onboarding registry: under its pane's key, and only while drawn. */
function SettingsView({ paneKey }: { paneKey: string }) {
  useOnboardingBlocker(true, "settings", paneKey);
  return null;
}

function DecisionInOtherPane() {
  useOnboardingBlocker(true, "decision");
  return null;
}

function setup(overrides: Partial<WelcomeDialogProps> = {}) {
  const props: WelcomeDialogProps = {
    request: null,
    workspaceReady: true,
    providerReady: false,
    modelMissing: false,
    modelChosen: false,
    onOpenModelPicker: vi.fn(() => "model-picker:chat-a"),
    onShown: vi.fn(),
    onOpenProviderSettings: vi.fn(() => "settings:pane-a"),
    onReturnFromProviderSettings: vi.fn(),
    onSettle: vi.fn(async () => true),
    onCloseForNow: vi.fn(),
    onGoToChat: vi.fn(),
    onFocusComposer: vi.fn(),
    onOpenGettingStarted: vi.fn(),
    ...overrides,
  };
  const view = render(<WelcomeDialog {...props} />);
  const update = (next: Partial<WelcomeDialogProps>) => {
    Object.assign(props, next);
    view.rerender(<WelcomeDialog {...props} />);
  };
  return { props, update };
}

const dialog = () => screen.queryByTestId("welcome-dialog");
const primary = /Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };

/** Presses the default guide chord on an element inside Welcome and says whether the key travelled on to the window. */
function pressGuideChordIn(target: HTMLElement): { reachedWindow: boolean } {
  const seen = { reachedWindow: false };
  const listener = () => { seen.reachedWindow = true; };
  window.addEventListener("keydown", listener);
  try {
    fireEvent.keyDown(target, { key: "/", code: "Slash", shiftKey: true, ...primary });
  } finally {
    window.removeEventListener("keydown", listener);
  }
  return seen;
}

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  __resetShortcutsForTest();
  document.body.innerHTML = "";
});

describe("WelcomeDialog", () => {
  it("stays closed until a start event asks for it, then records that it was shown once", async () => {
    const { props, update } = setup();
    expect(dialog()).toBeNull();

    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(screen.getByTestId("welcome-dialog:step-label").textContent).toContain("1");
    expect(props.onShown).toHaveBeenCalledTimes(1);

    update({ providerReady: null });
    expect(props.onShown).toHaveBeenCalledTimes(1);
  });

  it("offers provider settings while chat is not ready, then rechecks and returns when the user leaves settings", async () => {
    const { props, update } = setup();
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(screen.queryByTestId("welcome-dialog:continue")).toBeNull();
    expect(screen.getByTestId("welcome-dialog:skip")).toBeTruthy();

    fireEvent.click(screen.getByTestId("welcome-dialog:open-provider-settings"));
    expect(props.onOpenProviderSettings).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(props.onSettle).not.toHaveBeenCalled();

    const providerPane = render(<SettingsView paneKey="settings:pane-a" />);
    // Settings shown and then closed in another pane is not the user leaving the provider settings.
    const otherPane = render(<SettingsView paneKey="settings:pane-b" />);
    await act(async () => { otherPane.unmount(); });
    expect(dialog()).toBeNull();
    expect(props.onReturnFromProviderSettings).not.toHaveBeenCalled();

    update({ providerReady: true });
    await act(async () => { providerPane.unmount(); });
    expect(props.onReturnFromProviderSettings).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId("welcome-dialog:continue")).toBeTruthy());
    expect(screen.getByTestId("welcome-dialog:provider-status").getAttribute("data-ready")).toBe("true");
  });

  it("asks for a model instead of a key once a provider is connected, and waits while the picker is open", async () => {
    const { props, update } = setup({ modelMissing: true, providerReady: false });
    update({ request: auto(1) });
    const status = screen.getByTestId("welcome-dialog:provider-status");
    expect(status.textContent).toBe(t("welcomeDialog.modelMissing"));
    expect(status.getAttribute("data-ready")).toBe("false");
    expect(screen.queryByTestId("welcome-dialog:open-provider-settings")).toBeNull();

    fireEvent.click(screen.getByTestId("welcome-dialog:choose-model"));
    expect(props.onOpenModelPicker).toHaveBeenCalledTimes(1);
    expect(props.onOpenProviderSettings).not.toHaveBeenCalled();
    const picker = render(<SettingsView paneKey="model-picker:chat-a" />);
    expect(dialog()).toBeNull();

    update({ modelMissing: false, providerReady: true });
    await act(async () => { picker.unmount(); });
    await waitFor(() => expect(screen.getByTestId("welcome-dialog:continue")).toBeTruthy());
  });

  it.each([
    ["comes back when there is still no model", false],
    ["finishes without coming back once a model was chosen there", true],
  ])("stays away while the settings opened from the picker are drawn, then %s", async (_what, modelChosen) => {
    const { props, update } = setup({ modelMissing: true });
    update({ request: auto(1) });
    fireEvent.click(screen.getByTestId("welcome-dialog:choose-model"));
    const picker = render(<SettingsView paneKey="model-picker:chat-a" />);
    const follow = vi.mocked(props.onOpenModelPicker).mock.calls[0]?.[0] ?? (() => undefined);
    await act(async () => { follow("settings:pane-a"); picker.unmount(); });
    expect(dialog()).toBeNull();
    const settings = render(<SettingsView paneKey="settings:pane-a" />);
    expect(dialog()).toBeNull();
    expect(props.onReturnFromProviderSettings).not.toHaveBeenCalled();

    if (modelChosen) update({ modelMissing: false, modelChosen: true });
    await act(async () => { settings.unmount(); });
    expect(props.onReturnFromProviderSettings).toHaveBeenCalledTimes(1);
    if (modelChosen) {
      expect(dialog()).toBeNull();
      expect(props.onSettle).toHaveBeenCalledExactlyOnceWith("complete");
      expect(getOnboardingBlockerCount()).toBe(0);
    } else {
      expect(screen.getByTestId("welcome-dialog:choose-model")).toBeTruthy();
      expect(props.onSettle).not.toHaveBeenCalled();
    }
  });

  it("does not call a connected provider without a model ready", () => {
    const { update } = setup({ modelMissing: true, providerReady: true });
    update({ request: auto(1) });
    expect(screen.queryByTestId("welcome-dialog:continue")).toBeNull();
    expect(screen.getByTestId("welcome-dialog:choose-model")).toBeTruthy();
  });

  it("honors an explicit replay while the provider settings pane remains open", async () => {
    const { props, update } = setup();
    update({ request: auto(1) });
    fireEvent.click(screen.getByTestId("welcome-dialog:open-provider-settings"));
    render(<SettingsView paneKey="settings:pane-a" />);
    expect(dialog()).toBeNull();

    update({ request: replay(2, null) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(props.onShown).toHaveBeenCalledTimes(2);
  });

  it("continues to step 2 when ready and finishes with Go to chat, saving a completion before handing focus to the composer", async () => {
    const { props, update } = setup({ providerReady: true });
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.click(screen.getByTestId("welcome-dialog:continue"));
    expect(screen.getByTestId("welcome-dialog:step-label").textContent).toContain("2");

    fireEvent.click(screen.getByTestId("welcome-dialog:go-to-chat"));
    await waitFor(() => expect(props.onGoToChat).toHaveBeenCalledTimes(1));
    expect(props.onSettle).toHaveBeenCalledWith("complete");
    expect(props.onOpenGettingStarted).not.toHaveBeenCalled();
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it("opens Getting Started from step 2 as a completion", async () => {
    const { props, update } = setup({ providerReady: true });
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.click(screen.getByTestId("welcome-dialog:continue"));
    fireEvent.click(screen.getByTestId("welcome-dialog:open-getting-started"));
    await waitFor(() => expect(props.onOpenGettingStarted).toHaveBeenCalledTimes(1));
    expect(props.onSettle).toHaveBeenCalledWith("complete");
  });

  it("the guide shortcut shown on step 2 finishes Welcome the same way Open Getting Started does", async () => {
    const { props, update } = setup({ providerReady: true });
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.click(screen.getByTestId("welcome-dialog:continue"));
    const chord = pressGuideChordIn(screen.getByTestId("welcome-dialog"));
    // Welcome owns the chord while it is open: nothing behind it sees the key.
    expect(chord.reachedWindow).toBe(false);
    await waitFor(() => expect(props.onOpenGettingStarted).toHaveBeenCalledTimes(1));
    expect(props.onSettle).toHaveBeenCalledWith("complete");
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it("keeps Welcome open with Close for now when the guide shortcut's save fails, and opens nothing behind it", async () => {
    const { props, update } = setup({ providerReady: true, onSettle: vi.fn(async () => false) });
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.click(screen.getByTestId("welcome-dialog:continue"));
    pressGuideChordIn(screen.getByTestId("welcome-dialog"));
    expect(await screen.findByTestId("welcome-dialog:close-for-now")).toBeTruthy();
    expect(props.onOpenGettingStarted).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
  });

  it("does not act on the guide shortcut on step 1, where it is not offered", async () => {
    const { props, update } = setup({ providerReady: true });
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    const chord = pressGuideChordIn(screen.getByTestId("welcome-dialog"));
    expect(chord.reachedWindow).toBe(false);
    await act(async () => { await Promise.resolve(); });
    expect(props.onSettle).not.toHaveBeenCalled();
    expect(props.onOpenGettingStarted).not.toHaveBeenCalled();
  });

  it("moves focus to the step 2 heading after Continue, so a second Enter does not finish Welcome", async () => {
    const { props, update } = setup({ providerReady: true });
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    const cont = screen.getByTestId("welcome-dialog:continue");
    cont.focus();
    fireEvent.click(cont);
    const heading = screen.getByRole("heading", { name: /.+/ });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    // The focused heading is the one that names the dialog, now with step 2's title.
    expect(screen.getByRole("dialog").getAttribute("aria-labelledby")).toBe(heading.id);
    expect(screen.getByTestId("welcome-dialog").getAttribute("data-step")).toBe("2");
    expect(props.onSettle).not.toHaveBeenCalled();
  });

  it("skips with Skip or Escape and saves a dismissal; an outside press does not skip", async () => {
    const { props, update } = setup();
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.pointerDown(document.body);
    expect(props.onSettle).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByTestId("welcome-dialog"), { key: "Escape" });
    await waitFor(() => expect(props.onSettle).toHaveBeenCalledWith("dismiss"));
    await waitFor(() => expect(dialog()).toBeNull());

    update({ request: auto(2) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.click(screen.getByTestId("welcome-dialog:skip"));
    await waitFor(() => expect(props.onSettle).toHaveBeenCalledTimes(2));
    expect(props.onSettle).toHaveBeenLastCalledWith("dismiss");
  });

  it("keeps Welcome open after a failed save, moves focus to Close for now, and closes without an outcome", async () => {
    const onSettle = vi.fn(async () => false);
    const { props, update } = setup({ onSettle });
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.click(screen.getByTestId("welcome-dialog:skip"));
    const closeForNow = await screen.findByTestId("welcome-dialog:close-for-now");
    expect(screen.getByRole("alert").textContent).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(closeForNow));
    expect(dialog()).not.toBeNull();

    fireEvent.click(closeForNow);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(props.onSettle).toHaveBeenCalledTimes(1);
    expect(props.onCloseForNow).toHaveBeenCalledTimes(1);
  });

  it("replays at step 1 after a finish, and keeps the current step when asked again while showing", async () => {
    const { update } = setup({ providerReady: true });
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.click(screen.getByTestId("welcome-dialog:continue"));
    update({ request: auto(2) });
    expect(screen.getByTestId("welcome-dialog:step-label").textContent).toContain("2");

    fireEvent.click(screen.getByTestId("welcome-dialog:go-to-chat"));
    await waitFor(() => expect(dialog()).toBeNull());
    update({ request: auto(3) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(screen.getByTestId("welcome-dialog:step-label").textContent).toContain("1");
  });

  it("waits behind an approval card and resumes at the same step when another modal closes", async () => {
    const dock = render(<ApprovalDock conversationLabel="Conversation" onDecide={vi.fn()} queue={[{
      id: "approval", category: "tool", toolName: "read_file", toolCategory: "read", args: {},
      reason: "Review the file operation", createdAt: Date.now(), requireExplicit: false,
    }]} />);
    const { props, update } = setup({ providerReady: true });
    update({ request: auto(1) });
    await act(async () => { await Promise.resolve(); });
    expect(dialog()).toBeNull();
    expect(props.onShown).not.toHaveBeenCalled();

    await act(async () => { dock.unmount(); });
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.click(screen.getByTestId("welcome-dialog:continue"));

    const modal = render(<Dialog open><DialogContent>
      <DialogTitle>Other</DialogTitle><DialogDescription>Another decision.</DialogDescription>
    </DialogContent></Dialog>);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(props.onSettle).not.toHaveBeenCalled();

    await act(async () => { modal.unmount(); });
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(screen.getByTestId("welcome-dialog:step-label").textContent).toContain("2");
  });

  it("releases a start's token once it takes the start, and does not wait behind it", async () => {
    const token = registerPendingSurface("welcome-pending");
    const release = vi.fn(token);
    const { update } = setup({ providerReady: true });
    expect(getOnboardingBlockerCount()).toBe(1);
    update({ request: auto(1, release) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(release).toHaveBeenCalled();
    // Only Welcome's own entries are left: the one it holds while wanted, and its dialog.
    expect(countOnboardingBlockers([])).toBe(2);
    expect(countOnboardingBlockers(["welcome", "welcome-pending"])).toBe(0);
  });

  it("takes a start that arrives while it is stepped aside, releasing that start's token at once", async () => {
    const { update } = setup({ providerReady: true });
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    const modal = render(<Dialog open><DialogContent>
      <DialogTitle>Other</DialogTitle><DialogDescription>Another decision.</DialogDescription>
    </DialogContent></Dialog>);
    await waitFor(() => expect(dialog()).toBeNull());

    const release = vi.fn(registerPendingSurface("welcome-pending"));
    update({ request: auto(2, release) });
    expect(release).toHaveBeenCalledOnce();
    // Welcome's own entry while wanted, and the other dialog.
    expect(getOnboardingBlockerCount()).toBe(2);
    await act(async () => { modal.unmount(); });
    await waitFor(() => expect(dialog()).not.toBeNull());
  });

  it("opens past an approval kept in a hidden pane", async () => {
    render(
      <OnboardingSurfaceVisibilityContext.Provider value={false}>
        <div style={{ display: "none" }}>
          <ApprovalDock conversationLabel="Work Board" onDecide={vi.fn()} queue={[{
            id: "approval", category: "tool", toolName: "read_file", toolCategory: "read", args: {},
            reason: "Review the file operation", createdAt: Date.now(), requireExplicit: false,
          }]} />
        </div>
      </OnboardingSurfaceVisibilityContext.Provider>,
    );
    const { update } = setup({ providerReady: true });
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
  });

  it("never opens during an IME composition and opens once it ends", async () => {
    const composer = document.createElement("textarea");
    document.body.append(composer);
    composer.focus();
    const onGateEvaluated = vi.fn();
    const { update } = setup({ onGateEvaluated });
    fireEvent.compositionStart(composer);
    update({ request: auto(1) });
    await waitFor(() => expect(onGateEvaluated).toHaveBeenCalledWith(1));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(composer);

    fireEvent.compositionEnd(composer);
    await waitFor(() => expect(dialog()).not.toBeNull(), { timeout: WELCOME_TYPING_QUIET_MS + 1000 });
  });

  it("does not intercept composer keys: Enter, arrows and digits reach the textarea untouched", async () => {
    const composer = document.createElement("textarea");
    document.body.append(composer);
    const { update } = setup({ providerReady: true });
    const keys = ["Enter", "ArrowRight", "ArrowLeft", "1", "2"];
    const typed = () => keys.map((key) => fireEvent.keyDown(composer, { key }));
    // fireEvent returns false when a handler called preventDefault.
    expect(typed().every(Boolean)).toBe(true);

    update({ request: auto(1) });
    // The keys were typing, so the automatic Welcome waits out the quiet period first.
    await waitFor(() => expect(dialog()).not.toBeNull(), { timeout: WELCOME_TYPING_QUIET_MS + 1000 });
    fireEvent.click(screen.getByTestId("welcome-dialog:skip"));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(typed().every(Boolean)).toBe(true);
  });

  it("names and describes the dialog by Radix's own paired ids on both steps", async () => {
    const { update } = setup({ providerReady: true });
    update({ request: auto(1) });
    const content = await screen.findByRole("dialog");
    const describedBy = () => (content.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    const text = (id: string) => document.getElementById(id)?.textContent ?? "";
    expect(describedBy()).toHaveLength(1);
    const firstName = text(content.getAttribute("aria-labelledby") ?? "");
    const firstDescription = text(describedBy()[0] ?? "");
    expect(firstName).not.toBe("");
    expect(firstDescription).not.toBe("");

    fireEvent.click(screen.getByTestId("welcome-dialog:continue"));
    expect(describedBy()).toHaveLength(1);
    expect(text(content.getAttribute("aria-labelledby") ?? "")).not.toBe(firstName);
    expect(text(describedBy()[0] ?? "")).not.toBe(firstDescription);
    expect(text(describedBy()[0] ?? "")).not.toBe("");
  });

  it("updates the mounted guide shortcut hint when its key is cleared and restored", async () => {
    setup({ request: auto(1), providerReady: true });
    fireEvent.click(await screen.findByTestId("welcome-dialog:continue"));
    const hint = () => screen.queryByTestId("welcome-dialog:guide-shortcut-hint");
    expect(hint()).not.toBeNull();

    act(() => setShortcutSettings({ ...NO_SHORTCUT_OVERRIDES, bindings: { "app.startTour": "" } }));
    expect(hint()).toBeNull();
    expect(screen.getByTestId("welcome-dialog:open-getting-started").hasAttribute("disabled")).toBe(false);

    act(() => setShortcutSettings(NO_SHORTCUT_OVERRIDES));
    expect(hint()).not.toBeNull();
    expect(screen.getByTestId("welcome-dialog:step-label").textContent).toContain("2");
  });

  it("shows the guide shortcut, not a replay shortcut, on step 2", async () => {
    const { update } = setup({ providerReady: true });
    update({ request: auto(1) });
    fireEvent.click(await screen.findByTestId("welcome-dialog:continue"));
    expect(screen.queryByTestId("welcome-dialog:replay-hint")).toBeNull();
    expect(screen.getByTestId("welcome-dialog:guide-shortcut-hint").textContent).toMatch(/시작하기 안내/);
  });
});

describe("WelcomeDialog automatic start and the user's editor", () => {
  function focusedEditor() {
    const composer = document.createElement("textarea");
    document.body.append(composer);
    composer.focus();
    return composer;
  }

  it("waits for the restored workspace before an automatic Welcome appears", async () => {
    const { props, update } = setup({ workspaceReady: false });
    update({ request: auto(1) });
    await act(async () => { await Promise.resolve(); });
    expect(dialog()).toBeNull();
    update({ workspaceReady: true });
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(props.onShown).toHaveBeenCalledTimes(1);
  });

  it("does not take the caret while the user is typing when the delayed boot start lands, and opens once the editor is quiet", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const composer = focusedEditor();
    const { props, update } = setup();
    fireEvent.input(composer, { target: { value: "hel" } });
    update({ request: auto(1) });
    await act(async () => { await Promise.resolve(); });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(composer);

    // Still typing: the wait starts again from the newest keystroke.
    await act(async () => { vi.advanceTimersByTime(WELCOME_TYPING_QUIET_MS - 200); });
    fireEvent.keyDown(composer, { key: "l" });
    fireEvent.input(composer, { target: { value: "hell" } });
    await act(async () => { vi.advanceTimersByTime(WELCOME_TYPING_QUIET_MS - 200); });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(composer);
    expect(props.onShown).not.toHaveBeenCalled();

    await act(async () => { vi.advanceTimersByTime(400); });
    expect(dialog()).not.toBeNull();
    expect(props.onShown).toHaveBeenCalledTimes(1);
  });

  it("waits out the quiet period after an IME commit before it appears", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const composer = focusedEditor();
    const { update } = setup();
    fireEvent.compositionStart(composer);
    update({ request: auto(1) });
    await act(async () => { await Promise.resolve(); });
    expect(dialog()).toBeNull();

    fireEvent.compositionEnd(composer);
    await act(async () => { await Promise.resolve(); });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(composer);
    await act(async () => { vi.advanceTimersByTime(1_499); });
    expect(dialog()).toBeNull();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(dialog()).not.toBeNull();
  });

  it("rechecks when focus leaves the editor", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const composer = focusedEditor();
    const button = document.createElement("button");
    document.body.append(button);
    const { update } = setup();
    fireEvent.input(composer, { target: { value: "x" } });
    update({ request: auto(1) });
    await act(async () => { await Promise.resolve(); });
    expect(dialog()).toBeNull();
    await act(async () => { button.focus(); });
    expect(dialog()).not.toBeNull();
  });

  it("releases a composition without an end event on focusout", () => {
    const composer = focusedEditor();
    const button = document.createElement("button");
    document.body.append(button);
    const { update } = setup();
    fireEvent.compositionStart(composer);
    update({ request: auto(1) });
    expect(dialog()).toBeNull();
    act(() => button.focus());
    expect(dialog()).not.toBeNull();
  });

  it("releases an abandoned composition after a bounded idle retry", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const composer = focusedEditor();
    const { update } = setup();
    fireEvent.compositionStart(composer);
    update({ request: auto(1) });
    expect(dialog()).toBeNull();
    act(() => vi.advanceTimersByTime(WELCOME_TYPING_QUIET_MS));
    expect(dialog()).toBeNull();
    act(() => vi.advanceTimersByTime(20_000));
    expect(dialog()).not.toBeNull();
  });

  it("clears an abandoned composition when the window blurs", () => {
    const composer = focusedEditor();
    const { update } = setup();
    fireEvent.compositionStart(composer);
    update({ request: auto(1) });
    expect(dialog()).toBeNull();
    fireEvent.blur(window);
    expect(dialog()).not.toBeNull();
  });

  it("clears abandoned composition on visibility change and waits for a visible document", () => {
    const composer = focusedEditor();
    const { props, update } = setup();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      fireEvent.compositionStart(composer);
      update({ request: auto(1) });
      fireEvent(document, new Event("visibilitychange"));
      expect(dialog()).toBeNull();
      expect(props.onShown).not.toHaveBeenCalled();
      visibility.mockReturnValue("visible");
      fireEvent(document, new Event("visibilitychange"));
      expect(dialog()).not.toBeNull();
      expect(props.onShown).toHaveBeenCalledOnce();
    } finally {
      visibility.mockRestore();
    }
  });

  it("a replay is the user's own request: it opens at once even from a busy editor", async () => {
    const composer = focusedEditor();
    const { props, update } = setup({ workspaceReady: false });
    fireEvent.input(composer, { target: { value: "typing" } });
    fireEvent.compositionStart(composer);
    update({ request: replay(1, composer) });
    expect(dialog()).toBeNull();
    expect(props.onShown).not.toHaveBeenCalled();
    update({ workspaceReady: true });
    await waitFor(() => expect(dialog()).not.toBeNull());
  });
});

describe("WelcomeDialog focus return", () => {
  const replayButton = () => {
    const button = document.createElement("button");
    button.textContent = "Show the welcome again";
    document.body.append(button);
    button.focus();
    return button;
  };

  function holdWelcomeExit() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const getComputedStyle = window.getComputedStyle;
    // The DOM emulator returns a style snapshot. Presence needs the live animation name.
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
      const style = getComputedStyle(element, pseudo);
      if (element.getAttribute("data-testid") === "welcome-dialog") {
        Object.defineProperty(style, "animationName", {
          get: () => element.getAttribute("data-state") === "closed" ? "welcome-exit" : "none",
        });
      }
      return style;
    });
  }

  async function beginWelcomeExit(content: HTMLElement) {
    await act(async () => { fireEvent.keyDown(content, { key: "Escape" }); });
    expect(dialog()).toBe(content);
    expect(content.getAttribute("data-state")).toBe("closed");
  }

  async function finishWelcomeExit(content: HTMLElement) {
    const event = new Event("animationend", { bubbles: true });
    Object.defineProperty(event, "animationName", { value: "welcome-exit" });
    fireEvent(content, event);
    expect(dialog()).toBeNull();
    await act(async () => { vi.runOnlyPendingTimers(); });
  }

  it.each(["another control", "another modal"])("leaves focus with %s selected during the exit", async (destination) => {
    holdWelcomeExit();
    const invoker = replayButton();
    const composer = document.createElement("textarea");
    document.body.append(composer);
    const { update } = setup({ onFocusComposer: () => composer.focus() });
    update({ request: replay(1, invoker) });
    act(() => { vi.runOnlyPendingTimers(); });
    const content = screen.getByTestId("welcome-dialog");
    await beginWelcomeExit(content);

    const focusIn = vi.fn();
    // The second modal's trap would reclaim focus after each attempted restoration.
    const other = destination === "another modal"
      ? render(<Dialog open><DialogContent>
          <DialogTitle>Decision</DialogTitle>
          <DialogDescription>Another decision.</DialogDescription>
          <button type="button" onFocus={focusIn}>Other action</button>
        </DialogContent></Dialog>)
      : render(<button type="button" onFocus={focusIn}>Other action</button>);
    act(() => { vi.runOnlyPendingTimers(); });
    const action = other.getByText("Other action");
    act(() => action.focus());
    expect(document.activeElement).toBe(action);
    expect(focusIn).toHaveBeenCalledTimes(1);

    await finishWelcomeExit(content);
    expect(document.activeElement).toBe(action);
    expect(focusIn).toHaveBeenCalledTimes(1);
  });

  it.each(["composer", "body"])("leaves focus on the %s after reopening during the exit and going to chat", async (destination) => {
    holdWelcomeExit();
    const invoker = replayButton();
    const composer = document.createElement("textarea");
    document.body.append(composer);
    const { update } = setup({
      providerReady: true,
      onGoToChat: () => { setTimeout(() => composer.focus(), 0); },
    });
    update({ request: replay(1, invoker) });
    act(() => { vi.runOnlyPendingTimers(); });
    const content = screen.getByTestId("welcome-dialog");
    await beginWelcomeExit(content);

    act(() => invoker.focus());
    update({ request: replay(2, invoker) });
    expect(dialog()).toBe(content);
    expect(content.getAttribute("data-welcome-request")).toBe("2");
    fireEvent.click(screen.getByTestId("welcome-dialog:continue"));
    await act(async () => { fireEvent.click(screen.getByTestId("welcome-dialog:go-to-chat")); });
    expect(content.getAttribute("data-state")).toBe("closed");
    act(() => { vi.runOnlyPendingTimers(); });
    expect(document.activeElement).toBe(composer);
    if (destination === "body") {
      // Even if the composer loses focus, the previous opening has no return left to perform.
      act(() => composer.blur());
      expect(document.activeElement).toBe(document.body);
    }

    await finishWelcomeExit(content);
    expect(document.activeElement).toBe(destination === "composer" ? composer : document.body);
  });

  it.each([
    ["Skip", () => fireEvent.click(screen.getByTestId("welcome-dialog:skip"))],
    ["Escape", () => fireEvent.keyDown(screen.getByTestId("welcome-dialog"), { key: "Escape" })],
  ])("gives focus back to the replay control after %s", async (_label, close) => {
    const invoker = replayButton();
    const { props, update } = setup();
    update({ request: replay(1, invoker) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    await waitFor(() => expect(document.activeElement).not.toBe(invoker));
    close();
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(invoker));
    expect(props.onFocusComposer).not.toHaveBeenCalled();
  });

  it("gives focus back to the replay control after finishing into Getting Started, through a step change", async () => {
    const invoker = replayButton();
    const { props, update } = setup({ providerReady: true });
    update({ request: replay(1, invoker) });
    fireEvent.click(await screen.findByTestId("welcome-dialog:continue"));
    // Let a frame run before React commits the close, while the dialog still holds focus.
    await act(async () => {
      fireEvent.click(screen.getByTestId("welcome-dialog:open-getting-started"));
      await Promise.resolve();
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    await waitFor(() => expect(props.onOpenGettingStarted).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.activeElement).toBe(invoker));
  });

  it("hands Go to chat to the focused pane's composer instead of returning focus", async () => {
    const invoker = replayButton();
    const { props, update } = setup({ providerReady: true });
    update({ request: replay(1, invoker) });
    fireEvent.click(await screen.findByTestId("welcome-dialog:continue"));
    fireEvent.click(screen.getByTestId("welcome-dialog:go-to-chat"));
    await waitFor(() => expect(props.onGoToChat).toHaveBeenCalledTimes(1));
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
    expect(document.activeElement).not.toBe(invoker);
  });

  it("falls back to the composer when the control focus came from is gone", async () => {
    const invoker = replayButton();
    const { props, update } = setup();
    update({ request: replay(1, invoker) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    invoker.remove();
    fireEvent.click(screen.getByTestId("welcome-dialog:skip"));
    await waitFor(() => expect(props.onFocusComposer).toHaveBeenCalledTimes(1));
  });
});

it("a second automatic start behind a decision still waits for the user's ongoing typing", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const composer = document.createElement("textarea");
  document.body.append(composer);
  const { props, update } = setup();
  update({ request: auto(1) });
  expect(dialog()).not.toBeNull();
  await act(async () => { fireEvent.click(screen.getByTestId("welcome-dialog:skip")); });
  expect(dialog()).toBeNull();
  const decision = render(<DecisionInOtherPane />);
  composer.focus();
  fireEvent.input(composer, { target: { value: "Typing" } });
  update({ request: auto(2) });
  expect(dialog()).toBeNull();
  expect(props.onShown).toHaveBeenCalledTimes(1);
  fireEvent.input(composer, { target: { value: "Typing more" } });
  await act(async () => { decision.unmount(); });
  expect(dialog()).toBeNull();
  expect(props.onShown).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(WELCOME_TYPING_QUIET_MS));
  expect(dialog()).not.toBeNull();
  expect(props.onShown).toHaveBeenCalledTimes(2);
});
