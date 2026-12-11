// @vitest-environment jsdom
// A pane's work panel belongs to the conversation it shows (owner decision 2026-12-11: "작업패널 소유는 대화입니다.
// 칸을따라가는건 오동작임"): it leaves and comes back with that conversation, and moves with it to another pane.
import { act, cleanup, renderHook } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SavedSurface } from "../../../../shared/main-layout.js";
import { isMovableTabKind } from "../surface-moves.js";
import { useWorkspaceTabs, type WorkspaceTabsStore } from "../workspace-tabs.js";
import { useConversationPanel } from "../use-conversation-panel.js";
import { endConversationPanel, parkedPanelOwner, parkedPanels, removeParkedTab, resetConversationPanelsForTest, selectParkedTab } from "../conversation-panels.js";
import { pendingRestoredSideTabs, resetMainLayoutRestoreForTest, stageRestoredLayout } from "../main-layout-restore.js";
import { getWebSurfaces, setWebSurfaceUrl } from "../web-surfaces.js";
import * as activeSurface from "../active-surface.js";

vi.mock("../active-surface.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../active-surface.js")>();
  return { ...actual, forgetActiveSurface: vi.fn(actual.forgetActiveSurface) };
});

afterEach(() => {
  // Unmount first: an unmounting pane parks its panel.
  cleanup();
  resetMainLayoutRestoreForTest();
  resetConversationPanelsForTest();
  vi.mocked(activeSurface.forgetActiveSurface).mockClear();
});

/** One pane: its tab store, its panel's open state, and the conversation panel rule, the way ChatView wires them. */
function usePane(sessionId: string, chatGroupId: string) {
  const store = useWorkspaceTabs();
  const [open, setOpen] = useState(false);
  const storeRef = useRef<WorkspaceTabsStore>(store);
  storeRef.current = store;
  const owner = useConversationPanel({
    sessionId,
    chatGroupId,
    store,
    contents: () => {
      const { tabs, activeTabId, browserUrlByTab } = storeRef.current;
      const records = tabs.filter((tab) => isMovableTabKind(tab.kind));
      const saved: SavedSurface[] = records.map((tab) => ({ kind: tab.kind as "terminal" | "browser", tabId: tab.id, ordinal: tab.ordinal, cwd: null, url: browserUrlByTab[tab.id] ?? null }));
      return { tabs: saved, records, activeTabId: saved.some((tab) => tab.tabId === activeTabId) ? activeTabId : null, otherTabCount: tabs.length - records.length };
    },
    panelOpen: open,
    setPanelOpen: setOpen,
  });
  return { store, open, setOpen, owner };
}

const ids = (pane: { current: ReturnType<typeof usePane> }) => pane.current.store.tabs.map((tab) => tab.id);

function only<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

function openPanelWithTerminalAndPage(pane: { current: ReturnType<typeof usePane> }): { terminal: string; page: string } {
  act(() => { pane.current.setOpen(true); });
  act(() => { pane.current.store.addTab("terminal"); });
  let page = "";
  act(() => { page = only(pane.current.store.openBrowserTab("https://example.com/b")); });
  // The page's guest is live in the window's web-surface layer.
  act(() => { setWebSurfaceUrl(page, "https://example.com/b"); });
  const terminal = only(pane.current.store.tabs.find((tab) => tab.kind === "terminal")).id;
  return { terminal, page };
}

async function settleGuests(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

describe("a conversation's work panel", () => {
  it("leaves the pane when the pane switches to another conversation, and the page's guest stays loaded", async () => {
    const pane = renderHook(({ sessionId }) => usePane(sessionId, "main"), { initialProps: { sessionId: "conv-b" } });
    const { terminal, page } = openPanelWithTerminalAndPage(pane.result);
    expect(pane.result.current.owner()).toBe("conv-b");

    pane.rerender({ sessionId: "conv-a" });
    expect(ids(pane.result)).toEqual([]);
    expect(pane.result.current.open).toBe(false);
    expect(pane.result.current.owner()).toBe("conv-a");
    expect(parkedPanels().get("conv-b")?.tabs.map((tab) => tab.tabId)).toEqual([terminal, page]);
    expect(parkedPanelOwner(terminal)).toBe("conv-b");
    await settleGuests();
    expect(getWebSurfaces().some((surface) => surface.tabId === page)).toBe(true);
    // Leaving is a move, not a close: nothing forgets the tabs.
    expect(activeSurface.forgetActiveSurface).not.toHaveBeenCalled();
  });

  it("comes back whole when the pane returns to its conversation: the same tabs, selection and open panel", async () => {
    const pane = renderHook(({ sessionId }) => usePane(sessionId, "main"), { initialProps: { sessionId: "conv-b" } });
    const { terminal, page } = openPanelWithTerminalAndPage(pane.result);
    act(() => { pane.result.current.store.setActiveTabId(terminal); });

    pane.rerender({ sessionId: "conv-a" });
    // A's own panel: opened here and left with A.
    act(() => { pane.result.current.setOpen(true); });
    act(() => { pane.result.current.store.addTab("terminal"); });
    const aTerminal = only(ids(pane.result)[0]);
    act(() => { pane.result.current.setOpen(false); });

    pane.rerender({ sessionId: "conv-b" });
    expect(ids(pane.result)).toEqual([terminal, page]);
    expect(pane.result.current.store.activeTabId).toBe(terminal);
    expect(pane.result.current.store.browserUrlByTab[page]).toBe("https://example.com/b");
    expect(pane.result.current.open).toBe(true);
    expect(parkedPanels().has("conv-b")).toBe(false);
    expect(parkedPanels().get("conv-a")?.tabs.map((tab) => tab.tabId)).toEqual([aTerminal]);
    expect(parkedPanels().get("conv-a")?.open).toBe(false);

    pane.rerender({ sessionId: "conv-a" });
    expect(ids(pane.result)).toEqual([aTerminal]);
    expect(pane.result.current.open).toBe(false);
    await settleGuests();
    expect(getWebSurfaces().some((surface) => surface.tabId === page)).toBe(true);
    expect(activeSurface.forgetActiveSurface).not.toHaveBeenCalled();
  });

  it("keeps a pane's own files and launchers with the pane, and its panel open for them", () => {
    const pane = renderHook(({ sessionId }) => usePane(sessionId, "main"), { initialProps: { sessionId: "conv-b" } });
    openPanelWithTerminalAndPage(pane.result);
    act(() => { pane.result.current.store.ensureContainerTab("file-browser"); });
    pane.rerender({ sessionId: "conv-a" });
    expect(pane.result.current.store.tabs.map((tab) => tab.kind)).toEqual(["file-browser"]);
    expect(pane.result.current.open).toBe(true);
  });

  it("goes with its conversation to another pane, as the same tabs", () => {
    const first = renderHook(({ sessionId }) => usePane(sessionId, "main"), { initialProps: { sessionId: "conv-b" } });
    const second = renderHook(({ sessionId }) => usePane(sessionId, "group-2"), { initialProps: { sessionId: "conv-c" } });
    const { terminal, page } = openPanelWithTerminalAndPage(first.result);

    // The first pane moves on to A; the second pane opens B.
    first.rerender({ sessionId: "conv-a" });
    second.rerender({ sessionId: "conv-b" });
    expect(ids(first.result)).toEqual([]);
    expect(ids(second.result)).toEqual([terminal, page]);
    expect(second.result.current.open).toBe(true);
    expect(parkedPanels().size).toBe(0);
    expect(activeSurface.forgetActiveSurface).not.toHaveBeenCalled();
  });

  it("is parked when its pane closes, and a pane that shows the conversation later takes it", async () => {
    const first = renderHook(({ sessionId }) => usePane(sessionId, "group-2"), { initialProps: { sessionId: "conv-b" } });
    const { terminal, page } = openPanelWithTerminalAndPage(first.result);
    first.unmount();
    expect(parkedPanels().get("conv-b")?.tabs.map((tab) => tab.tabId)).toEqual([terminal, page]);
    await settleGuests();
    expect(getWebSurfaces().some((surface) => surface.tabId === page)).toBe(true);
    const other = renderHook(() => usePane("conv-b", "main"));
    expect(ids(other.result)).toEqual([terminal, page]);
  });

  it("opens back on the tab a sidebar click chose, and an agent's select changes only the selection", () => {
    const pane = renderHook(({ sessionId }) => usePane(sessionId, "main"), { initialProps: { sessionId: "conv-b" } });
    const { terminal, page } = openPanelWithTerminalAndPage(pane.result);
    act(() => { pane.result.current.setOpen(false); });
    pane.rerender({ sessionId: "conv-a" });
    expect(selectParkedTab(terminal, false)).toBe(true);
    expect(parkedPanels().get("conv-b")).toMatchObject({ activeTabId: terminal, open: false });
    expect(selectParkedTab(page, true)).toBe(true);
    pane.rerender({ sessionId: "conv-b" });
    expect(pane.result.current.store.activeTabId).toBe(page);
    expect(pane.result.current.open).toBe(true);
    expect(selectParkedTab("terminal:nobody-1", true)).toBe(false);
  });

  it("closes with a deleted conversation: its parked tabs now, and any its pane parks for it later", () => {
    const close = vi.fn();
    const first = renderHook(({ sessionId }) => usePane(sessionId, "main"), { initialProps: { sessionId: "conv-b" } });
    const { terminal, page } = openPanelWithTerminalAndPage(first.result);
    first.rerender({ sessionId: "conv-a" });
    endConversationPanel("conv-b", close);
    expect(close.mock.calls.map(([tab]) => (tab as SavedSurface).tabId)).toEqual([terminal, page]);
    expect(parkedPanels().has("conv-b")).toBe(false);

    // A conversation deleted while a pane still shows it: the pane's switch away closes its panel.
    close.mockClear();
    act(() => { first.result.current.store.addTab("terminal"); });
    const aTerminal = only(ids(first.result)[0]);
    endConversationPanel("conv-a", close);
    first.rerender({ sessionId: "conv-new" });
    expect(close.mock.calls.map(([tab]) => (tab as SavedSurface).tabId)).toEqual([aTerminal]);
    expect(parkedPanels().has("conv-a")).toBe(false);
  });

  it("lets a parked tab be closed on its own", () => {
    const pane = renderHook(({ sessionId }) => usePane(sessionId, "main"), { initialProps: { sessionId: "conv-b" } });
    const { terminal, page } = openPanelWithTerminalAndPage(pane.result);
    pane.rerender({ sessionId: "conv-a" });
    expect(removeParkedTab(page)?.tabId).toBe(page);
    expect(parkedPanels().get("conv-b")?.tabs.map((tab) => tab.tabId)).toEqual([terminal]);
    expect(removeParkedTab(terminal)?.tabId).toBe(terminal);
    expect(parkedPanels().has("conv-b")).toBe(false);
  });
});

describe("restoring work panels", () => {
  const terminal: SavedSurface = { kind: "terminal", tabId: "terminal:0000000a-11", ordinal: 1, cwd: "/work", url: null };
  const page: SavedSurface = { kind: "browser", tabId: "browser:0000000a-12", ordinal: 1, cwd: null, url: "https://example.com/" };

  it("gives a restored panel to the pane that shows its conversation, wherever that pane is", () => {
    stageRestoredLayout({ panels: { "conv-b": [terminal, page] }, sideTabs: {}, terminals: [terminal] });
    const showingA = renderHook(() => usePane("conv-a", "main"));
    expect(ids(showingA.result)).toEqual([]);
    const showingB = renderHook(() => usePane("conv-b", "group-2"));
    expect(ids(showingB.result)).toEqual([terminal.tabId, page.tabId]);
    expect(showingB.result.current.store.browserUrlByTab[page.tabId]).toBe(page.url);
  });

  it("migrates a version 2 pane's side tabs to the conversation that pane shows, and keeps them while it shows none", () => {
    stageRestoredLayout({ panels: {}, sideTabs: { main: [terminal], "group-2": [page] }, terminals: [terminal] });
    const main = renderHook(({ sessionId }) => usePane(sessionId, "main"), { initialProps: { sessionId: "conv-a" } });
    expect(ids(main.result)).toEqual([terminal.tabId]);
    // group-2 has not shown a conversation yet: its tabs wait, and are saved back as they were.
    const waiting = renderHook(({ sessionId }) => usePane(sessionId, "group-2"), { initialProps: { sessionId: "" } });
    expect(ids(waiting.result)).toEqual([]);
    expect(pendingRestoredSideTabs()).toEqual({ "group-2": [page] });
    waiting.rerender({ sessionId: "conv-c" });
    expect(ids(waiting.result)).toEqual([page.tabId]);
    expect(pendingRestoredSideTabs()).toEqual({});
    // Once given to A, the tabs are A's: they leave the main pane with A.
    main.rerender({ sessionId: "conv-d" });
    expect(parkedPanels().get("conv-a")?.tabs.map((tab) => tab.tabId)).toEqual([terminal.tabId]);
  });
});
