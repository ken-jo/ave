import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WELCOME_TYPING_QUIET_MS, WelcomeDialog, type WelcomeDialogProps } from "../WelcomeDialog.js";
import type { WelcomeRequest } from "../../hooks/use-onboarding-tour-controller.js";
import { ApprovalDock } from "../permissions/ApprovalDock.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../../../components/ui/dialog.js";
import { getOnboardingBlockerCount, registerPendingSurface } from "../../../../components/ui/modal-presence.js";

const auto = (seq: number): WelcomeRequest => ({ seq, kind: "automatic", invoker: null });
const replay = (seq: number, invoker: HTMLElement | null): WelcomeRequest => ({ seq, kind: "replay", invoker });

function setup(overrides: Partial<WelcomeDialogProps> = {}) {
  const props: WelcomeDialogProps = {
    request: null,
    queueHold: { held: () => false, release: vi.fn() },
    workspaceReady: true,
    providerReady: false,
    settingsShown: false,
    settingsViewsDrawn: 0,
    onShown: vi.fn(),
    onOpenProviderSettings: vi.fn(),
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

    update({ settingsShown: true });
    expect(dialog()).toBeNull();
    expect(props.onReturnFromProviderSettings).not.toHaveBeenCalled();

    update({ settingsShown: false, providerReady: true });
    expect(props.onReturnFromProviderSettings).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId("welcome-dialog:continue")).toBeTruthy());
    expect(screen.getByTestId("welcome-dialog:provider-status").getAttribute("data-ready")).toBe("true");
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

  it("holds the accepted start's queue token until its step is on screen, and does not wait behind it", async () => {
    let held = true;
    const release = vi.fn(() => { held = false; });
    const token = registerPendingSurface();
    const { update } = setup({ providerReady: true, queueHold: { held: () => held, release: () => { release(); token(); } } });
    expect(getOnboardingBlockerCount()).toBe(1);
    update({ request: auto(1) });
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(release).toHaveBeenCalled();
    // Only Welcome's own entries are left: the one it holds while wanted, and its dialog.
    expect(getOnboardingBlockerCount()).toBe(2);
  });

  it("never opens during an IME composition and opens once it ends", async () => {
    const composer = document.createElement("textarea");
    document.body.append(composer);
    composer.focus();
    const { update } = setup();
    fireEvent.compositionStart(composer);
    update({ request: auto(1) });
    await act(async () => { await Promise.resolve(); });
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
    await waitFor(() => expect(dialog()).not.toBeNull());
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
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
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
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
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
    await act(async () => { vi.advanceTimersByTime(WELCOME_TYPING_QUIET_MS - 1); });
    expect(dialog()).toBeNull();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(dialog()).not.toBeNull();
  });

  it("rechecks when focus leaves the editor", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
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

  it("a replay is the user's own request: it opens at once even from a busy editor", async () => {
    const composer = focusedEditor();
    const { update } = setup({ workspaceReady: false });
    fireEvent.input(composer, { target: { value: "typing" } });
    update({ request: replay(1, composer) });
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
    fireEvent.click(screen.getByTestId("welcome-dialog:open-getting-started"));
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
