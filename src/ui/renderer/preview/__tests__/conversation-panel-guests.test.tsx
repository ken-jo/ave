// @vitest-environment jsdom
// A parked page keeps its guest when a pane takes the panel back (owner decision 2026-12-11: the same webview, never
// recreated). These run outside `act`, as the app does: a store publishes its live pages after commit, and the web-surface
// layer reconciles in a microtask, so a handoff must stay live in between.
import { useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SavedSurface } from "../../../../shared/main-layout.js";
import { isMovableTabKind } from "../surface-moves.js";
import { useWorkspaceTabs, type WorkspaceTabsStore } from "../workspace-tabs.js";
import { useMainSurfaces, type MainSurfacesStore } from "../main-surfaces.js";
import { useConversationPanel } from "../use-conversation-panel.js";
import { parkedPanelOwner, resetConversationPanelsForTest, selectParkedTab } from "../conversation-panels.js";
import { getWebSurfaces, setWebSurfaceUrl, subscribeWebSurfaceRetirement } from "../web-surfaces.js";

interface PaneHandle { store: WorkspaceTabsStore; setOpen: (open: boolean) => void; setSession: (sessionId: string) => void }

function Pane({ initialSession, onReady }: { initialSession: string; onReady: (pane: PaneHandle) => void }) {
  const [sessionId, setSession] = useState(initialSession);
  const store = useWorkspaceTabs();
  const [open, setOpen] = useState(false);
  const storeRef = useRef<WorkspaceTabsStore>(store);
  storeRef.current = store;
  useConversationPanel({
    sessionId,
    chatGroupId: undefined,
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
  useEffect(() => { onReady({ store, setOpen, setSession }); reportCommit(); });
  return null;
}

// Every Pane and Stores render reports its commit, so waits follow React's own events instead of a fixed sleep that a
// stalled worker outlasts.
let commits = 0;
const commitWaiters: Array<() => void> = [];
function reportCommit(): void {
  commits += 1;
  for (const resolve of commitWaiters.splice(0)) resolve();
}
const nextCommit = () => new Promise<void>((resolve) => { commitWaiters.push(resolve); });
// One macrotask, then the scheduler's immediates that were queued ahead of it. Limit: a commit-less chain of 0 ms
// macrotasks is covered only up to about three hops, and a timer chain that never commits is not covered at all,
// where the old 30 ms sleep covered both.
const nextTurn = () => new Promise<void>((resolve) => { setTimeout(() => setImmediate(resolve), 0); });
/**
 * Waits until React and the web-surface layer have nothing left queued: two event-loop turns pass with no new commit.
 * A render queued by an action runs in the first turn and its effects in the next, so a cascade keeps the wait going.
 * Counting commits instead of awaiting one keeps an action that rightly commits nothing from hanging.
 */
async function settle(): Promise<void> {
  let seen = commits;
  let quiet = 0;
  while (quiet < 2) {
    await nextTurn();
    if (commits === seen) quiet += 1;
    else { seen = commits; quiet = 0; }
  }
}
const live = (tabId: string) => getWebSurfaces().some((surface) => surface.tabId === tabId);

let previousActEnvironment: boolean | undefined;
const roots: Root[] = [];
const retired: string[] = [];
let stopRetirement: () => void = () => {};

beforeEach(() => {
  commits = 0;
  commitWaiters.length = 0;
  const scope = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  previousActEnvironment = scope.IS_REACT_ACT_ENVIRONMENT;
  scope.IS_REACT_ACT_ENVIRONMENT = false;
  retired.length = 0;
  stopRetirement = subscribeWebSurfaceRetirement((tabId) => retired.push(tabId));
});

afterEach(async () => {
  stopRetirement();
  for (const root of roots.splice(0)) root.unmount();
  await settle();
  resetConversationPanelsForTest();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

/** A root whose render errors reject `failed`, so a mount that throws fails with its own error instead of hanging. */
function createReportingRoot(name: string): { root: Root; failed: Promise<never> } {
  let fail!: (error: unknown) => void;
  const failed = new Promise<never>((_resolve, reject) => { fail = reject; });
  failed.catch(() => {});
  const root = createRoot(document.createElement("div"), {
    onUncaughtError: (error) => fail(new Error(`${name} did not mount`, { cause: error })),
  });
  return { root, failed };
}

async function mountPane(initialSession: string): Promise<{ current: PaneHandle }> {
  const handle = { current: null as PaneHandle | null };
  const { root, failed } = createReportingRoot("pane");
  roots.push(root);
  const mounted = nextCommit();
  root.render(<Pane initialSession={initialSession} onReady={(pane) => { handle.current = pane; }} />);
  await Promise.race([mounted, failed]);
  await settle();
  return handle as { current: PaneHandle };
}

async function openPage(pane: { current: PaneHandle }, url: string): Promise<string> {
  pane.current.setOpen(true);
  await settle();
  const page = pane.current.store.openBrowserTab(url);
  if (!page) throw new Error("no page");
  await settle();
  setWebSurfaceUrl(page, url);
  await settle();
  expect(live(page)).toBe(true);
  return page;
}

describe("a parked page's guest, outside act", () => {
  it("survives B → A → B in one pane", async () => {
    const pane = await mountPane("conv-b");
    const page = await openPage(pane, "https://example.com/b");
    pane.current.setSession("conv-a");
    await settle();
    expect(parkedPanelOwner(page)).toBe("conv-b");
    pane.current.setSession("conv-b");
    await settle();
    expect(pane.current.store.tabs.map((tab) => tab.id)).toContain(page);
    expect(retired).toEqual([]);
    expect(live(page)).toBe(true);
  });

  it("survives a switch to a conversation that brings back its own parked page", async () => {
    const pane = await mountPane("conv-a");
    const pageA = await openPage(pane, "https://example.com/a");
    pane.current.setSession("conv-b");
    await settle();
    const pageB = await openPage(pane, "https://example.com/b");
    pane.current.setSession("conv-a");
    await settle();
    expect(pane.current.store.tabs.map((tab) => tab.id)).toEqual([pageA]);
    expect(parkedPanelOwner(pageB)).toBe("conv-b");
    expect(retired).toEqual([]);
    expect(live(pageA)).toBe(true);
    expect(live(pageB)).toBe(true);
  });

  it("survives a sidebar click that opens the parked page's conversation in another pane", async () => {
    const first = await mountPane("conv-b");
    const page = await openPage(first, "https://example.com/b");
    first.current.setSession("conv-a");
    await settle();
    const second = await mountPane("conv-c");
    // The sidebar click selects the parked tab, then shows its conversation in the focused pane.
    expect(selectParkedTab(page, true)).toBe(true);
    second.current.setSession("conv-b");
    await settle();
    expect(second.current.store.tabs.map((tab) => tab.id)).toEqual([page]);
    expect(second.current.store.activeTabId).toBe(page);
    expect(retired).toEqual([]);
    expect(live(page)).toBe(true);
  });
});

function Stores({ onReady }: { onReady: (stores: { side: WorkspaceTabsStore; main: MainSurfacesStore }) => void }) {
  const side = useWorkspaceTabs();
  const main = useMainSurfaces();
  useEffect(() => { onReady({ side, main }); reportCommit(); });
  return null;
}

describe("a page handed in and out again before a commit, outside act", () => {
  async function mountStores(): Promise<{ side: WorkspaceTabsStore; main: MainSurfacesStore }> {
    type StoreHandles = { side: WorkspaceTabsStore; main: MainSurfacesStore };
    const stores = { current: null as StoreHandles | null };
    const { root, failed } = createReportingRoot("stores");
    roots.push(root);
    const mounted = nextCommit();
    root.render(<Stores onReady={(each) => { stores.current = each; }} />);
    await Promise.race([mounted, failed]);
    await settle();
    return stores.current as StoreHandles;
  }

  it("is not kept live by a side store that adopted and released it in one tick", async () => {
    const { side } = await mountStores();
    const page = "browser:0000beef-1";
    setWebSurfaceUrl(page, "https://example.com/x");
    side.adoptTab({ id: page, kind: "browser", ordinal: 7 }, "https://example.com/x");
    side.releaseTab(page);
    await settle();
    expect(retired).toEqual([page]);
    expect(live(page)).toBe(false);
  });

  it("is not kept live by a side store that adopted and closed it in one tick", async () => {
    const { side } = await mountStores();
    const page = "browser:0000beef-3";
    setWebSurfaceUrl(page, "https://example.com/z");
    side.adoptTab({ id: page, kind: "browser", ordinal: 8 }, "https://example.com/z");
    side.closeTab(page);
    await settle();
    expect(retired).toEqual([page]);
    expect(live(page)).toBe(false);
  });

  it("is not kept live by a side store that adopted it and closed its blank page in one tick", async () => {
    const { side } = await mountStores();
    const page = "browser:0000beef-4";
    setWebSurfaceUrl(page, "https://example.com/w");
    side.adoptTab({ id: page, kind: "browser", ordinal: 9 }, "https://example.com/w");
    side.closeContainerTab("browser");
    await settle();
    expect(retired).toEqual([page]);
    expect(live(page)).toBe(false);
  });

  it("is not kept live by the main store that adopted and closed it in one tick", async () => {
    const { main } = await mountStores();
    const page = "browser:0000beef-2";
    setWebSurfaceUrl(page, "https://example.com/y");
    main.adopt({ tabId: page, kind: "browser", ordinal: 9, url: "https://example.com/y", cwd: null, projectRoot: "/p" });
    main.close(page);
    await settle();
    expect(retired).toEqual([page]);
    expect(live(page)).toBe(false);
  });
});
