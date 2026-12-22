import { describe, expect, it, vi } from "vitest";
import { createLoopbackCalls } from "../../core-protocol/loopback-method.js";
import { BrowserActionError } from "../../main/browser/browser-action-state.js";
import { BrowserCaptureTimeout } from "../../main/browser/browser-capture-operation.js";
import { BrowserDocumentChangedError, BrowserTabRegistry, type BrowserGuest } from "../../main/browser/browser-tab-registry.js";
import { requiredValue } from "../../__tests__/support/required-value.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { BrowserApprovalError, browserApprovalErrorOf } from "../../tools/pipeline/approval-outcome.js";
import type { BrowserActionTab, BrowserPageActions } from "../../tools/browser-tools.js";
import { desktopBrowserActions, desktopBrowserTabOp } from "../desktop-browser-actions.js";

const SESSION = "c1000000-0000-4000-8000-000000000001";

class Guest implements BrowserGuest {
  destroyed = false;
  constructor(readonly id: number, public url: string) {}
  isDestroyed() { return this.destroyed; }
  getURL() { return this.url; }
  getTitle() { return `Page ${this.id}`; }
}

function fixture(native: Partial<BrowserPageActions<Guest>> = {}) {
  const tabs = new BrowserTabRegistry<Guest>();
  tabs.setRendererLink({ sendTabOp: () => true, sendControl: () => {} });
  const open = (id: number, windowId: number) => {
    const guest = new Guest(id, "https://a.example/");
    tabs.guestAttached(guest, windowId);
    expect(tabs.bindTab(windowId, { tabId: `renderer-${id}`, webContentsId: id })).toMatchObject({ ok: true });
    const tab = requiredValue(tabs.liveTabInWindow(requiredValue(tabs.listTabs(windowId).at(-1)).tabId, windowId));
    return { guest, tab };
  };
  const pick = vi.fn(async () => ["/picked/file.txt"]);
  const actions = desktopBrowserActions(tabs, {
    settle: async ({ tab }) => ({ url: requiredValue(tab.guest).getURL() }), ...native,
  } as BrowserPageActions<Guest>, pick, createLoopbackCalls());
  const input = ({ tab }: ReturnType<typeof open>, extra: Partial<BrowserActionTab<Guest>> = {}): BrowserActionTab<Guest> => ({
    tab, signal: tab.actions.signal, actor: { sessionId: SESSION }, leaseId: tabs.acquireControl(tab, { sessionId: SESSION }).id,
    approval: { tabId: tab.handle, origin: "https://a.example", documentId: tab.documentId, controlGeneration: tab.controlGeneration }, ...extra,
  });
  return { tabs, open, actions, input, pick };
}

describe("browser actions over the desktop protocol", () => {
  it("lets a Stop after the click reach the settling, and waits for main's own cleanup", async () => {
    const settling = deferred<AbortSignal>();
    const cleaned = deferred<void>();
    const f = fixture({
      click: async () => {},
      settle: async ({ signal }) => {
        settling.resolve(signal);
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        await cleaned.promise;
        throw new BrowserActionError("cancelled", "nothing more was done: stopped", true);
      },
    });
    const stop = new AbortController();
    const settled = vi.fn();
    const clicked = f.actions.click(f.input(f.open(1, 1), { callerSignal: stop.signal }), "e1").finally(settled);
    const signal = await settling.promise;
    stop.abort(new Error("stopped"));
    expect(signal.aborted).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(settled).not.toHaveBeenCalled();
    cleaned.resolve();
    await expect(clicked).rejects.toMatchObject({ name: "BrowserActionError", code: "cancelled", effectCommitted: true });
  });

  it("asks core about a page the click opens while it settles, and records the origin main let through", async () => {
    let live!: BrowserActionTab<Guest>;
    const f = fixture({
      click: async target => { live = target; },
      settle: async ({ tab }) => { await requiredValue(live.authorizeSite)("https://b.example/next"); return { url: requiredValue(tab.guest).getURL() }; },
    });
    const page = f.open(1, 1);
    const authorizeSite = vi.fn(async () => {});
    await expect(f.actions.click(f.input(page, { authorizeSite }), "e1")).resolves.toEqual({ value: null, page: { url: "https://a.example/", title: "Page 1" } });
    expect(authorizeSite).toHaveBeenCalledWith("https://b.example/next", expect.any(AbortSignal));
    expect(page.tab.agentOrigin).toBe("https://b.example:443");
  });

  it("keeps a refused site card recognizable after its text crossed", async () => {
    const f = fixture({ navigate: async (target, url) => { await requiredValue(target.authorizeSite)(url); return { url }; } });
    const refusal = new BrowserApprovalError("The person refused this site.", { decision: "deny", reason: "refused" } as never);
    const error: unknown = await f.actions.navigate(f.input(f.open(1, 1), { authorizeSite: async () => { throw refusal; } }), "https://b.example/", "https://b.example").catch(error => error);
    expect(error).toMatchObject({ message: refusal.message });
    expect(browserApprovalErrorOf(error)).toBe(refusal);
  });

  it("tells a document change from a Stop", async () => {
    let live!: BrowserActionTab<Guest>;
    const f = fixture({ click: async target => { live = target; f.tabs.navigationStarted(1, "https://a.example/next"); } });
    await f.actions.click(f.input(f.open(1, 1), { callerSignal: new AbortController().signal }), "e1");
    expect(live.signal.reason).toBeInstanceOf(BrowserDocumentChangedError);
    expect(live.callerSignal?.aborted).toBe(false);
  });

  it("acts in the window it was asked for, also after the first one closed, and never in a replaced page", async () => {
    const reached: number[] = [];
    const f = fixture({ hover: async ({ tab }) => { reached.push(requiredValue(tab.guest).id); } });
    const first = f.open(1, 1);
    const second = f.open(2, 2);
    const stale = f.input(first);
    first.guest.destroyed = true;
    await f.actions.hover(f.input(second), "e1");
    await expect(f.actions.hover(stale, "e1")).rejects.toMatchObject({ code: "tab-gone" });
    expect(reached).toEqual([2]);
  });

  it("carries absent arguments and fields, and binds the upload to main's own picker", async () => {
    const pressKey = vi.fn(async () => {});
    const f = fixture({
      pressKey,
      snapshot: async () => ({ url: "https://a.example/", title: "", text: "", refCount: 0, truncated: false, delta: false, challenge: undefined }) as never,
      upload: async (_live, _ref, options) => {
        const files = await options.pickFiles({ windowId: options.windowId, sessionId: options.sessionId } as never);
        return { status: "selected", files: requiredValue(files).map(name => ({ name, bytes: 1 })), count: 1, bytes: 1 };
      },
    });
    const page = f.open(1, 1);
    const live = f.input(page);
    await f.actions.pressKey(live, "Enter", undefined, ["Shift"]);
    expect(pressKey).toHaveBeenCalledWith(expect.anything(), "Enter", undefined, ["Shift"]);
    expect(await f.actions.snapshot(live, { delta: false })).not.toHaveProperty("challenge");
    await expect(f.actions.upload(live, "e2")).resolves.toMatchObject({ value: { files: [{ name: "/picked/file.txt", bytes: 1 }] } });
    expect(f.pick).toHaveBeenCalledWith({ windowId: 1, sessionId: SESSION });
  });

  it("asks core before each fetch exchange and keeps main's deadline and document check", async () => {
    const f = fixture({
      fetchPage: async (_live, options) => {
        expect(options.timeoutMs).toBe(10_000);
        await requiredValue(options.authorizeHop)(new URL("https://a.example/one"));
        await requiredValue(options.checkBeforeExchange)();
        requiredValue(options.assertAuthorized)();
        f.tabs.navigationStarted(1, "https://a.example/next");
        requiredValue(options.assertAuthorized)();
        throw new Error("sent to a changed document");
      },
    });
    const confirmGrant = vi.fn(async () => {});
    const authorizeHop = vi.fn(async () => {});
    const fetched = f.actions.fetchPage(f.input(f.open(1, 1), { confirmGrant }), { url: "https://a.example/one", approvedOrigin: "https://a.example", timeoutMs: 10_000, authorizeHop });
    await expect(fetched).rejects.toThrow(/changed|navigat/);
    expect(authorizeHop).toHaveBeenCalledOnce();
    expect(confirmGrant).toHaveBeenCalledOnce();
  });

  it("reports a screenshot whose readback never finished", async () => {
    const f = fixture({ screenshot: async () => { throw Object.assign(new BrowserCaptureTimeout(), { drained: async () => false }); } });
    const { tab } = f.open(1, 1);
    await expect(f.actions.screenshot({ tab, signal: new AbortController().signal })).rejects.toMatchObject({ code: "screenshot-pending" });
  });

  it("opens no tab for a turn that already stopped", async () => {
    const f = fixture();
    const sendTabOp = vi.fn(() => true);
    f.tabs.setRendererLink({ sendTabOp, sendControl: () => {} });
    const request = desktopBrowserTabOp(f.tabs, createLoopbackCalls());
    await expect(request(1, { op: "new", url: "https://a.example/", actor: { sessionId: SESSION } }, { signal: AbortSignal.abort() })).resolves.toEqual({ ok: false, error: "aborted" });
    expect(sendTabOp).not.toHaveBeenCalled();
  });
});
