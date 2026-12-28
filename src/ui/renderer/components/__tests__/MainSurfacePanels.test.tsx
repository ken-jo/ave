// @vitest-environment jsdom
/** Terminal and web panes in the main area: the store that owns their records and the pane body each kind draws. */
import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render as renderUnwrapped, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi, type Mock } from "vitest";
import type { ChatStreamEvent } from "../../../../lib/chat-stream-state.js";
import { onReplyShown } from "../../onboarding/guide-signals.js";
import { ApprovalSurfaceProvider } from "../../hooks/use-approval.js";
import { approvalSurfaceStub } from "../../../../../test/renderer/helpers.js";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { t } from "../../../../i18n/index.js";
import { SurfacePane, surfacePaneChatGroup, webPanelTitle } from "../MainSurfacePanels.js";
import { registerComposerTarget } from "../../preview/composer-targets.js";
import { directoryName } from "../TerminalPaneHeader.js";
import { chatColumnsLayout } from "../../preview/chat-columns-layout.js";
import { DOCK_ENTER_WIDTH } from "../../../../shared/shell-geometry.js";
import { SIDE_PANEL_DEFAULT_WIDTH, SIDE_PANEL_MIN_RESERVE } from "../../../../shared/side-panel.js";
import type { SideChatRuntime } from "../SideChatView.js";
import { DEFAULT_PROCESSING_DISPLAY_LEVEL } from "../../../../shared/processing-display-level.js";

/** The pane chat's model readiness: a configured API-key model, settings loaded. */
const CHAT_RUNTIME: SideChatRuntime = {
  llmImageTokenRoute: { kind: "openai" } as const,
  hasApiKey: true, settingsLoaded: true, onOpenSettings: () => {},
  llmVendor: "openai", llmModel: "test-model", llmRouteModalities: undefined,
  processingDisplayLevel: DEFAULT_PROCESSING_DISPLAY_LEVEL, usageAvailable: true,
};
import { WebSurfaceLayer } from "../WebSurfaceLayer.js";
import { useMainSurfaces, type MainSurface } from "../../preview/main-surfaces.js";
import { getWebSurfaces, noteWebSurfaceLocation, setWebSurfaceElement } from "../../preview/web-surfaces.js";
import { makeMockAveApi, makeMockAveNamespace } from "../../../../../test/renderer/mock-ave-api.js";
import { __resetBrowserTabBridgeForTest, registerBrowserTabHost } from "../../preview/agent-browser-bridge.js";
import { resetLiveTerminalsForTest } from "../../preview/live-terminal-registry.js";
import { browserControlFixture } from "../../../../__tests__/support/browser-control-fixture.js";
import { terminalSessionFixture } from "../../../../__tests__/support/terminal-session-fixtures.js";
import type { BrowserTabControlState } from "../../../../shared/browser-surface.js";
import { BrowserTabRegistry, type BrowserGuest } from "../../../../main/browser/browser-tab-registry.js";
import { ThemeProvider } from "../../theme/ThemeProvider.js";
import { DEFAULT_APPEARANCE } from "../../../../shared/appearance-settings.js";

const render = (ui: ReactElement) => renderUnwrapped(ui, {
  wrapper: ({ children }) => <ThemeProvider initialAppearance={DEFAULT_APPEARANCE}>{children}</ThemeProvider>,
});

vi.mock("@xterm/xterm", async () => ({ Terminal: (await import("../../../../../test/renderer/fake-xterm.js")).FakeXterm }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { proposeDimensions() { return undefined; } } }));

function terminalApi() {
  return {
    spawn: vi.fn(async (ref) => ({ ok: true, tabId: ref.tabId, replayed: false, session: terminalSessionFixture(ref.tabId, ref.lane), blockMarkerToken: "view-token" })),
    input: vi.fn(async () => ({ ok: true as const })),
    resize: vi.fn(async () => undefined),
    keep: vi.fn(async () => undefined),
    onData: vi.fn(() => () => {}),
    onExit: vi.fn(() => () => {}),
    onControl: vi.fn(() => () => {}),
    control: vi.fn(async () => ({ ok: true as const, control: { mode: "available" as const, generation: 0 } })),
    listFileReviews: vi.fn(async () => ({ ok: true as const, snapshot: { cwd: "/", latestBlockId: null, files: [], warnings: [] } })),
    listBlocks: vi.fn(async (session: unknown) => ({ ok: true as const, session, integrated: true, blocks: [] as unknown[] })),
    getBlock: vi.fn(async () => ({ ok: false as const, error: "block-not-found" })),
  };
}

afterEach(async () => {
  // Let the surface reconcile drop whatever a test left published.
  await act(async () => { await Promise.resolve(); });
});

describe("directoryName", () => {
  it("keeps the last segment of a path for the header", () => {
    expect(directoryName("/work/repo/app")).toBe("app");
    expect(directoryName("/work/repo/app/")).toBe("app");
    expect(directoryName("/")).toBe("/");
  });
});

describe("useMainSurfaces", () => {
  it("creates window-unique surfaces, hands them out without closing them, and remembers closed ones", async () => {
    const { result, unmount } = renderHook(() => useMainSurfaces());
    let terminal!: MainSurface;
    let page!: MainSurface;
    act(() => {
      terminal = result.current.create("terminal", { projectRoot: "/ws" });
      page = result.current.create("browser", { url: "https://example.com/", projectRoot: "/ws/app" });
    });
    expect(terminal.tabId).toMatch(/^terminal:[0-9a-f]{8}-\d+$/);
    expect(page.tabId).toMatch(/^browser:[0-9a-f]{8}-\d+$/);
    expect([terminal.projectRoot, page.projectRoot]).toEqual(["/ws", "/ws/app"]);
    expect(result.current.surfaces.map((each) => each.tabId)).toEqual([terminal.tabId, page.tabId]);

    // Released (moving to a side panel): gone from here, not remembered as closed.
    let released: MainSurface | undefined;
    act(() => { released = result.current.release(terminal.tabId); });
    expect(released).toEqual(terminal);
    act(() => { result.current.adopt(terminal); });
    expect(result.current.get(terminal.tabId)).toEqual(terminal);

    // The page moved on its own; reopening brings back where it was, not where it started.
    noteWebSurfaceLocation(page.tabId, "https://example.com/next");
    act(() => { result.current.close(page.tabId); });
    expect(result.current.surfaces.map((each) => each.tabId)).toEqual([terminal.tabId]);
    // A terminal remembers where its shell last was, for its replacement.
    act(() => { result.current.setCwd(terminal.tabId, "/work/repo"); });
    expect(result.current.get(terminal.tabId)?.cwd).toBe("/work/repo");
    act(() => { result.current.close(terminal.tabId); });
    expect(result.current.takeLastClosed()).toEqual({ kind: "terminal", url: null, cwd: "/work/repo", projectRoot: "/ws" });
    expect(result.current.takeLastClosed()).toEqual({ kind: "browser", url: "https://example.com/next", cwd: null, projectRoot: "/ws/app" });
    expect(result.current.takeLastClosed()).toBeUndefined();
    unmount();
  });

  it("keeps a main browser surface's guest alive while the store lists it", async () => {
    const { result, unmount } = renderHook(() => useMainSurfaces());
    let page!: MainSurface;
    act(() => { page = result.current.create("browser", { url: "https://example.com/", projectRoot: "/ws" }); });
    render(
      <TooltipProvider>
        <SurfacePane tileShown chatOpen={false} onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME} api={makeMockAveApi().api as never} surface={page} paneId="main" frame={{}} onNavigate={() => {}} />
        <WebSurfaceLayer api={makeMockAveApi().api as never} />
      </TooltipProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(getWebSurfaces().map((each) => each.tabId)).toEqual([page.tabId]);
    act(() => { result.current.close(page.tabId); });
    await act(async () => { await Promise.resolve(); });
    expect(getWebSurfaces()).toHaveLength(0);
    unmount();
  });
});

describe("SurfacePane", () => {
  const surface = (kind: MainSurface["kind"], url: string | null = null): MainSurface => ({ tabId: `${kind}:90${kind.length}`, kind, ordinal: 2, url, projectRoot: "/ws" });

  it.each(["visible", "missing", "hidden", "unsupported"] as const)("routes a workspace capture with a %s pane composer", async (target) => {
    const { api } = makeMockAveApi();
    const page = surface("browser", "https://example.com/");
    const paneId = "group-2";
    const browserWorkspace = {
      getState: vi.fn(async () => ({ ok: true, value: { tabs: [{ tabId: page.tabId, documentGeneration: 2 }] } })),
      capture: vi.fn(async () => ({ ok: true, value: { dataUrl: "data:image/png;base64,aW1hZ2U=" } })),
      setPageShortcuts: vi.fn(async () => {}),
      onPageShortcut: () => () => {},
    };
    render(<TooltipProvider>
      <button type="button">Other composer</button>
      <SurfacePane tileShown chatOpen={false} onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME}
        api={{ ...api, browserWorkspace } as never} surface={page} paneId={paneId} frame={{}} onNavigate={() => {}} />
    </TooltipProvider>);
    const other = screen.getByRole("button", { name: "Other composer" });
    const dock = screen.getByTestId("web-panel");
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 200, 100));
    const attachOther = vi.fn(async () => true);
    const attachPane = vi.fn(async () => true);
    const paneSession = Symbol();
    const viewport = vi.spyOn(document.body, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, window.innerWidth, window.innerHeight));
    const unregisterOther = registerComposerTarget({
      groupId: "other", kind: "conversation", attach: () => true, attachImage: attachOther,
      available: () => true, element: () => other,
    });
    const unregisterPane = target === "missing" ? undefined : registerComposerTarget({
      groupId: surfacePaneChatGroup(paneId), kind: "side-chat", attach: () => true, getSessionIdentity: () => paneSession,
      ...(target === "unsupported" ? {} : { attachImage: attachPane }),
      available: () => target !== "hidden", element: () => dock,
    });
    try {
      other.focus();
      fireEvent.pointerDown(screen.getByTestId("browser-capture-menu"), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByTestId("browser-capture-viewport"));
      if (target === "visible") {
        await waitFor(() => expect(attachPane).toHaveBeenCalledWith("aW1hZ2U=", expect.any(Function)));
      } else {
        expect(await screen.findByRole("alert")).toHaveTextContent(t("browserCapture.attachmentFailed"));
        expect(attachPane).not.toHaveBeenCalled();
      }
      expect(attachOther).not.toHaveBeenCalled();
    } finally {
      unregisterPane?.();
      unregisterOther();
      viewport.mockRestore();
    }
  });

  it.each(["address", "back", "forward", "reload"])("revokes restored agent ownership before user %s navigation without a control report", async (action) => {
    __resetBrowserTabBridgeForTest();
    const tabs = new BrowserTabRegistry<BrowserGuest>();
    let requestId = "";
    tabs.setRendererLink({ sendTabOp: (_window, request) => { requestId = request.requestId; return true; }, sendControl: () => {} });
    const guest = { id: 71, url: "about:blank", isDestroyed: () => false, getURL() { return this.url; }, getTitle: () => "Page" };
    const opened = tabs.requestTabOp(1, { op: "new", url: "https://a.example/" });
    tabs.guestAttached(guest, 1);
    const tabId = "browser:restored";
    tabs.bindTab(1, { tabId, webContentsId: guest.id, requestId });
    const result = await opened;
    if (!result.ok) throw new Error(result.error);
    const record = tabs.liveTab(result.tabId)!;
    guest.url = "https://a.example/";
    tabs.navigationStarted(guest.id, guest.url);
    tabs.guestDestroyed(guest.id);
    const next = { ...guest, id: 72 };
    tabs.guestAttached(next, 1);
    const pendingAction = record.actions.signal;
    const stop = vi.fn(async (id: string) => ({ ok: tabs.stop(1, id) }));
    const api = { ...makeMockAveApi().api, browserTabs: { stop, bindTab: vi.fn(), getState: async () => ({ revision: 0, tabs: [] }), onTabOp: () => () => {}, onControl: () => () => {} } };
    const navigate = vi.fn(() => {
      next.url = "https://a.example/user-chosen";
      tabs.navigationStarted(next.id, next.url);
    });
    const element = Object.assign(document.createElement("webview"), {
      getURL: () => next.url, getTitle: () => "Page", canGoBack: () => true, canGoForward: () => true,
      goBack: navigate, goForward: navigate, reload: navigate,
    });
    setWebSurfaceElement(tabId, element);
    const unregister = registerBrowserTabHost(api as never, { sessionId: () => null, hasTab: () => false, selectTab: () => {}, closeTab: () => {} });
    try {
      render(<TooltipProvider><SurfacePane tileShown chatOpen={false} onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME} api={api as never} surface={{ kind: "browser", tabId, ordinal: 1, url: guest.url, projectRoot: "/ws" }} paneId="main" frame={{}} onNavigate={navigate} /></TooltipProvider>);
      expect(screen.queryByTestId("agent-browser-control-badge")).toBeNull();
      await act(async () => {
        if (action === "address") {
          const address = screen.getByTestId("web-panel-address");
          fireEvent.change(address, { target: { value: "https://a.example/user-chosen" } });
          fireEvent.submit(address.closest("form")!);
        } else fireEvent.click(screen.getByTestId(`web-panel-${action}`));
      });
      expect(next.url).toBe("https://a.example/user-chosen");
      tabs.bindTab(1, { tabId, webContentsId: next.id });
      expect(tabs.liveTab(result.tabId)?.opener).toBe("user");
      expect(tabs.liveTab(result.tabId)?.agentOrigin).toBeNull();
      expect(pendingAction.aborted).toBe(true);
      expect(stop.mock.invocationCallOrder[0]!).toBeLessThan(navigate.mock.invocationCallOrder[0]!);
    } finally {
      unregister();
      setWebSurfaceElement(tabId, null);
      __resetBrowserTabBridgeForTest();
    }
  });

  it("draws a terminal pane on its tab's PTY, mounted at the pane", async () => {
    const { api } = makeMockAveApi();
    const terminal = terminalApi();
    render(
      <TooltipProvider>
        <SurfacePane tileShown chatOpen={false} onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME} api={{ ...api, terminal } as never} surface={surface("terminal")} paneId="group-2" frame={{}} onNavigate={() => {}} />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("pane-header").querySelector("h2")?.textContent).toMatch(/ 2$/);
    await act(async () => { await Promise.resolve(); });
    expect(terminal.spawn).toHaveBeenCalledWith(expect.objectContaining({ tabId: "terminal:908" }));
    // One header row, as a conversation pane has: the host chip and block controls sit in it, with the environment
    // sentence on the chip's tooltip; nothing stacks between the header and the output.
    const header = screen.getByTestId("pane-header");
    // The chip names the user's own host terminal ("내 터미널"); its tooltip says it runs on the host profile and HOME.
    await waitFor(() => expect(within(header).getByTestId("terminal-pane-host-chip")).toHaveTextContent(t("ptyTerminal.hostChip")));
    expect(within(header).getByTestId("terminal-pane-host-chip")).toHaveAttribute("title", expect.stringContaining("사용자의 호스트 프로필과 HOME을 사용합니다. 직접 채팅에 첨부한 명령과 출력만 공유됩니다."));
    await waitFor(() => expect(within(header).getByTestId("terminal-blocks-toggle")).toBeTruthy());
    const body = screen.getByTestId("surface-pane");
    expect(within(body).queryByTestId("terminal-host-identity")).toBeNull();
    expect(within(body).queryByTestId("terminal-blocks-bar")).toBeNull();
    expect(body.textContent).not.toContain("사용자의 호스트 프로필과 HOME을 사용합니다. 직접 채팅에 첨부한 명령과 출력만 공유됩니다.");
  });

  it("offers no conversation beside a terminal that another computer opened, and says that no agent reaches it", async () => {
    const before = window.location.href;
    window.history.replaceState(null, "", "/?aveWindow=remote");
    onTestFinished(() => window.history.replaceState(null, "", before));
    const { api } = makeMockAveApi();
    render(
      <TooltipProvider>
        <SurfacePane tileShown chatOpen={false} onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME} api={{ ...api, terminal: terminalApi() } as never}
          surface={{ kind: "terminal", tabId: "terminal:909", projectRoot: "", slot: "main", cwd: null, title: null, url: null } as never} paneId="pane-remote" frame={{}} onNavigate={() => {}} />
      </TooltipProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("terminal-pane-host-chip")).toHaveTextContent(t("ptyTerminal.hostChipAgentless")));
    expect(screen.queryByTestId("pane-action-surface.chat")).toBeNull();
  });

  it("pushes the terminal aside from the chat pane's breakpoint up and overlays it below, as a chat pane's panel does", async () => {
    const modeAt = async (width: number) => {
      vi.stubGlobal("ResizeObserver", class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe(element: Element) {
          this.callback([{ target: element, contentRect: { width }, contentBoxSize: [{ inlineSize: width }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
        }
        unobserve() {}
        disconnect() {}
      });
      const { api } = makeMockAveApi();
      const view = render(
        <TooltipProvider>
          <SurfacePane tileShown chatOpen onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME} api={{ ...api, terminal: terminalApi() } as never} surface={surface("terminal")} paneId="group-2" frame={{}} onNavigate={() => {}} />
        </TooltipProvider>,
      );
      const mode = (await screen.findByTestId("pane-work-panel-motion")).getAttribute("data-panel-mode");
      view.unmount();
      vi.unstubAllGlobals();
      return mode;
    };
    // The conversation pane decides with the same tile measurement and the same column layout.
    expect(chatColumnsLayout(DOCK_ENTER_WIDTH, false, true, SIDE_PANEL_MIN_RESERVE, false).panelLayout.mode).toBe("docked");
    expect(chatColumnsLayout(DOCK_ENTER_WIDTH - 1, false, true, SIDE_PANEL_MIN_RESERVE, true).panelLayout.mode).toBe("overlay");
    expect(await modeAt(DOCK_ENTER_WIDTH)).toBe("docked");
    expect(await modeAt(DOCK_ENTER_WIDTH - 1)).toBe("overlay");
  });

  it("gives the terminal its final width in one step: the docked panel's room is reserved whole and the panel moves inside it", async () => {
    // With motion on, a closing panel stays mounted for its slide out; that is the moment the reserve must already be gone.
    // jsdom loads no stylesheet, so the exit class's keyframes are named here as the app's stylesheet names them.
    document.documentElement.dataset.motion = "ready";
    const realStyle = window.getComputedStyle.bind(window);
    const computed = vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      const style = realStyle(element);
      if (!element.className.toString().includes("animate-exit-dock")) return style;
      return new Proxy(style, {
        get: (target, key) => {
          if (key === "animationName") return "ave-exit-dock";
          const value = Reflect.get(target, key) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    });
    onTestFinished(() => {
      computed.mockRestore();
      delete document.documentElement.dataset.motion;
    });
    const reserveAt = async (width: number, chatOpen: boolean) => {
      vi.stubGlobal("ResizeObserver", class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe(element: Element) {
          this.callback([{ target: element, contentRect: { width }, contentBoxSize: [{ inlineSize: width }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
        }
        unobserve() {}
        disconnect() {}
      });
      const { api } = makeMockAveApi();
      const pane = (open: boolean) => (
        <TooltipProvider>
          <SurfacePane tileShown chatOpen={open} onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME} api={{ ...api, terminal: terminalApi() } as never} surface={surface("terminal")} paneId="group-2" frame={{}} onNavigate={() => {}} />
        </TooltipProvider>
      );
      // Opened first, so the panel is mounted; then in the state asked for.
      const view = render(pane(true));
      const column = await screen.findByTestId("pane-work-panel-motion");
      view.rerender(pane(chatOpen));
      const reserve = screen.getByTestId("pane-work-panel-motion-reserve");
      const found = {
        reserved: reserve.style.width,
        // The animated width is the panel's own; it is out of the row, so it pushes nothing while it changes.
        panelInRow: !column.className.split(" ").includes("absolute"),
        panelInsideReserve: reserve.contains(column),
        order: reserve.style.order,
      };
      view.unmount();
      vi.unstubAllGlobals();
      return found;
    };
    const docked = chatColumnsLayout(DOCK_ENTER_WIDTH, false, true, SIDE_PANEL_DEFAULT_WIDTH, false).panelWidth;
    expect(await reserveAt(DOCK_ENTER_WIDTH, true)).toEqual({ reserved: `${docked}px`, panelInRow: false, panelInsideReserve: true, order: "2" });
    // Closing gives the room back at once, while the panel is still shrinking over the terminal.
    expect(await reserveAt(DOCK_ENTER_WIDTH, false)).toEqual({ reserved: "0px", panelInRow: false, panelInsideReserve: true, order: "2" });
    // A panel that floats takes no room.
    expect(await reserveAt(DOCK_ENTER_WIDTH - 1, true)).toEqual({ reserved: "0px", panelInRow: false, panelInsideReserve: true, order: "2" });
  });

  it("repeats the agent's control strip at the top of a work panel that floats over the terminal, and not beside a docked one", async () => {
    const stripAt = async (width: number) => {
      vi.stubGlobal("ResizeObserver", class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe(element: Element) {
          this.callback([{ target: element, contentRect: { width }, contentBoxSize: [{ inlineSize: width }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
        }
        unobserve() {}
        disconnect() {}
      });
      const { api } = makeMockAveApi();
      const terminal = terminalApi();
      const running = { mode: "agent" as const, generation: 1, agentInput: "supported" as const, command: "npm test", typed: true };
      terminal.control.mockImplementation((async (_session: unknown, action: string) => ({
        ok: true as const, control: action === "get" ? running : { mode: "taken-over" as const, generation: 2, agentInput: "supported" as const },
      })) as never);
      const view = render(
        <TooltipProvider>
          <SurfacePane tileShown chatOpen onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME} api={{ ...api, terminal } as never} surface={surface("terminal")} paneId="group-2" frame={{}} onNavigate={() => {}} />
        </TooltipProvider>,
      );
      // The terminal's own strip is always there; what differs is whether the panel that may cover it repeats it.
      await screen.findByTestId("terminal-agent-control");
      const chat = await screen.findByTestId("pane-chat");
      const mirrored = within(chat).queryByTestId("pane-chat-terminal-agent-control");
      const result = { mirrored: mirrored !== null, text: mirrored?.textContent ?? "", first: chat.firstElementChild?.nextElementSibling?.getAttribute("data-testid") ?? null, afterTakeOver: null as boolean | null };
      if (mirrored) {
        expect(within(mirrored).getByTestId("pane-chat-terminal-stop-agent")).toBeEnabled();
        await act(async () => { fireEvent.click(within(mirrored).getByTestId("pane-chat-terminal-take-over")); });
        expect(terminal.control).toHaveBeenCalledWith(expect.objectContaining({ tabId: "terminal:908" }), "take-over");
        // The strip follows the terminal's control state: taken over, it offers the way to hand back.
        await waitFor(() => expect(within(chat).getByTestId("pane-chat-terminal-hand-back")).toBeTruthy());
        result.afterTakeOver = within(chat).queryByTestId("pane-chat-terminal-agent-control") === null;
      }
      view.unmount();
      resetLiveTerminalsForTest();
      vi.unstubAllGlobals();
      return result;
    };
    const overlay = await stripAt(DOCK_ENTER_WIDTH - 1);
    expect(overlay).toMatchObject({ mirrored: true, first: "pane-chat-terminal-control", afterTakeOver: true });
    expect(overlay.text).toContain("npm test");
    expect((await stripAt(DOCK_ENTER_WIDTH)).mirrored).toBe(false);
  });

  it("opens the terminal's work panel on 변경 파일 from the badge: a docked panel beside the terminal, as a chat pane has", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(760);
    const previousAve = window.ave;
    (window as unknown as { ave: unknown }).ave = makeMockAveNamespace().ns;
    try {
      const { api } = makeMockAveApi();
      const terminal = terminalApi();
      terminal.listFileReviews.mockResolvedValue({ ok: true as const, snapshot: { cwd: "/repo", latestBlockId: 1, files: [
        { path: "/repo/Makefile", sessionIds: ["conversation"], lastUsed: { command: "make build", when: 1 }, review: {
          path: "/repo/Makefile", bytes: 20, lineCount: 2, added: 1, removed: 1, operation: "modify", countsKnown: true, referenceable: false,
          hunks: [{ id: "h", oldText: "\tbun run vitest\n", newText: "\tbash scripts/test.sh\n", oldStartLine: 2, newStartLine: 2, startLine: 2, endLine: 2 }] } },
      ], warnings: [{ blockId: 1, command: "make build", files: ["/repo/Makefile"] }] } } as never);
      const onChatOpenChange = vi.fn();
      const ui = (open: boolean) => (
        <TooltipProvider>
          <SurfacePane tileShown chatOpen={open} onChatOpenChange={onChatOpenChange} chatRuntime={CHAT_RUNTIME} api={{ ...api, terminal } as never} surface={surface("terminal")} paneId="group-2" frame={{}} onNavigate={() => {}} />
        </TooltipProvider>
      );
      const view = render(ui(false));
      const badge = await screen.findByTestId("terminal-tab-file-review-badge");
      expect(within(screen.getByTestId("pane-header")).getByTestId("terminal-tab-file-review-badge")).toBe(badge);
      fireEvent.click(badge);
      expect(onChatOpenChange).toHaveBeenCalledWith(true);
      view.rerender(ui(true));
      const panel = await screen.findByTestId("pane-work-panel");
      // The same docked column and card as a conversation's work panel, the tile's guest beside the terminal's body.
      expect(screen.getByTestId("pane-work-panel-motion")).toHaveAttribute("data-panel-mode", "docked");
      expect(panel).toHaveClass("shadow-(--depth-plane)");
      // Docked, the panel shares the pane's edge: the column adds no air and the card drops its own plane for one
      // hairline, so the pane's own edge is the only outer edge.
      expect(screen.getByTestId("pane-work-panel-motion")).not.toHaveClass("p-(--shell-card-gap)");
      expect(panel).toHaveClass("group-data-[panel-mode=docked]/dock:shadow-none", "group-data-[panel-mode=docked]/dock:border-s");
      expect(screen.getByTestId("surface-pane")).not.toContainElement(panel);
      expect(screen.getByTestId("pane-panel-slot")).toContainElement(panel);
      expect(within(panel).getByTestId("pane-work-panel-tab-changes")).toHaveClass("bg-selection-plate", "shadow-(--depth-raise)", "text-foreground");
      expect(within(panel).getByTestId("pane-work-panel-tab-chat")).not.toHaveClass("bg-selection-plate");
      expect(within(panel).getByTestId("pane-work-panel-tab-changes")).toHaveAttribute("aria-selected", "true");
      expect(within(panel).getByTestId("pane-work-panel-tab-changes")).toHaveTextContent(`${t("terminalFileReview.tab")}1`);
      expect(await within(panel).findByTestId("turn-change-detail")).toHaveTextContent("bash scripts/test.sh");
      fireEvent.click(within(panel).getByTestId("pane-work-panel-tab-chat"));
      expect(within(panel).getByTestId("pane-work-panel-tab-chat")).toHaveClass("bg-selection-plate");
      expect(within(panel).getByTestId("pane-work-panel-tab-changes")).not.toHaveClass("bg-selection-plate");
      expect(within(panel).queryByTestId("terminal-changes-view")).toBeNull();
      expect(within(panel).getByTestId("pane-chat")).toHaveAttribute("data-tab-id", "terminal:908");
    } finally {
      (window as unknown as { ave: unknown }).ave = previousAve;
      vi.restoreAllMocks();
    }
  });

  it("draws an empty web pane until an address is entered, and validates the address", async () => {
    const onNavigate = vi.fn();
    render(
      <TooltipProvider>
        <SurfacePane tileShown chatOpen={false} onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME} api={makeMockAveApi({ browserTabs: true }).api as never} surface={surface("browser")} paneId="main" frame={{}} onNavigate={onNavigate} />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("web-panel-empty")).toBeTruthy();
    expect(screen.queryByTestId("web-surface-slot")).toBeNull();
    // A pane only the user browses has no empty observation band above its page.
    expect(screen.queryByTestId("browser-observation-slot")).toBeNull();
    const address = screen.getByTestId("web-panel-address");
    fireEvent.change(address, { target: { value: "javascript:alert(1)" } });
    await act(async () => { fireEvent.submit(address.closest("form")!); });
    expect(onNavigate).not.toHaveBeenCalled();
    expect(screen.getByTestId("web-panel-address-error")).toBeTruthy();
    fireEvent.change(address, { target: { value: "example.com/docs" } });
    await act(async () => { fireEvent.submit(address.closest("form")!); });
    expect(onNavigate).toHaveBeenCalledWith("browser:907", "https://example.com/docs");
  });

  it("badges a web pane the agent controls; its stop, and the user driving the address row, take the tab back", async () => {
    let emitControl: (state: BrowserTabControlState) => void = () => {};
    const stop = vi.fn(async () => ({ ok: true as const }));
    const api = {
      ...makeMockAveApi().api,
      browserTabs: {
        bindTab: vi.fn(async () => ({ ok: true as const })),
        stop,
        pause: stop,
        resume: vi.fn(async () => ({ ok: true as const })),
        getState: vi.fn(async () => ({ revision: 0, tabs: [] })),
        onTabOp: vi.fn(() => () => undefined),
        onControl: vi.fn((handler: (state: BrowserTabControlState) => void) => {
          emitControl = handler;
          return () => undefined;
        }),
      },
    };
    const unregister = registerBrowserTabHost(api as never, { sessionId: () => null, hasTab: () => false, selectTab: vi.fn(), closeTab: vi.fn() });
    try {
      const onNavigate = vi.fn();
      const page = { ...surface("browser"), url: "https://a.example/" };
      render(
        <TooltipProvider>
          <SurfacePane tileShown chatOpen={false} onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME} api={api as never} surface={page} paneId="main" frame={{}} onNavigate={onNavigate} />
        </TooltipProvider>,
      );
      const address = screen.getByTestId("web-panel-address");
      // The badge is only a mirror: navigation always asks main to revoke control.
      expect(screen.queryByTestId("agent-browser-control-badge")).toBeNull();
      expect(screen.queryByTestId("browser-observation-slot")).toBeNull();
      fireEvent.change(address, { target: { value: "https://b.example/" } });
      await act(async () => { fireEvent.submit(address.closest("form")!); });
      expect(onNavigate).toHaveBeenLastCalledWith(page.tabId, "https://b.example/");
      expect(stop).toHaveBeenCalledWith(page.tabId);

      // An action borrowing the user's page is badged, and does not add the band while it holds the tab.
      const borrowed = browserControlFixture([page.tabId]);
      act(() => emitControl({ ...borrowed, tabs: borrowed.tabs.map((tab) => ({ ...tab, owner: null, lease: tab.lease && { ...tab.lease, lifetime: "borrowed" as const } })) }));
      expect(screen.getByTestId("web-panel")).toContainElement(screen.getByTestId("agent-browser-control-badge"));
      expect(screen.queryByTestId("browser-observation-slot")).toBeNull();
      // A page an agent owns holds the band's place above the page from the start, so the page does not move during an action.
      act(() => emitControl(browserControlFixture([page.tabId], "agent-active", 2)));
      const band = screen.getByTestId("browser-observation-slot");
      expect(band.className).toContain("h-7");
      expect(band.compareDocumentPosition(screen.getByTestId("web-surface-slot")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fireEvent.click(screen.getByTestId("agent-browser-control-stop"));
      expect(stop).toHaveBeenLastCalledWith(page.tabId);

      stop.mockClear();
      fireEvent.change(address, { target: { value: "https://c.example/" } });
      await act(async () => { fireEvent.submit(address.closest("form")!); });
      expect(stop).toHaveBeenCalledWith(page.tabId);
      expect(stop.mock.invocationCallOrder[0]!).toBeLessThan(onNavigate.mock.invocationCallOrder.at(-1)!);
      expect(onNavigate).toHaveBeenLastCalledWith(page.tabId, "https://c.example/");
    } finally {
      unregister();
      __resetBrowserTabBridgeForTest();
    }
  });

  it("names a web pane by its page's title, else its host", () => {
    const none = { url: null, title: null, canGoBack: false, canGoForward: false };
    expect(webPanelTitle({ ...none, title: "Docs" }, "https://example.com/", "Browser 1")).toBe("Docs");
    expect(webPanelTitle({ ...none, url: "https://a.example.org/x" }, null, "Browser 1")).toBe("a.example.org");
    expect(webPanelTitle(none, "https://example.com/", "Browser 1")).toBe("example.com");
    expect(webPanelTitle(none, null, "Browser 1")).toBe("Browser 1");
  });
});

describe("SurfacePane chat and Getting Started's first reply", () => {
  it("opens a page of the pane chat in a tab beside it, and drops the tab with the surface", async () => {
    const previousAve = window.ave;
    (window as unknown as { ave: unknown }).ave = makeMockAveNamespace().ns;
    onTestFinished(() => { (window as unknown as { ave: unknown }).ave = previousAve; });
    const { api } = makeMockAveApi({ sideChat: true });
    const sideChat = api.sideChat as unknown as { send: Mock; onStream: Mock };
    const handlers = new Set<(event: ChatStreamEvent) => void>();
    sideChat.onStream.mockImplementation((handler: (event: ChatStreamEvent) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    });
    const emit = (event: ChatStreamEvent) => act(() => { for (const handler of [...handlers]) handler(event); });
    const approvals = approvalSurfaceStub();
    const ui = (tabId: string) => (
      <TooltipProvider>
        <ApprovalSurfaceProvider value={approvals}>
          <SurfacePane tileShown chatOpen onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME} api={{ ...api, terminal: terminalApi() } as never}
            surface={{ tabId, kind: "terminal", ordinal: 2, url: null, projectRoot: "/ws" }} paneId="group-2" frame={{}} onNavigate={() => {}} />
        </ApprovalSurfaceProvider>
      </TooltipProvider>
    );
    const view = render(ui("terminal:90page"));
    const panel = await screen.findByTestId("pane-work-panel");
    fireEvent.change(await within(panel).findByTestId("composer-textarea"), { target: { value: "hello" } });
    await act(async () => { fireEvent.click(within(panel).getByTestId("composer-send-button")); });
    await waitFor(() => expect(sideChat.send).toHaveBeenCalledOnce());
    const request = sideChat.send.mock.calls[0]?.[3] as string;
    await emit({ type: "user_message", streamId: 1, sessionId: "00000000-0000-4000-8000-000000000001", sendRequestId: request });
    const call = { name: "render_html", groupId: "g", toolUseId: "tu-page", streamId: 1 };
    await emit({ type: "tool_start", ...call });
    await emit({ type: "tool_end", ...call, result: JSON.stringify({ kind: "ave.render_html", title: "매출 보고서", html: "<p>보고서</p>" }) });
    const open = await within(panel).findByTestId("html-preview-open");
    // Beside a terminal nothing takes the chat's place by itself.
    expect(within(panel).queryByTestId("html-page-view")).toBeNull();

    fireEvent.click(open);
    expect(within(panel).getByTestId("html-page-view")).toHaveTextContent("매출 보고서");
    expect(within(panel).getByTestId("pane-work-panel-tab-page")).toHaveAttribute("aria-selected", "true");
    // The same guest goes on, out of sight, while the chat is up.
    const guest = within(panel).getByTestId("html-page-webview");
    const host = within(panel).getByTestId("pane-work-panel-page");
    fireEvent.click(within(panel).getByTestId("pane-work-panel-tab-chat"));
    expect(host).toHaveClass("invisible");
    expect(host).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(within(panel).getByTestId("pane-work-panel-tab-page"));
    expect(host).not.toHaveClass("invisible");
    expect(within(panel).getByTestId("html-page-webview")).toBe(guest);

    view.rerender(ui("terminal:91other"));
    expect(screen.queryByTestId("html-page-view")).toBeNull();
    expect(screen.queryByTestId("pane-work-panel-tab-page")).toBeNull();
    expect(screen.getByTestId("pane-work-panel-tab-chat")).toHaveAttribute("aria-selected", "true");
  });

  it("holds a pane chat reply's credit while the split tree hides its tile, and gives it once the tile is drawn", async () => {
    const credited = vi.fn();
    onTestFinished(onReplyShown(credited));
    // The pane chat observes its terminal through the preview namespace.
    const previousAve = window.ave;
    (window as unknown as { ave: unknown }).ave = makeMockAveNamespace().ns;
    onTestFinished(() => { (window as unknown as { ave: unknown }).ave = previousAve; });
    const { api } = makeMockAveApi({ sideChat: true });
    const sideChat = api.sideChat as unknown as { send: Mock; onStream: Mock };
    const handlers = new Set<(event: ChatStreamEvent) => void>();
    sideChat.onStream.mockImplementation((handler: (event: ChatStreamEvent) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    });
    const emit = (event: ChatStreamEvent) => act(() => { for (const handler of [...handlers]) handler(event); });
    const approvals = approvalSurfaceStub();
    const paneSurface: MainSurface = { tabId: "terminal:90credit", kind: "terminal", ordinal: 2, url: null, projectRoot: "/ws" };
    const ui = (tileShown: boolean) => (
      <TooltipProvider>
        <ApprovalSurfaceProvider value={approvals}>
        <SurfacePane tileShown={tileShown} chatOpen onChatOpenChange={() => {}} chatRuntime={CHAT_RUNTIME} api={{ ...api, terminal: terminalApi() } as never} surface={paneSurface} paneId="group-2" frame={{}} onNavigate={() => {}} />
        </ApprovalSurfaceProvider>
      </TooltipProvider>
    );
    const view = render(ui(true));
    const panel = await screen.findByTestId("pane-work-panel");
    const composer = await within(panel).findByTestId("composer-textarea");
    fireEvent.change(composer, { target: { value: "hello" } });
    await act(async () => { fireEvent.click(within(panel).getByTestId("composer-send-button")); });
    await waitFor(() => expect(sideChat.send).toHaveBeenCalledOnce());
    const request = sideChat.send.mock.calls[0]?.[3] as string;
    const conversationId = "00000000-0000-4000-8000-000000000001";
    const messageId = "pane-answer";
    await emit({ type: "user_message", streamId: 1, sessionId: conversationId, sendRequestId: request });
    await emit({ type: "assistant_round", streamId: 1, messageId, text: "Pane answer", stopReason: "end_turn", hasToolCalls: false });
    await waitFor(() => expect(panel.textContent).toContain("Pane answer"));
    expect(credited).not.toHaveBeenCalled();

    view.rerender(ui(false));
    await emit({ type: "done", streamId: 1, answerSucceeded: { conversationId, turnId: "local-stream/1", messageId } });
    expect(credited).not.toHaveBeenCalled();

    view.rerender(ui(true));
    await waitFor(() => expect(credited).toHaveBeenCalledOnce());
  });
});
