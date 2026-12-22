import { browserOrigin } from "../shared/browser-tools.js";
import { BrowserActionError } from "../main/browser/browser-action-state.js";
import type { BrowserGuest, BrowserTabRegistry } from "../main/browser/browser-tab-registry.js";
import type { BrowserPageActions, BrowserPageFetchResult } from "../tools/browser-tools.js";
import { desktopCalls, wireObject } from "./desktop-loopback.js";

export function desktopBrowserFetch<G extends BrowserGuest>(
  tabs: Pick<BrowserTabRegistry<G>, "tabActionAccess">,
  fetchPage: BrowserPageActions<G>["fetchPage"],
  calls = desktopCalls,
): BrowserPageActions<G>["fetchPage"] {
  const fetch = calls.request("core", "browser/fetch", async ({ target, options }, signal, check) => {
    const actor = {
      sessionId: target.sessionId,
      ...(target.directParentSessionId !== undefined && { directParentSessionId: target.directParentSessionId }),
    };
    const current = () => tabs.tabActionAccess(target.windowId, target.tabId, actor)?.tab;
    const tab = current();
    const guest = tab?.guest;
    const assertAuthorized = () => {
      signal.throwIfAborted();
      if (!tab || current() !== tab || !guest || guest.id !== target.guestId || guest.isDestroyed() || tab.guest !== guest
        || tab.targetKind === "popup" || tab.openerTabId !== null || tab.opener !== target.opener
        || tab.documentId !== target.documentId || tab.controlGeneration !== target.controlGeneration
        || browserOrigin(guest.getURL()) !== target.origin) {
        throw new BrowserActionError("document-changed", "the tab or document changed before browser.fetch() dispatched");
      }
    };
    try {
      assertAuthorized();
      if (!tab) throw new Error("Missing browser tab");
      const { tabId, origin, documentId, controlGeneration } = target;
      const value = await fetchPage({ tab, signal, approval: { tabId, origin, documentId, controlGeneration } }, {
        ...options,
        assertAuthorized,
        authorizeHop: (url, hopSignal) => check(url.href, hopSignal),
        checkBeforeExchange: hopSignal => check(undefined, hopSignal),
      });
      await check();
      assertAuthorized();
      return { value: wireObject(value) };
    } catch (error) {
      if (!(error instanceof BrowserActionError)) throw error;
      return { code: error.code, message: error.message, committed: error.effectCommitted };
    }
  });
  return async (live, options) => {
    const { tab, actor, approval, signal } = live;
    if (!tab.guest || !actor || !approval) throw new Error("Missing browser fetch target");
    const { authorizeHop, assertAuthorized, checkBeforeExchange: _check, ...wireOptions } = options;
    const result = await fetch({
      // The native fetch owns its deadline, including redirects and TLS.
      deadlineMs: Number.MAX_SAFE_INTEGER,
      target: { ...approval, ...actor, windowId: tab.windowId, guestId: tab.guest.id, opener: tab.opener },
      options: wireOptions,
    }, signal, async (url, hopSignal) => {
      assertAuthorized?.();
      if (url !== undefined) await authorizeHop?.(new URL(url), hopSignal);
      assertAuthorized?.();
    });
    if ("code" in result) throw new BrowserActionError(result.code, result.message, result.committed);
    return result.value as unknown as BrowserPageFetchResult;
  };
}
