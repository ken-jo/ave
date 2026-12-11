/** Each browser operation targets exactly one owning store; new tabs go beside the requesting conversation. */
import { describe, expect, it, vi } from "vitest";
import { agentDrivesBrowserTab, bindGuestToTab, reportGuestParking, closeBrowserTab, registerBrowserTabHost, navigateBrowserTabAsUser, routeBrowserTabOp, type BrowserTabHost } from "../agent-browser-bridge.js";
import type { AveApi } from "../../types.js";
import { browserControlFixture } from "../../../../__tests__/support/browser-control-fixture.js";
import { forgetActiveSurface, knownSurfaceUsedAt, restoreSurfaceUsedAt } from "../active-surface.js";
import { clearWebSurfaceSlot, noteWebSurfaceFavicon, setWebSurfaceElement, setWebSurfaceSlot, webSurfaceFavicon } from "../web-surfaces.js";

function host(sessionId: string | null, tabs: string[]): BrowserTabHost & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    sessionId: () => sessionId,
    hasTab: (tabId) => tabs.includes(tabId),
    openAgentTab: vi.fn((url, requestId, active, owner) => calls.push(`new ${url} ${requestId} ${active} ${owner}`)),
    selectTab: vi.fn((tabId) => calls.push(`select ${tabId}`)),
    closeTab: vi.fn((tabId) => calls.push(`close ${tabId}`)),
  };
}

describe("user browser navigation", () => {
  it("quietly ignores a close for a tab no host holds", () => {
    const owner = host("session", ["browser:live"]);
    const unregister = registerBrowserTabHost({} as AveApi, owner);
    try {
      expect(() => closeBrowserTab("browser:missing")).not.toThrow();
      expect(owner.calls).toEqual([]);
    } finally { unregister(); }
  });
  it("waits for main to confirm takeover before navigating", async () => {
    let resolveStop!: (result: { ok: true }) => void;
    const stop = vi.fn(() => new Promise<{ ok: true }>((resolve) => { resolveStop = resolve; }));
    const navigate = vi.fn();
    const navigation = navigateBrowserTabAsUser({ browserTabs: { stop } } as unknown as AveApi, "browser:1", navigate);
    expect(stop).toHaveBeenCalledWith("browser:1");
    expect(navigate).not.toHaveBeenCalled();
    resolveStop({ ok: true });
    await navigation;
    expect(navigate).toHaveBeenCalledOnce();
  });

  it.each(["refused", "rejected", "unavailable"])("does not navigate when takeover is %s", async (failure) => {
    const stop = failure === "rejected"
      ? vi.fn(async () => { throw new Error("disconnected"); })
      : vi.fn(async () => ({ ok: false, error: "bad-request" }));
    const api = (failure === "unavailable" ? {} : { browserTabs: { stop } }) as unknown as AveApi;
    const navigate = vi.fn();
    await navigateBrowserTabAsUser(api, "browser:1", navigate);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("child browser routing", () => {
  it("opens sibling tabs beside their parent under distinct owners without selecting them", () => {
    const parent = host("parent", []);
    for (const owner of ["child-a", "child-b"]) routeBrowserTabOp({ requestId: owner, op: "new", url: "about:blank", active: false,
      sessionId: "parent", ownerSessionId: owner }, [parent]);
    expect(parent.calls).toEqual(["new about:blank child-a false child-a", "new about:blank child-b false child-b"]);
  });
});

describe("guest binding", () => {
  it("reports parking only for an accepted live binding", async () => {
    const frame = document.createElement("div");
    const guest = Object.assign(document.createElement("webview"), { getWebContentsId: () => 31 });
    vi.spyOn(guest, "getBoundingClientRect").mockReturnValue({ width: 100, height: 100, top: 0, left: 0, bottom: 100, right: 100 } as DOMRect);
    frame.appendChild(guest);
    document.body.appendChild(frame);
    frame.style.visibility = "hidden";
    const bindTab = vi.fn(async () => ({ ok: true }));
    const unbind = bindGuestToTab({ browserTabs: { bindTab } } as unknown as AveApi, guest, "browser:visible", undefined);
    expect(bindTab).toHaveBeenLastCalledWith({ tabId: "browser:visible", webContentsId: 31, parked: true });
    await Promise.resolve();
    frame.style.visibility = "visible";
    expect(await reportGuestParking({ browserTabs: { bindTab } } as unknown as AveApi, guest, "browser:visible", false)).toBe(true);
    expect(bindTab).toHaveBeenLastCalledWith({ tabId: "browser:visible", webContentsId: 31, parked: false });
    frame.style.opacity = "0";
    expect(await reportGuestParking({ browserTabs: { bindTab } } as unknown as AveApi, guest, "browser:visible", true)).toBe(true);
    expect(bindTab).toHaveBeenLastCalledWith({ tabId: "browser:visible", webContentsId: 31, parked: true });
    const count = bindTab.mock.calls.length;
    unbind();
    frame.style.opacity = "1";
    expect(await reportGuestParking({ browserTabs: { bindTab } } as unknown as AveApi, guest, "browser:visible", false)).toBe(false);
    expect(bindTab).toHaveBeenCalledTimes(count);
    frame.remove();
  });

  it("binds a guest that cannot be named yet right after main's next answer, with no page event and no timer", async () => {
    vi.useFakeTimers();
    try {
      let named = false;
      let answer: () => void = () => undefined;
      const getState = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
      const guest = Object.assign(document.createElement("webview"), { getWebContentsId: () => { if (!named) throw new Error("not attached"); return 44; } });
      const bindTab = vi.fn(async () => ({ ok: true }));
      const unbind = bindGuestToTab({ browserTabs: { bindTab, getState } } as unknown as AveApi, guest, "browser:held", undefined);
      // The guest is attached but unnamed: one request goes to main, and nothing binds until it is answered.
      expect(getState).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(bindTab).not.toHaveBeenCalled();
      // Main's answer to the earlier attach request named the guest; the answer to ours comes after it.
      named = true;
      answer();
      await vi.advanceTimersByTimeAsync(0);
      expect(bindTab).toHaveBeenCalledTimes(1);
      expect(bindTab).toHaveBeenLastCalledWith(expect.objectContaining({ tabId: "browser:held", webContentsId: 44 }));
      // The page never becomes ready (the server holds the load); nothing more is needed, and nothing asks again.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(bindTab).toHaveBeenCalledTimes(1);
      expect(getState).toHaveBeenCalledTimes(1);
      unbind();
    } finally { vi.useRealTimers(); }
  });
  it("asks main once per attach and never loops when the guest still has no name", async () => {
    const getState = vi.fn(async () => undefined);
    const guest = Object.assign(document.createElement("webview"), { getWebContentsId: (): number => { throw new Error("not attached"); } });
    const bindTab = vi.fn();
    const unbind = bindGuestToTab({ browserTabs: { bindTab, getState } } as unknown as AveApi, guest, "browser:never", undefined);
    await Promise.resolve(); await Promise.resolve();
    expect(getState).toHaveBeenCalledTimes(1);
    guest.dispatchEvent(new Event("did-attach"));
    await Promise.resolve(); await Promise.resolve();
    expect(getState).toHaveBeenCalledTimes(2);
    expect(bindTab).not.toHaveBeenCalled();
    unbind();
  });

  it("shares data-only favicon metadata for every bound guest and clears it on main-frame navigation", () => {
    const guest = Object.assign(document.createElement("webview"), { getWebContentsId: () => 31 });
    const unbind = bindGuestToTab({ browserTabs: { bindTab: vi.fn().mockResolvedValue({ ok: true }) } } as unknown as AveApi, guest, "browser:icon", undefined);
    const publish = () => guest.dispatchEvent(Object.assign(new Event("page-favicon-updated"), { favicons: ["https://example.test/icon.png", "data:image/png;base64,YQ=="] }));
    try {
      publish();
      expect(webSurfaceFavicon("browser:icon")).toBe("data:image/png;base64,YQ==");
      guest.dispatchEvent(Object.assign(new Event("did-navigate"), { isMainFrame: false }));
      expect(webSurfaceFavicon("browser:icon")).not.toBeNull();
      guest.dispatchEvent(new Event("did-navigate"));
      expect(webSurfaceFavicon("browser:icon")).toBeNull();
      unbind();
      publish();
      expect(webSurfaceFavicon("browser:icon")).toBeNull();
    } finally { unbind(); noteWebSurfaceFavicon("browser:icon", null); }
  });
  it.each(["refused", "disconnected"])("retries a rejected bind on the next dom-ready and remembers only an accepted guest (%s)", async (failure) => {
    const bindTab = vi.fn().mockResolvedValue({ ok: true });
    if (failure === "refused") bindTab.mockResolvedValueOnce({ ok: false, error: "guest-not-hosted" });
    else bindTab.mockRejectedValueOnce(new Error("disconnected"));
    const guest = Object.assign(document.createElement("webview"), { getWebContentsId: () => 31 });
    const unbind = bindGuestToTab({ browserTabs: { bindTab } } as unknown as AveApi, guest, "browser:early", "browser-op-early");
    try {
      await Promise.resolve();
      guest.dispatchEvent(new Event("dom-ready"));
      await Promise.resolve();
      expect(bindTab).toHaveBeenCalledTimes(2);
      expect(bindTab).toHaveBeenLastCalledWith({ tabId: "browser:early", webContentsId: 31, parked: true, requestId: "browser-op-early" });
      guest.dispatchEvent(new Event("dom-ready"));
      await Promise.resolve();
      expect(bindTab).toHaveBeenCalledTimes(2);
    } finally {
      unbind();
    }
  });

  it("keeps a newer guest bound when an earlier bind is rejected", async () => {
    let rejectEarlier!: (result: { ok: false; error: string }) => void;
    const bindTab = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { rejectEarlier = resolve; }))
      .mockResolvedValue({ ok: true });
    let guestId = 31;
    const guest = Object.assign(document.createElement("webview"), { getWebContentsId: () => guestId });
    const unbind = bindGuestToTab({ browserTabs: { bindTab } } as unknown as AveApi, guest, "browser:early", "browser-op-early");
    try {
      guestId = 32;
      guest.dispatchEvent(new Event("did-attach"));
      await Promise.resolve();
      rejectEarlier({ ok: false, error: "guest-not-hosted" });
      await Promise.resolve();
      guest.dispatchEvent(new Event("dom-ready"));
      expect(bindTab).toHaveBeenCalledTimes(2);
      expect(bindTab).toHaveBeenLastCalledWith({ tabId: "browser:early", webContentsId: 32, parked: true, requestId: "browser-op-early" });
    } finally {
      unbind();
    }
  });

  it("never waits or tries again on a timer: a guest main reports not live binds on its next own event", async () => {
    vi.useFakeTimers();
    const bindTab = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: "guest-not-live" })
      .mockResolvedValue({ ok: true });
    const guest = Object.assign(document.createElement("webview"), { getWebContentsId: () => 31 });
    const unbind = bindGuestToTab({ browserTabs: { bindTab } } as unknown as AveApi, guest, "browser:early", undefined);
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(bindTab).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      guest.dispatchEvent(new Event("dom-ready"));
      expect(bindTab).toHaveBeenCalledTimes(2);
      await vi.runAllTimersAsync();
      expect(bindTab).toHaveBeenCalledTimes(2);
    } finally {
      unbind();
      vi.useRealTimers();
    }
  });

});

describe("routeBrowserTabOp", () => {
  it("focuses only the exact connected visible guest without selecting a different surface", () => {
    const guest = document.createElement("webview");
    const focus = vi.spyOn(guest, "focus");
    vi.spyOn(guest, "getBoundingClientRect").mockReturnValue({ width: 300, height: 200 } as DOMRect);
    document.body.append(guest);
    setWebSurfaceElement("browser:focus", guest);
    try {
      const candidate = host("s1", ["browser:focus"]);
      routeBrowserTabOp({ requestId: "f1", op: "focus", tabId: "browser:missing" }, [candidate]);
      expect(focus).not.toHaveBeenCalled();
      routeBrowserTabOp({ requestId: "f2", op: "focus", tabId: "browser:focus" }, [candidate]);
      expect(focus).toHaveBeenCalledOnce();
      guest.style.visibility = "hidden";
      routeBrowserTabOp({ requestId: "f3", op: "focus", tabId: "browser:focus" }, [candidate]);
      expect(focus).toHaveBeenCalledOnce();
      guest.style.visibility = "visible";
      guest.setAttribute("inert", "");
      routeBrowserTabOp({ requestId: "f4", op: "focus", tabId: "browser:focus" }, [candidate]);
      expect(focus).toHaveBeenCalledOnce();
      expect(candidate.calls).toEqual([]);
    } finally { setWebSurfaceElement("browser:focus", null); guest.remove(); }
  });
  it("opens beside the exact named conversation, owned by it, and refuses a new tab that names none", () => {
    const first = host("s1", []);
    const second = host("s2", []);
    routeBrowserTabOp({ requestId: "r1", op: "new", url: "https://a.example/", sessionId: "s2", ownerSessionId: "s2", active: false }, [first, second]);
    routeBrowserTabOp({ requestId: "r2", op: "new", url: "https://b.example/", sessionId: "other", ownerSessionId: "other", active: true }, [first, second]);
    // No guessing at an owner: the first view's chat is not the agent's.
    expect(() => routeBrowserTabOp({ requestId: "r3", op: "new", url: "https://c.example/", active: true }, [first, second]))
      .toThrow("browser-tab-op-unowned");
    expect(second.calls).toEqual(["new https://a.example/ r1 false s2"]);
    expect(first.calls).toEqual([]);
  });

  it("never opens the agent's new tab in a host that only holds tabs (the main area's web panels)", () => {
    const { openAgentTab: _unused, ...mainArea } = host(null, ["browser:7"]);
    const panels = mainArea as BrowserTabHost & { calls: string[] };
    const chat = host("s1", []);
    routeBrowserTabOp({ requestId: "r1", op: "new", url: "https://a.example/", sessionId: "s1", ownerSessionId: "s1", active: false }, [panels, chat]);
    routeBrowserTabOp({ requestId: "r2", op: "select", tabId: "browser:7" }, [panels, chat]);
    expect(chat.calls).toEqual(["new https://a.example/ r1 false s1"]);
    expect(panels.calls).toEqual(["select browser:7"]);
  });

  it("loads a pane chat's page into the host holding that empty tab, never a new tab", () => {
    const loads: string[] = [];
    const panels = { ...host(null, ["browser:pane"]), loadAgentTab: (tabId: string, url: string, requestId: string) => { loads.push(`${tabId} ${url} ${requestId}`); return true; } };
    const chat = host("pane-chat", []);
    expect(routeBrowserTabOp({ requestId: "r1", op: "new", url: "about:blank", sessionId: "pane-chat", ownerSessionId: "pane-chat", inTabId: "browser:pane", active: false }, [chat, panels]))
      .toBeUndefined();
    // A page that is gone, or one that will not take the load, is refused for main to answer at once.
    expect(routeBrowserTabOp({ requestId: "r2", op: "new", url: "about:blank", sessionId: "pane-chat", ownerSessionId: "pane-chat", inTabId: "browser:gone", active: false }, [chat, panels]))
      .toBe("refused");
    const full = { ...host(null, ["browser:full"]), loadAgentTab: () => false };
    expect(routeBrowserTabOp({ requestId: "r3", op: "new", url: "about:blank", sessionId: "pane-chat", ownerSessionId: "pane-chat", inTabId: "browser:full", active: false }, [chat, full]))
      .toBe("refused");
    expect(loads).toEqual(["browser:pane about:blank r1"]);
    expect(chat.calls).toEqual([]);
  });

  it("selects or closes in the view that holds the tab, and nowhere else", () => {
    const first = host("s1", ["browser:1"]);
    const second = host("s2", ["browser:2"]);
    routeBrowserTabOp({ requestId: "r1", op: "select", tabId: "browser:2" }, [first, second]);
    routeBrowserTabOp({ requestId: "r2", op: "close", tabId: "browser:1" }, [first, second]);
    routeBrowserTabOp({ requestId: "r3", op: "close", tabId: "browser:9" }, [first, second]);
    expect(first.calls).toEqual(["close browser:1"]);
    expect(second.calls).toEqual(["select browser:2"]);
  });

  it("hands the agent's show to the chat host that holds the page, and changes nothing in a host with no chat of its own", () => {
    const chat = { ...host("s1", ["browser:1"]), showTab: vi.fn() };
    // The main area's pages (pane chats included) have no showTab: a background conversation's select moves no focus or
    // maximize and replaces no pane's content there.
    const mainArea = host(null, ["browser:7"]);
    routeBrowserTabOp({ requestId: "r1", op: "show", tabId: "browser:1", sessionId: "s1" }, [mainArea, chat]);
    routeBrowserTabOp({ requestId: "r2", op: "show", tabId: "browser:7", sessionId: "pane-chat" }, [mainArea, chat]);
    expect(chat.showTab).toHaveBeenCalledExactlyOnceWith("browser:1", "s1");
    expect(mainArea.calls).toEqual([]);
    expect(chat.calls).toEqual([]);
  });

  it("routes restore-focus to no store", () => {
    const a = host("s1", ["browser:0"]);
    routeBrowserTabOp({ requestId: "r9", op: "restore-focus", tabId: "browser:0" }, [a]);
    expect(a.calls).toEqual([]);
  });
});

describe("agentDrivesBrowserTab", () => {
  it("follows main's rule: owned or leased and not paused, independent of the per-action agent-active span", () => {
    const [active] = browserControlFixture(["browser:t-1"]).tabs;
    const [between] = browserControlFixture(["browser:t-1"], "human").tabs;
    const [paused] = browserControlFixture(["browser:t-1"], "human-paused").tabs;
    expect(agentDrivesBrowserTab(active!, "fixture-session")).toBe(true);
    expect(agentDrivesBrowserTab({ ...between!, lease: null }, "fixture-session")).toBe(true);
    expect(agentDrivesBrowserTab({ ...between!, lease: null, owner: { sessionId: "child", directParentSessionId: "parent" } }, "parent")).toBe(true);
    expect(agentDrivesBrowserTab({ ...between!, lease: null }, "other-session")).toBe(false);
    expect(agentDrivesBrowserTab({ ...between!, lease: null, owner: null }, "fixture-session")).toBe(false);
    expect(agentDrivesBrowserTab(paused!, "fixture-session")).toBe(false);
  });
});

describe("agent use and the sidebar's recency", () => {
  it("counts the step into an agent action as use, once, not every snapshot during it", () => {
    let receive: (state: ReturnType<typeof browserControlFixture>) => void = () => {};
    const api = { browserTabs: { onTabOp: () => () => {}, onControl: (listener: typeof receive) => { receive = listener; return () => {}; },
      getState: () => new Promise(() => {}) } } as unknown as AveApi;
    const unregister = registerBrowserTabHost(api, host("conversation", ["browser:used"]));
    const now = vi.spyOn(Date, "now");
    try {
      restoreSurfaceUsedAt([{ tabId: "browser:used", usedAt: 1 }]);
      now.mockReturnValue(1_000);
      receive({ ...browserControlFixture(["browser:used"], "human"), revision: 1 });
      expect(knownSurfaceUsedAt("browser:used")).toBe(1);
      receive({ ...browserControlFixture(["browser:used"]), revision: 2 });
      expect(knownSurfaceUsedAt("browser:used")).toBe(1_000);
      now.mockReturnValue(2_000);
      receive({ ...browserControlFixture(["browser:used"]), revision: 3 });
      expect(knownSurfaceUsedAt("browser:used")).toBe(1_000);
      receive({ ...browserControlFixture(["browser:used"], "human"), revision: 4 });
      receive({ ...browserControlFixture(["browser:used"]), revision: 5 });
      expect(knownSurfaceUsedAt("browser:used")).toBe(2_000);
    } finally {
      now.mockRestore();
      unregister();
      forgetActiveSurface("browser:used");
    }
  });
});


it("acknowledges scoped focus capture and restores its exact composer", async () => {
  const composer = document.createElement("textarea");
  const guest = document.createElement("webview"); guest.tabIndex = 0;
  document.body.append(composer, guest);
  vi.spyOn(composer, "getBoundingClientRect").mockReturnValue({ width: 100, height: 100 } as DOMRect);
  setWebSurfaceElement("borrower", guest);
  let receive: (request: import("../../../../shared/browser-surface.js").BrowserTabOpRequest) => void = () => {};
  const completeFocus = vi.fn(async () => ({ ok: true }));
  const api = { browserTabs: { onTabOp: (listener: typeof receive) => { receive = listener; return () => {}; },
    onControl: () => () => {}, getState: async () => ({ revision: 0, tabs: [] }), completeFocus } } as unknown as AveApi;
  const unregister = registerBrowserTabHost(api, host("conversation", ["borrower"]));
  try {
    composer.focus();
    receive({ requestId: "capture", op: "capture-focus", tabId: "borrower" });
    expect(completeFocus).toHaveBeenLastCalledWith("capture", true);
    guest.focus();
    receive({ requestId: "restore", op: "restore-focus", tabId: "borrower", receiptId: "capture" });
    expect(completeFocus).toHaveBeenLastCalledWith("restore", true);
    expect(document.activeElement).toBe(composer);
    const focus = vi.spyOn(composer, "focus");
    const frameFocus = vi.spyOn(window, "focus").mockImplementation(() => {});
    receive({ requestId: "parked-return", op: "restore-focus", tabId: "borrower" });
    expect(completeFocus).toHaveBeenLastCalledWith("parked-return", true);
    expect(focus).not.toHaveBeenCalled();
    expect(frameFocus).toHaveBeenCalledOnce();
    frameFocus.mockRestore();
    guest.focus();
    setWebSurfaceSlot("borrower", guest);
    vi.spyOn(guest, "getBoundingClientRect").mockReturnValue({ width: 100, height: 100, left: 0, top: 0, right: 100, bottom: 100 } as DOMRect);
    receive({ requestId: "shown-before-return", op: "restore-focus", tabId: "borrower" });
    expect(document.activeElement).toBe(guest);
    clearWebSurfaceSlot("borrower", guest);
    receive({ requestId: "replay", op: "restore-focus", tabId: "borrower", receiptId: "capture" });
    expect(completeFocus).toHaveBeenLastCalledWith("replay", false);
  } finally { clearWebSurfaceSlot("borrower", guest); unregister(); setWebSurfaceElement("borrower", null); composer.remove(); guest.remove(); }
});
