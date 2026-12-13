import "./setup.js";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderApp } from "./render-app.js";
import { MOCK_DEFAULT_SETTINGS } from "./mock-ave-api.js";
import { tourOf } from "./helpers.js";
import { DEFAULT_TOUR_STATE, type TourState } from "../../src/shared/tour-contract.js";


const terminal = { kind: "terminal", tabId: "terminal:abcd1234-1", ordinal: 1, cwd: null, url: null, projectRoot: "/ws" } as const;
const splitLayout = (focusedId: string) => ({
  version: 3, panels: {},
  tree: { kind: "split", axis: "row", children: [{ kind: "leaf", chatGroupId: "main" }, { kind: "leaf", chatGroupId: "group-2" }], sizes: [0.5, 0.5] },
  focusedId, surfaces: { "group-2": terminal }, openSurfaces: [terminal], panelOpenIds: [], thumbnailOpenIds: [], sideTabs: {},
});
const returning = (): { state: TourState } => ({
  state: { ...DEFAULT_TOUR_STATE, scenarios: { "welcome-v1": { completedAt: "2026-12-01T00:00:00.000Z" } } },
});
const guide = () => document.querySelector<HTMLElement>('[data-testid="surface-guide"]');

beforeEach(() => {
  // jsdom lays nothing out; give every element a box so the chrome a guide points at counts as on screen.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, right: 160, bottom: 24, width: 160, height: 24, toJSON: () => ({}),
  } as DOMRect);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("surface guides in the App", () => {
  it("opens the terminal guide on the focused pane's terminal header and records it seen", async () => {
    const store = returning();
    const { container, api } = await renderApp({
      hasApiKey: true, terminal: true, tourStore: store,
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: splitLayout("group-2") } },
    });
    await waitFor(() => expect(guide()?.getAttribute("data-guide-lesson")).toBe("terminal-tab-v1"));
    expect(tourOf(api).claimAutoTip).toHaveBeenCalledExactlyOnceWith("terminal-tab-v1");
    await waitFor(() => expect(store.state.scenarios["terminal-tab-v1"]?.seenAt).toBeDefined());
    const pane = container.querySelector('[data-testid="pane-cell:group-2"]');
    expect(pane?.querySelector('[data-guide-anchor="terminal-access"]')).not.toBeNull();
    expect(pane?.contains(guide())).toBe(false);
  });

  it("leaves a terminal in a pane the user is not working in alone", async () => {
    const { api } = await renderApp({
      hasApiKey: true, terminal: true, tourStore: returning(),
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: splitLayout("main") } },
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(tourOf(api).claimAutoTip).not.toHaveBeenCalled();
    expect(guide()).toBeNull();
  });

  it("opens a guide from Getting Started on its surface even with automatic guides off", async () => {
    const store = returning();
    store.state = { ...store.state, tipsEnabled: false };
    const { api } = await renderApp({
      hasApiKey: true, terminal: true, tourStore: store,
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: splitLayout("group-2") } },
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(guide()).toBeNull();
    await act(async () => { fireEvent.keyDown(window, { key: "/", code: "Slash", shiftKey: true, ...(/Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) }); });
    fireEvent.click(await screen.findByTestId("getting-started:guide-terminal-tab-v1"));
    expect(tourOf(api).start).toHaveBeenCalledWith("terminal-tab-v1");
    await waitFor(() => expect(guide()?.getAttribute("data-guide-lesson")).toBe("terminal-tab-v1"));
    expect(tourOf(api).claimAutoTip).not.toHaveBeenCalled();
    expect(store.state.scenarios["terminal-tab-v1"]).toBeUndefined();
  });
});
