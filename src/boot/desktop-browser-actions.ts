import type { JsonObject, JsonValue } from "../core-protocol/json.js";
import { loopbackNotice } from "../core-protocol/loopback-method.js";
import type { BrowserActionParams, BrowserActionResult } from "../core-protocol/messages.js";
import { BrowserActionError } from "../main/browser/browser-action-state.js";
import { BrowserCaptureTimeout } from "../main/browser/browser-capture-operation.js";
import { awaitBrowserPopupNavigation } from "../main/browser/browser-popup-navigation.js";
import type { BrowserGuest, BrowserTabRegistry } from "../main/browser/browser-tab-registry.js";
import type { BrowserUploadPickerRequest } from "../main/browser/browser-upload.js";
import type { BrowserObservationElement } from "../shared/agent-observation.js";
import { browserOrigin, type BrowserPageReadiness } from "../shared/browser-tools.js";
import { browserApprovalErrorOf } from "../tools/pipeline/approval-outcome.js";
import type { BrowserActionPort, BrowserActionTab, BrowserPageActions, BrowserPageFetchOptions, RequestBrowserTabOp } from "../tools/browser-tools.js";
import { desktopCalls, wireObject } from "./desktop-loopback.js";

type Action = BrowserActionParams["action"];
type Act = (live: BrowserActionTab, ...args: unknown[]) => Promise<unknown>;

// The page action and the calling operation own every deadline.
const deadlineMs = Number.MAX_SAFE_INTEGER;
const READS: ReadonlySet<Action> = new Set(["prepare", "snapshot", "readText", "screenshot", "capturePreview", "waitFor"]);
const wire = (value: unknown): JsonValue => wireObject({ value }).value ?? null;

/** One request covers an input action, the settling after it and the popups it opened, so a Stop reaches all three. */
export function desktopBrowserActions<G extends BrowserGuest>(
  tabs: Pick<BrowserTabRegistry<G>, "tabActionAccess" | "liveTabInWindow">,
  native: BrowserPageActions<G>,
  pickFiles: (request: BrowserUploadPickerRequest) => Promise<readonly string[] | null>,
  calls = desktopCalls,
): BrowserActionPort<G> {
  const observers = new Map<string, NonNullable<BrowserActionTab["onObservationTarget"]>>();
  const nameTarget = loopbackNotice("main", "browser/action.target", ({ leaseId, element, downloadUrl }) =>
    observers.get(leaseId)?.(element as unknown as BrowserObservationElement, downloadUrl));

  const request = calls.request("core", "browser/action", async ({ target, action, input, gated, observed }, signal, check): Promise<BrowserActionResult> => {
    const { windowId, tabId, guestId, actor, leaseId, approval } = target;
    const find = () => actor ? tabs.tabActionAccess(windowId, tabId, actor)?.tab : tabs.liveTabInWindow(tabId, windowId);
    try {
      const tab = find();
      const guest = tab?.guest;
      if (!tab || !guest || guest.id !== guestId) throw new BrowserActionError("tab-gone", "the tab was closed or replaced");
      const reads = READS.has(action);
      const live: BrowserActionTab<G> = {
        tab,
        // A document change ends an input action here, where the page action can tell it from a Stop.
        signal: reads ? signal : AbortSignal.any([tab.actions.signal, signal]),
        callerSignal: signal,
        ...(leaseId !== undefined && { leaseId }),
        ...(leaseId !== undefined && observed && {
          onObservationTarget: (element, downloadUrl) => nameTarget({ leaseId, element: wireObject(element), ...(downloadUrl !== undefined && { downloadUrl }) }),
        }),
        ...(approval && { approval }),
        ...(gated && {
          authorizeSite: async (url: string, hop?: AbortSignal) => {
            await check({ url }, hop);
            if (tab.guest !== guest || guest.isDestroyed() || tab.lease?.id !== leaseId || tab.controlMode === "human-paused" || signal.aborted) {
              throw new Error("Browser site authority changed");
            }
            tab.agentOrigin = browserOrigin(url);
          },
          openSitePopup: (url: string) => check({ url, popup: true }),
        }),
        ...(action === "evalPage" && { confirmGrant: () => check() }),
      };
      const operands: unknown[] = (input.args as JsonValue[]).map(arg => arg ?? undefined);
      if (action === "fetchPage") {
        operands[0] = {
          ...operands[0] as BrowserPageFetchOptions,
          assertAuthorized: () => {
            live.signal.throwIfAborted();
            if (find() !== tab || tab.guest !== guest || guest.isDestroyed() || tab.targetKind === "popup" || tab.openerTabId !== null
              || tab.documentId !== approval?.documentId || tab.controlGeneration !== approval.controlGeneration
              || browserOrigin(guest.getURL()) !== approval.origin) {
              throw new BrowserActionError("document-changed", "the tab or document changed before browser.fetch() dispatched");
            }
          },
          authorizeHop: (url, hop) => check({ url: url.href }, hop),
          checkBeforeExchange: hop => check(undefined, hop),
        } satisfies BrowserPageFetchOptions;
      } else if (action === "upload") operands[1] = { windowId, sessionId: actor?.sessionId, pickFiles };
      const value = await (native[action] as unknown as Act)(live, ...operands);
      if (reads || action === "fetchPage") return { done: { value: wire(value) } };
      const page = action === "navigate" ? value as BrowserPageReadiness
        : action === "upload" ? { url: guest.getURL() } : await native.settle({ tab, signal });
      if (leaseId !== undefined) await awaitBrowserPopupNavigation(guest, leaseId);
      return { done: { value: wire(value), page: wireObject({ ...page, title: tab.guest?.getTitle() ?? "" }) } };
    } catch (error) {
      if (!(error instanceof BrowserActionError)) throw error;
      const pending = error instanceof BrowserCaptureTimeout && !await error.drained();
      return { code: pending ? "screenshot-pending" : error.code, message: error.message, committed: error.effectCommitted };
    }
  }, { settleAfterCancel: true });

  const send = (action: Action) => async (live: BrowserActionTab<G>, ...args: unknown[]) => {
    const { tab, actor, leaseId, approval, authorizeSite, openSitePopup, confirmGrant, onObservationTarget } = live;
    if (!tab.guest) throw new BrowserActionError("tab-gone", "the tab was closed");
    let denied: unknown;
    if (leaseId !== undefined && onObservationTarget) observers.set(leaseId, onObservationTarget);
    try {
      const result = await request({
        deadlineMs,
        target: { windowId: tab.windowId, tabId: tab.handle, guestId: tab.guest.id, ...(actor && { actor }), ...(leaseId !== undefined && { leaseId }), ...(approval && { approval }) },
        action,
        input: { args: args.map(wire) },
        ...(authorizeSite && { gated: true }),
        ...(onObservationTarget && { observed: true }),
      }, READS.has(action) ? live.signal : live.callerSignal, async (question, signal) => {
        const answer = !question ? confirmGrant?.() : question.popup ? openSitePopup?.(question.url) : authorizeSite?.(question.url, signal);
        if (!answer) throw new Error("Missing browser authority");
        await answer.catch((error: unknown) => { denied = error; throw error; });
      });
      if ("code" in result) throw new BrowserActionError(result.code, result.message, result.committed);
      return result.done;
    } catch (error) {
      // Only the text of a refused card crossed to main and back.
      const refusal = browserApprovalErrorOf(denied);
      if (refusal && error instanceof Error) error.cause = refusal;
      throw error;
    } finally { if (leaseId !== undefined && onObservationTarget) observers.delete(leaseId); }
  };
  const read = (action: Action) => async (live: BrowserActionTab<G>, ...args: unknown[]) => (await send(action)(live, ...args)).value;
  return {
    prepare: read("prepare"), snapshot: read("snapshot"), readText: read("readText"), screenshot: read("screenshot"),
    ...(native.capturePreview && { capturePreview: async (live: BrowserActionTab<G>, png?: string) => await read("capturePreview")(live, png) ?? undefined }),
    waitFor: read("waitFor"),
    fetchPage: ({ authorizeSite: _site, ...live }: BrowserActionTab<G>, { authorizeHop, ...options }: BrowserPageFetchOptions) =>
      read("fetchPage")({ ...live, ...(authorizeHop && { authorizeSite: (url: string, signal?: AbortSignal) => authorizeHop(new URL(url), signal) }) }, options),
    hover: send("hover"), drag: send("drag"), select: send("select"), scroll: send("scroll"), upload: send("upload"),
    click: send("click"), clickAt: send("clickAt"), type: send("type"), pressKey: send("pressKey"),
    evalPage: send("evalPage"), navigate: send("navigate"),
  } as unknown as BrowserActionPort<G>;
}

export function desktopBrowserTabOp(tabs: Pick<BrowserTabRegistry<BrowserGuest>, "requestTabOp">, calls = desktopCalls): RequestBrowserTabOp {
  type Op = Parameters<RequestBrowserTabOp>[1];
  const request = calls.request("core", "browser/tabs.op", async ({ windowId, op }, signal) =>
    wireObject(await tabs.requestTabOp(windowId, op as unknown as Op, { signal })), { settleAfterCancel: true });
  return async (windowId, op, options) =>
    await request({ deadlineMs, windowId, op: wireObject(op) as JsonObject }, options?.signal) as unknown as Awaited<ReturnType<RequestBrowserTabOp>>;
}
