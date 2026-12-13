import { cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_SHORTCUT_OVERRIDES } from "../../../../shared/shortcuts.js";
import { setShortcutSettings } from "../use-shortcuts.js";
import { useGettingStartedShortcut } from "../use-getting-started-shortcut.js";
import { ApprovalDock } from "../../components/permissions/ApprovalDock.js";
import { OnboardingSurfaceVisibilityContext, useOnboardingBlocker } from "../../../../components/ui/modal-presence.js";

const primary = /Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
function press(init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  window.dispatchEvent(event);
  return event;
}
const defaultChord = { key: "/", code: "Slash", shiftKey: true, ...primary };
const remappedChord = { key: "g", code: "KeyG", shiftKey: true, ...primary };

/** A real approval card, as a conversation or the Work Board draws it. */
function approvalDock() {
  return <ApprovalDock conversationLabel="Work Board" onDecide={vi.fn()} queue={[{
    id: "approval", category: "tool", toolName: "read_file", toolCategory: "read", args: {},
    reason: "Review the file operation", createdAt: Date.now(), requireExplicit: false,
  }]} />;
}

/** A drawn Settings view registers as Settings, which the chord opens over rather than waits behind. */
function SettingsView() {
  useOnboardingBlocker(true, "settings");
  return null;
}

afterEach(() => {
  setShortcutSettings(NO_SHORTCUT_OVERRIDES);
  cleanup();
});

describe("useGettingStartedShortcut", () => {
  it("opens Getting Started on the default chord, but not during an IME composition or over a drawn approval", () => {
    const open = vi.fn();
    renderHook(() => useGettingStartedShortcut(open));
    expect(press({ ...defaultChord, isComposing: true }).defaultPrevented).toBe(false);
    const dock = render(approvalDock());
    expect(press(defaultChord).defaultPrevented).toBe(false);
    dock.unmount();
    expect(open).not.toHaveBeenCalled();

    expect(press(defaultChord).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("opens Getting Started past an approval kept in a hidden pane, and over a drawn Settings view", () => {
    const open = vi.fn();
    renderHook(() => useGettingStartedShortcut(open));
    // A Work Board approval left in a tile the split tree hides (maximized away): mounted, drawn nowhere.
    const hiddenPane = render(
      <OnboardingSurfaceVisibilityContext.Provider value={false}>
        <div data-hidden="true" style={{ display: "none" }}>{approvalDock()}</div>
      </OnboardingSurfaceVisibilityContext.Provider>,
    );
    const settings = render(<SettingsView />);
    expect(press(defaultChord).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    hiddenPane.unmount();
    settings.unmount();
  });

  it("follows a remapped binding and goes quiet when the binding is cleared", () => {
    const open = vi.fn();
    renderHook(() => useGettingStartedShortcut(open));
    setShortcutSettings({ ...NO_SHORTCUT_OVERRIDES, bindings: { "app.startTour": "CommandOrControl+Shift+G" } });
    press(defaultChord);
    expect(open).not.toHaveBeenCalled();
    press(remappedChord);
    expect(open).toHaveBeenCalledTimes(1);

    setShortcutSettings({ ...NO_SHORTCUT_OVERRIDES, bindings: { "app.startTour": "" } });
    press(defaultChord);
    press(remappedChord);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
