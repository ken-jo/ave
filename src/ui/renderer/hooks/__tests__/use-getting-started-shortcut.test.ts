import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_SHORTCUT_OVERRIDES } from "../../../../shared/shortcuts.js";
import { setShortcutSettings } from "../use-shortcuts.js";
import { useGettingStartedShortcut } from "../use-getting-started-shortcut.js";

const primary = /Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
function press(init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  window.dispatchEvent(event);
  return event;
}
const defaultChord = { key: "/", code: "Slash", shiftKey: true, ...primary };
const remappedChord = { key: "g", code: "KeyG", shiftKey: true, ...primary };

afterEach(() => {
  setShortcutSettings(NO_SHORTCUT_OVERRIDES);
  document.body.innerHTML = "";
});

describe("useGettingStartedShortcut", () => {
  it("opens Getting Started on the default chord, but not during an IME composition or over a blocking surface", () => {
    const open = vi.fn();
    renderHook(() => useGettingStartedShortcut(open));
    expect(press({ ...defaultChord, isComposing: true }).defaultPrevented).toBe(false);
    const dock = document.createElement("div");
    dock.setAttribute("data-testid", "approval-dock");
    document.body.append(dock);
    expect(press(defaultChord).defaultPrevented).toBe(false);
    dock.remove();
    expect(open).not.toHaveBeenCalled();

    expect(press(defaultChord).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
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
