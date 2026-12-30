// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, onTestFinished, vi } from "vitest";
import { BROWSER_FAVICON_DATA_URL, browserControlFixture } from "../../../../__tests__/support/browser-control-fixture.js";
import type { BrowserTabControlState } from "../../../../shared/browser-surface.js";
import { __resetBrowserTabBridgeForTest, registerBrowserTabHost } from "../../preview/agent-browser-bridge.js";
import { parkPanel, resetConversationPanelsForTest, selectParkedTab } from "../../preview/conversation-panels.js";
import { emitMainLayoutChange } from "../../preview/main-layout-restore.js";
import { registerSideTabsSink } from "../../preview/surface-moves.js";
import {
  forgetWebSurfaceLocation, noteWebSurfaceFavicon, noteWebSurfaceLocation, noteWebSurfaceTitle, setWebSurfaceElement,
} from "../../preview/web-surfaces.js";
import type { AveApi } from "../../types.js";
import { useSidebarItems } from "../use-sidebar-items.js";

const browser = { tabId: "browser:one", kind: "browser" as const, ordinal: 1, url: null, projectRoot: "/work" };
const terminal = { tabId: "terminal:side", kind: "terminal" as const, ordinal: 2, url: null, cwd: null };

it("ignores unrelated surface events and updates only the rows that changed", () => {
  let owner = "alpha";
  const unregister = registerSideTabsSink("group", {
    owner: () => owner, snapshot: () => [{ ...terminal }], adopt: vi.fn(), release: vi.fn(), open: vi.fn(), activate: vi.fn(),
  });
  parkPanel("beta", { tabs: [{ ...terminal, tabId: "parked" }], activeTabId: null, open: false });
  onTestFinished(() => {
    unregister();
    resetConversationPanelsForTest();
    forgetWebSurfaceLocation(browser.tabId);
    setWebSurfaceElement(browser.tabId, null);
  });
  const read = vi.fn(() => useSidebarItems([browser], ["group"], undefined, new Set<string>()));
  const { result } = renderHook(read);
  const initial = result.current.surfaces;
  expect(initial.map(row => row.tabId)).toEqual([browser.tabId, terminal.tabId, "parked"]);
  const count = read.mock.calls.length;
  act(() => {
    emitMainLayoutChange();
    noteWebSurfaceTitle(browser.tabId, "Guest title");
    setWebSurfaceElement(browser.tabId, document.createElement("div"));
    selectParkedTab("parked", true);
  });
  expect(read).toHaveBeenCalledTimes(count);
  act(() => noteWebSurfaceFavicon(browser.tabId, BROWSER_FAVICON_DATA_URL));
  expect(result.current.surfaces[0].faviconDataUrl).toBe(BROWSER_FAVICON_DATA_URL);
  expect(result.current.surfaces[1]).toBe(initial[1]);
  act(() => noteWebSurfaceLocation(browser.tabId, "https://one.example/docs"));
  expect(result.current.surfaces[0].url).toBe("https://one.example/docs");
  owner = "gamma";
  act(() => emitMainLayoutChange());
  expect(result.current.surfaces[1].panelOwner).toBe("gamma");
  expect(result.current.surfaces[2]).toBe(initial[2]);
});

it("ignores layout events with no tool rows and reads the latest parent inputs after a tab appears", () => {
  const folder = { ...browser, tabId: "folder", kind: "folder" as const };
  const read = vi.fn((show: boolean) => useSidebarItems(show ? [browser] : [folder], [], undefined, new Set<string>()));
  const { result, rerender } = renderHook(read, { initialProps: false });
  onTestFinished(() => forgetWebSurfaceLocation(browser.tabId));
  const empty = result.current.surfaces;
  expect(empty).toEqual([]);
  const count = read.mock.calls.length;
  act(() => { for (let n = 0; n < 100; n++) emitMainLayoutChange(); });
  expect(read).toHaveBeenCalledTimes(count);
  rerender(true);
  act(() => noteWebSurfaceLocation(browser.tabId, "https://one.example/new"));
  expect(result.current.surfaces[0].url).toBe("https://one.example/new");
  rerender(false);
  expect(result.current.surfaces).toBe(empty);
});

it("preserves rows on control-only revisions but publishes new titles and owners", async () => {
  const state = browserControlFixture([browser.tabId]);
  let emit: ((state: BrowserTabControlState) => void) | undefined;
  const browserTabs = {
    getState: async () => state,
    onControl: (listener: typeof emit) => { emit = listener; return () => {}; },
    onTabOp: () => () => {},
    getSessionBindings: async () => ({ revision: 1, nativeBrowserTabIds: [], bindings: [] }),
    onSessionBindingsChanged: () => () => {},
  };
  const unregister = registerBrowserTabHost({ browserTabs } as unknown as AveApi,
    { sessionId: () => null, hasTab: () => false, selectTab: vi.fn(), closeTab: vi.fn() });
  onTestFinished(() => { unregister(); __resetBrowserTabBridgeForTest(); });
  const { result, rerender } = renderHook(() => useSidebarItems([browser], [], undefined, new Set<string>()));
  await waitFor(() => expect(result.current.surfaces[0].title).toBe("Fixture page"));
  const first = result.current.surfaces;
  rerender();
  act(() => emit?.(browserControlFixture([browser.tabId], "human-paused", 2)));
  expect(result.current.surfaces).toBe(first);
  const next = browserControlFixture([browser.tabId], "human", 3, "new-owner");
  act(() => emit?.({ ...next, tabs: [{ ...next.tabs[0], title: "New" }] }));
  expect(result.current.surfaces[0]).toMatchObject({ title: "New", sessionId: "new-owner" });
});
