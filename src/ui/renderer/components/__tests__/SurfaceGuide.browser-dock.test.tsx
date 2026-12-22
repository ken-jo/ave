// @vitest-environment jsdom
import { setContainerWidths } from "../../../../../test/renderer/setup.js";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserTabControlState } from "../../../../shared/browser-surface.js";
import { DEFAULT_TOUR_STATE } from "../../../../shared/tour-contract.js";
import { SIDE_PANEL_MIN_WIDTH } from "../../../../shared/side-panel.js";
import { browserControlFixture } from "../../../../__tests__/support/browser-control-fixture.js";
import { registerOpenModal } from "../../../../components/ui/modal-presence.js";
import { nativeSurfaceFixture } from "../../../../__tests__/support/native-browser-surface.js";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { GuideCue } from "../../onboarding/GuideCue.js";
import { guideAnchor } from "../../onboarding/surface-guides.js";
import { ApprovalSurfaceProvider } from "../../hooks/use-approval.js";
import { useWorkspaceTabs, type WorkspaceTabsStore } from "../../preview/workspace-tabs.js";
import { __resetBrowserTabBridgeForTest, registerBrowserTabHost } from "../../preview/agent-browser-bridge.js";
import { setNativeBrowserTabIds } from "../../preview/web-surfaces.js";
import type { AveApi } from "../../types.js";
import { BrowserSurfaceTools } from "../BrowserSurfaceTools.js";
import { ChatSidePanel } from "../ChatSidePanel.js";
import { SurfaceGuideHost, type SurfaceGuideHostProps } from "../SurfaceGuide.js";
import { WebSurfaceLayer } from "../WebSurfaceLayer.js";
import { makeMockAveNamespace } from "../../../../../test/renderer/mock-ave-api.js";
import { approvalSurfaceStub, autoTipControls, emptyToolActivity, flushOnboardingWork as flush, openSurfaceGuide as card } from "../../../../../test/renderer/helpers.js";

const DOCK_HEIGHT = 172;

/** jsdom draws nothing: every element gets a box (the dock a taller one) unless it sits in a hidden subtree. */
function stubLayout() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const hidden = this.closest("[hidden]") !== null;
    const height = hidden ? 0 : this.hasAttribute("data-guide-dock") ? DOCK_HEIGHT : 24;
    const width = hidden ? 0 : 320;
    return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height, toJSON: () => ({}) } as DOMRect;
  });
}

/** The host lists the tabs as the user's own: no owner and no action. */
function userTabs(tabIds: string[], revision: number): BrowserTabControlState {
  const state = browserControlFixture(tabIds, "human", revision);
  return { ...state, tabs: state.tabs.map((tab) => ({ ...tab, lease: null, owner: null })) };
}

let emitControl: (state: BrowserTabControlState) => void = () => undefined;
let unregister: (() => void) | undefined;

/** Browser tools with their Library toggle, and the host's control state for the window's tabs. */
function makeApi({ workspace = true }: { workspace?: boolean } = {}): AveApi {
  const native = nativeSurfaceFixture();
  const api = {
    openExternalUrl: vi.fn(async () => ({ ok: true })),
    getSettings: vi.fn(async () => ({}) as never),
    updateSettings: vi.fn(async () => ({ ok: true }) as never),
    setActiveSurface: vi.fn(async () => ({ ok: true as const })),
    ...(workspace ? { browserWorkspace: {
      onPageShortcut: () => () => undefined, onFindResult: () => () => undefined, onChanged: () => () => undefined,
      onAttachBlocked: () => () => undefined,
      getState: async () => ({ ok: false, error: "operation-failed" }),
    } } : {}),
    browserTabs: {
      ...native.api,
      bindTab: vi.fn(async () => ({ ok: true as const })),
      pause: vi.fn(async () => ({ ok: true as const })),
      resume: vi.fn(async () => ({ ok: true as const })),
      stop: vi.fn(async () => ({ ok: true as const })),
      getState: vi.fn(async () => ({ revision: 0, tabs: [] })),
      onTabOp: vi.fn(() => () => undefined),
      onControl: (handler: (state: BrowserTabControlState) => void) => {
        emitControl = handler;
        return () => undefined;
      },
    },
  } as unknown as AveApi;
  unregister = registerBrowserTabHost(api, { sessionId: () => "fixture-session", hasTab: () => true, selectTab: vi.fn(), closeTab: vi.fn() });
  return api;
}

/** A browser pane as the main pane lays it out: address row, tools, then the page. */
function BrowserPane({ api, tabId = "tab-0", backgroundTab = false, dock = true, agentOpened = false }: {
  api: AveApi; tabId?: string; backgroundTab?: boolean; dock?: boolean; agentOpened?: boolean;
}) {
  return (
    <div className="flex flex-col" data-testid="pane">
      <GuideCue lesson="browser-tab-v1" shown surfaceKey={tabId} />
      {backgroundTab ? (
        <div hidden data-testid="background-tab">
          <BrowserSurfaceTools api={api} tabId="background-tab" onOpenUrl={vi.fn()} />
        </div>
      ) : null}
      <form {...guideAnchor("browser-address")} />
      {dock
        ? <BrowserSurfaceTools api={api} tabId={tabId} agentOpened={agentOpened} onOpenUrl={vi.fn()} />
        : <div data-testid="browser-control-toolbar" {...guideAnchor("browser-tools")} />}
      <div data-testid="page" />
    </div>
  );
}

/** The real side panel, as App mounts it, with its tab store handed out. */
function SidePanel({ api, onStore }: { api: AveApi; onStore: (store: WorkspaceTabsStore) => void }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const workspaceTabs = useWorkspaceTabs();
  onStore(workspaceTabs);
  return (
    <ApprovalSurfaceProvider value={approvalSurfaceStub()}>
      <ChatSidePanel api={api} sessionId="s1" targets={[]} files={[]} selectedId={selectedId} onSelect={setSelectedId}
        workspaceTabs={workspaceTabs} subAgentSpawns={[]} width={SIDE_PANEL_MIN_WIDTH} onWidthChange={vi.fn()}
        onWidthCommit={vi.fn()} onClose={vi.fn()} activity={emptyToolActivity()} />
      <WebSurfaceLayer api={api} />
    </ApprovalSurfaceProvider>
  );
}

function setup(children: ReactNode, overrides: Partial<SurfaceGuideHostProps> = {}) {
  const props: SurfaceGuideHostProps = {
    tourState: DEFAULT_TOUR_STATE, autoReady: true, replay: null, autoTip: autoTipControls(),
    record: vi.fn(), onOpenDestination: vi.fn(), ...overrides,
  };
  render(<TooltipProvider><main>{children}</main><SurfaceGuideHost {...props} /></TooltipProvider>);
  return props;
}

const settle = async () => { await flush(); await flush(); };

/** An agent borrows tab-0 and holds it for an action. */
const leaseTab = () => act(() => emitControl(browserControlFixture(["tab-0"], "human")));
/** The action ends and the agent gives the tab back. */
const releaseTab = () => act(() => emitControl(userTabs(["tab-0"], 2)));

/** The ways a drawn card leaves the screen for a while without closing. */
const hideWays: Array<[string, () => () => void]> = [
  ["Settings or a dialog opens", () => {
    let release: () => void = () => undefined;
    act(() => { release = registerOpenModal(); });
    return () => act(() => release());
  }],
  ["the window is minimised", () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    return () => {
      visibility.mockReturnValue("visible");
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    };
  }],
  ["its anchor goes missing", () => {
    const address = document.querySelector<HTMLElement>('[data-guide-anchor="browser-address"]');
    if (!address) throw new Error("No address anchor");
    act(() => { address.hidden = true; });
    return () => act(() => { address.hidden = false; });
  }],
];

/** The card is part of its tab's chrome, in flow, and the chrome comes before the page in the same column. */
function expectDockedBefore(page: Element) {
  const guide = card();
  if (!guide) throw new Error("No guide card");
  expect(guide.closest("[data-radix-popper-content-wrapper]")).toBeNull();
  const dock = guide.parentElement;
  expect(dock?.hasAttribute("data-guide-dock")).toBe(true);
  const chrome = dock?.parentElement;
  const column = chrome?.parentElement;
  if (!dock || !chrome || !column) throw new Error("The dock is not in a chrome column");
  expect(screen.getAllByTestId("browser-control-toolbar").some((toolbar) => chrome.contains(toolbar))).toBe(true);
  for (let node: HTMLElement | null = guide; node && node !== column; node = node.parentElement) {
    expect(node.className).not.toMatch(/\b(absolute|fixed|sticky)\b/);
    expect(node.style.position).toBe("");
  }
  expect(column.contains(page)).toBe(true);
  expect(chrome.contains(page)).toBe(false);
  expect(chrome.compareDocumentPosition(page) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

beforeEach(() => {
  stubLayout();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  unregister?.();
  unregister = undefined;
  __resetBrowserTabBridgeForTest();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("Browser surface guide dock", () => {
  it("lays the card out in the tab's chrome above the page, never in a floating layer", async () => {
    const api = makeApi();
    setup(<BrowserPane api={api} />);
    await settle();
    expect(card()?.getAttribute("data-guide-lesson")).toBe("browser-tab-v1");
    // A labelled section: an in-flow region, not a dialog.
    expect(card()?.tagName).toBe("SECTION");
    expect(card()?.getAttribute("role")).toBeNull();
    expect(card()?.getAttribute("aria-labelledby")).toBeTruthy();
    expectDockedBefore(screen.getByTestId("page"));
  });

  it("docks above the page slot in the real side panel", async () => {
    const api = makeApi({ workspace: false });
    setNativeBrowserTabIds([]);
    const previousAve = window.ave;
    (window as unknown as { ave: unknown }).ave = makeMockAveNamespace().ns;
    let store: WorkspaceTabsStore | null = null;
    try {
      setup(<SidePanel api={api} onStore={(next) => { store = next; }} />);
      await act(async () => { (store as WorkspaceTabsStore | null)?.openAgentBrowserTab("https://a.example/", "browser-op-dock", true, "s1"); });
      await settle();
      // An agent opened it, so the guide waits for the host to say who owns it.
      expect(card()).toBeNull();
      const tabId = document.querySelector("[data-guide-dock]")?.getAttribute("data-tab-id");
      if (!tabId) throw new Error("The panel tab has no dock");
      act(() => emitControl(userTabs([tabId], 1)));
      await settle();
      expectDockedBefore(screen.getByTestId("web-surface-slot"));
    } finally {
      (window as unknown as { ave: unknown }).ave = previousAve;
    }
  });

  it("docks in the tab on screen, not in a background tab's chrome in the same surface", async () => {
    setup(<BrowserPane api={makeApi()} backgroundTab />);
    await settle();
    const guide = card();
    expect(guide?.closest("[data-guide-dock]")).not.toBeNull();
    expect(screen.getByTestId("background-tab").contains(guide)).toBe(false);
  });

  it("waits while its surface has no dock: nothing floats, nothing is claimed or recorded", async () => {
    const props = setup(<BrowserPane api={makeApi()} dock={false} />);
    await settle();
    expect(card()).toBeNull();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    expect(props.record).not.toHaveBeenCalled();
  });

  it("does not open on a tab an agent owns or an action holds", async () => {
    const api = makeApi();
    const owned = browserControlFixture(["tab-0"], "human");
    act(() => emitControl({ ...owned, tabs: owned.tabs.map((tab) => ({ ...tab, lease: null })) }));
    const props = setup(<BrowserPane api={api} />);
    await settle();
    expect(card()).toBeNull();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    act(() => emitControl(browserControlFixture(["tab-0"], "agent-active", 2)));
    await settle();
    expect(card()).toBeNull();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
  });

  it("waits on a tab an agent opened until the host lists it without an owner", async () => {
    const props = setup(<BrowserPane api={makeApi()} agentOpened />);
    await settle();
    expect(card()).toBeNull();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    const owned = browserControlFixture(["tab-0"], "human");
    act(() => emitControl({ ...owned, tabs: owned.tabs.map((tab) => ({ ...tab, lease: null })) }));
    await settle();
    expect(card()).toBeNull();
    act(() => emitControl(userTabs(["tab-0"], 2)));
    await settle();
    expect(card()).not.toBeNull();
  });

  it("pins its dock while an action holds the tab, through a step change and a close, and lets go after", async () => {
    const api = makeApi();
    setup(<BrowserPane api={api} />);
    await settle();
    const dock = card()?.parentElement;
    if (!dock) throw new Error("No dock");
    expect(dock.style.height).toBe("");
    act(() => emitControl(browserControlFixture(["tab-0"], "agent-active")));
    await settle();
    expect(card()).not.toBeNull();
    expect(dock.style.height).toBe(`${DOCK_HEIGHT}px`);
    fireEvent.click(screen.getByTestId("surface-guide:next"));
    await settle();
    expect(card()?.getAttribute("data-guide-step")).toBe("1");
    expect(dock.style.height).toBe(`${DOCK_HEIGHT}px`);
    fireEvent.click(screen.getByTestId("surface-guide:close"));
    await settle();
    expect(card()).toBeNull();
    expect(dock.style.height).toBe(`${DOCK_HEIGHT}px`);
    expect(dock.style.display).toBe("block");
    const released = browserControlFixture(["tab-0"], "human", 2);
    act(() => emitControl({ ...released, tabs: released.tabs.map((tab) => ({ ...tab, lease: null, owner: null })) }));
    await settle();
    expect(dock.style.height).toBe("");
    expect(dock.style.display).toBe("");
  });

  it.each(hideWays)("stays away when %s and an action starts before it clears, until the action ends", async (_, hide) => {
    const api = makeApi();
    setup(<BrowserPane api={api} />);
    await settle();
    const dock = card()?.parentElement;
    if (!dock) throw new Error("No dock");
    const unhide = hide();
    await settle();
    expect(card()).toBeNull();
    leaseTab();
    await settle();
    unhide();
    await settle();
    expect(card()).toBeNull();
    expect(dock.childElementCount).toBe(0);
    expect(dock.style.height).toBe("");
    releaseTab();
    await settle();
    expect(card()?.parentElement).toBe(dock);
  });

  it("comes back inside its pinned dock when a blocker clears mid-action", async () => {
    const api = makeApi();
    setup(<BrowserPane api={api} />);
    await settle();
    const dock = card()?.parentElement;
    if (!dock) throw new Error("No dock");
    leaseTab();
    await settle();
    expect(dock.style.height).toBe(`${DOCK_HEIGHT}px`);
    let release: () => void = () => undefined;
    act(() => { release = registerOpenModal(); });
    await settle();
    expect(card()).toBeNull();
    expect(dock.style.height).toBe(`${DOCK_HEIGHT}px`);
    act(() => release());
    await settle();
    expect(card()?.parentElement).toBe(dock);
    expect(dock.style.height).toBe(`${DOCK_HEIGHT}px`);
  });

  it("caps the card to what its pane has below the dock, less page chrome and the page's strip, and re-measures", async () => {
    let dockTop = 100;
    let stripHeight = 28;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const box = (top: number, height: number) =>
        ({ x: 0, y: top, top, left: 0, right: 320, bottom: top + height, width: 320, height, toJSON: () => ({}) }) as DOMRect;
      if (this.matches('[data-testid="pane"]')) return box(0, 600);
      if (this.hasAttribute("data-guide-dock")) return box(dockTop, DOCK_HEIGHT);
      if (this.matches('[data-testid="strip"]')) return box(dockTop + DOCK_HEIGHT, stripHeight);
      if (this.matches('[data-testid="nested-chrome"]')) return box(dockTop + DOCK_HEIGHT, 20);
      return box(0, 24);
    });
    setup(<BrowserPane api={makeApi()} />);
    await settle();
    const maxHeight = () => card()?.style.maxHeight;
    // 600 - 100 (dock top) - 8 (dock padding) - 120 (kept for the page).
    expect(maxHeight()).toBe("372px");
    const strip = document.createElement("div");
    strip.setAttribute("data-testid", "strip");
    strip.setAttribute("data-native-page-chrome", "background");
    await act(async () => { screen.getByTestId("pane").insertBefore(strip, screen.getByTestId("page")); });
    await settle();
    expect(maxHeight()).toBe("344px");
    // Chrome inside counted chrome, or inside the dock's own tools (where the Library opens), is not counted again.
    const nested = () => {
      const chrome = document.createElement("div");
      chrome.setAttribute("data-testid", "nested-chrome");
      chrome.setAttribute("data-native-page-chrome", "background");
      return chrome;
    };
    const tools = card()?.parentElement?.parentElement;
    if (!tools) throw new Error("No tools root");
    await act(async () => {
      strip.append(nested());
      tools.append(nested());
    });
    await settle();
    expect(maxHeight()).toBe("344px");
    // The address row grows: the dock moves down while the pane keeps its size.
    dockTop = 160;
    stripHeight = 0;
    act(() => setContainerWidths({ canvasWidth: 400 }));
    await settle();
    expect(maxHeight()).toBe("312px");
    // Never below the floor that keeps the card's title and close button on screen.
    dockTop = 560;
    act(() => setContainerWidths({ canvasWidth: 401 }));
    await settle();
    expect(maxHeight()).toBe("96px");
  });

  it("returns focus to the tools after Done from the keyboard", async () => {
    setup(<BrowserPane api={makeApi()} />);
    await settle();
    const next = screen.getByTestId("surface-guide:next");
    next.focus();
    fireEvent.click(next);
    await settle();
    const done = screen.getByTestId("surface-guide:next");
    done.focus();
    fireEvent.click(done);
    await settle();
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("browser-workspace-toggle"));
  });
});
