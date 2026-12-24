// @vitest-environment jsdom
import "../../../../test/renderer/setup.js";
import { act, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderApp } from "../../../../test/renderer/render-app.js";
import { windowControlsPlacement } from "../../../shared/shell-geometry.js";
import { renderApproval } from "../components/__tests__/support/render-approval.js";
import { matchesShortcut, shortcutHint } from "../hooks/use-shortcuts.js";
import { useViewHistoryShortcuts } from "../hooks/use-view-history-shortcuts.js";
import type { ApprovalRequest } from "../types.js";

const REQUEST: ApprovalRequest = {
  id: "surface-card", category: "tool", toolName: "terminal_run", source: "builtin", toolCategory: "write", sessionId: "conversation",
  args: { command: "printf ready" }, reason: "Continue the requested task", createdAt: 1, requireExplicit: true,
  userOwnedSurface: "host-terminal", exactRecordAllowed: false, persistentAllowAllowed: false, allowedChoices: ["allow-once", "deny-once"],
};
const COMMAND = { metaKey: true };
const CONTROL = { ctrlKey: true };
const BRACKET = { key: "[", code: "BracketLeft", ...COMMAND };
const ALT_LEFT = { key: "ArrowLeft", code: "ArrowLeft", altKey: true };

describe.each([
  { pair: "a Mac laptop with a Windows computer", platform: "win32", laptop: "Macintosh; Intel Mac OS X 10_15_7",
    ours: COMMAND, theirs: CONTROL, home: "⌘0", palette: "⌘K", accept: "⌘↵", back: BRACKET, notBack: ALT_LEFT },
  { pair: "a Windows laptop with a Mac", platform: "darwin", laptop: "Windows NT 10.0; Win64; x64",
    ours: CONTROL, theirs: COMMAND, home: "Ctrl+0", palette: "Ctrl+K", accept: "Ctrl+↵", back: ALT_LEFT, notBack: BRACKET },
] as const)("the keys of $pair follow the laptop", ({ platform, laptop, ours, theirs, home, palette, accept, back, notBack }) => {
  const own = window.avePlatform;
  beforeEach(() => {
    window.history.replaceState(null, "", "/environment/?aveWindow=remote");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(laptop);
    window.avePlatform = { platform, isDarwin: platform === "darwin", windowControls: windowControlsPlacement(platform) };
    const on = () => () => {};
    vi.stubGlobal("aveWindow", { minimize: vi.fn(), toggleMaximize: vi.fn(), close: vi.fn(), onMaximizedChanged: on, onFullscreenChanged: on });
  });
  afterEach(() => {
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.avePlatform = own;
  });

  it("names and matches a shortcut", () => {
    expect(shortcutHint("app.commandPalette")).toBe(palette);
    const press = { key: "k", code: "KeyK", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    expect(matchesShortcut("app.commandPalette", { ...press, ...ours })).toBe(true);
    expect(matchesShortcut("app.commandPalette", { ...press, ...theirs })).toBe(false);
  });

  it("goes back in the view history", () => {
    const goBack = vi.fn();
    renderHook(() => useViewHistoryShortcuts({ canGoBack: true, canGoForward: false, goBack, goForward: vi.fn() }));
    fireEvent.keyDown(window, notBack);
    expect(goBack).not.toHaveBeenCalled();
    fireEvent.keyDown(window, back);
    expect(goBack).toHaveBeenCalledOnce();
  });

  it("shows the home key in the sidebar and hides the sidebar with the panel key", async () => {
    const { container } = await renderApp({ hasApiKey: true, shellWidth: 1243, canvasWidth: 1000 });
    const sidebar = () => container.querySelector('[data-testid="primary-sidebar"]');
    await waitFor(() => expect(sidebar()?.textContent).toContain(home));
    const press = (keys: object) => act(async () => { fireEvent.keyDown(window, { key: "B", shiftKey: true, ...keys }); });
    await press(theirs);
    expect(sidebar()).not.toBeNull();
    await press(ours);
    await waitFor(() => expect(sidebar()).toBeNull());
  });

  it("confirms an approval with the key that the card shows, and with no other", () => {
    const decide = vi.fn();
    renderApproval(REQUEST, decide);
    const confirm = screen.getByTestId("user-owned-surface-confirm");
    expect(within(confirm).getByTestId("user-owned-surface-accept-keys")).toHaveTextContent(accept);
    confirm.focus();
    for (const keys of [{}, theirs, { ...ours, ...theirs }]) fireEvent.keyDown(confirm, { key: "Enter", ...keys });
    expect(decide).not.toHaveBeenCalled();
    fireEvent.keyDown(confirm, { key: "Enter", ...ours });
    expect(decide).toHaveBeenCalledOnce();
    expect(decide.mock.calls[0]?.[0]).toBe("allow-once");
  });
});
