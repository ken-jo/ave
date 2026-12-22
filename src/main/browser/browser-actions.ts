// Lazy-loaded page actions use allow-listed CDP methods; uploads require picker approval and downloads still require native Save. Refuse password, card,
// and OTP fields as defense in depth; page-supplied labels are not a security boundary.
import { assertCaptureViewport, captureBrowserPage, captureBrowserViewport, type CaptureViewport } from "./browser-capture.js";
import { runBrowserCapture, type BrowserCaptureOperation } from "./browser-capture-operation.js";
import { parseBrowserScreenshotOptions, type BrowserScreenshot, type BrowserScreenshotOptions } from "../../shared/browser-capture.js";
import { captureContextGone, captureScrollContext, captureScrollParameters, clearCaptureSomOverlay, renderCaptureSomOverlay, restoreCaptureStickyParameters, type SomBox } from "./browser-capture-scroll.js";
import { detectBrowserChallenge } from "./browser-challenge.js";
import type { BrowserChallenge } from "../../shared/browser-challenge.js";
import { browserControlLifecycle } from "./browser-control-lifecycle.js";
import { subscribeBrowserGuestDestroyed, type BrowserLifecycleGuest } from "./browser-guest-lifecycle.js";
import { setBrowserPopupNavigation } from "./browser-popup-navigation.js";
import { browserLayoutReady } from "./browser-layout-probe.js";
import { createBrowserTabActivity, holdBrowserTabPainting } from "./browser-tab-activity.js";
import { gateBrowserSiteNavigation, type BrowserSiteNavigationGate } from "./browser-site-navigation.js";
import { stageBrowserUpload, type BrowserUploadPickerRequest, type BrowserUploadResult, type BrowserUploadSelection } from "./browser-upload.js";
import type { WebContents } from "electron";
import type {
  BrowserActionTab,
  BrowserEvalResult,
  BrowserPageActions,
  BrowserPageFetchOptions,
  BrowserSnapshotOptions,
} from "../../tools/browser-tools.js";
import { evaluateBrowserExpression } from "./browser-eval.js";
import { executeBrowserPageFetch } from "./browser-page-fetch.js";
import { OBSERVATION_LIMITS, type BrowserObservationElement } from "../../shared/agent-observation.js";
import { validateExternalUrl } from "../../shared/external-url.js";
import { browserOrigin, type BrowserClickOptions, type BrowserModifierKey, type BrowserMouseButton, type BrowserPageReadiness, type BrowserPageSnapshot } from "../../shared/browser-tools.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { runWithCeiling } from "../../tools/executor-ceiling.js";
import type { BrowserMouseExpectation, TouchDeliveryReport } from "./browser-tab-registry.js";
import { captureAgentPreview, type AgentPreviewHost } from "./browser-agent-preview.js";
import {
  activationPath, BrowserActionError, collectSameOriginChildFrames, type DomNode as ActivationDomNode, frameDocumentPath, frameTree, mainDocumentContainsNode, nodeAttributes, ownPageSession, releasePageSession, sameOriginFrameContainsNode, sameOriginSubframeDocumentContainsNode, sensitiveFieldReason, throwIfAborted, withGuardedAction, type ActionTarget, type GuardedActionTarget, type CdpSession, type FrameTree,
} from "./browser-action-guard.js";
import { browserDragData, type BrowserDragData } from "./browser-drag-data.js";
import { readablePageText } from "./browser-page-text.js";
import { READ_NATIVE_OPTIONS, SELECT_NATIVE_OPTION } from "./browser-select-script.js";
import {
  BROWSER_ACTION_WORLD,
  clearSomOverlayParameters,
  SYNC_CONTROLLED_INPUT_VALUE,
  pageHasFocusParameters,
  readEditableTextParameters,
  shadowHitTestParameters,
  syncControlledInputParameters,
  waitForDomSettleParameters,
  waitForTextMutationParameters,
} from "./browser-action-scripts.js";
export { BrowserActionError, DialogOpenError, sensitiveFieldReason, type ActionTarget, type CdpSession } from "./browser-action-guard.js";

// Chrome DevTools Protocol modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8.
const MODIFIER_BITS: Readonly<Record<Exclude<BrowserModifierKey, "Primary">, number>> = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
};

/** Converts symbolic modifier keys to CDP input bitmask (Primary -> Meta(4) on macOS, Control(2) elsewhere). */
export function modifierMask(
  modifiers: readonly BrowserModifierKey[] | undefined,
  platform: NodeJS.Platform = process.platform,
): number {
  if (!modifiers || modifiers.length === 0) return 0;
  let mask = 0;
  for (const key of modifiers) {
    if (key === "Primary") mask |= platform === "darwin" ? 4 : 2;
    else mask |= MODIFIER_BITS[key] ?? 0;
  }
  return mask;
}
import { dismissedPageDialogs } from "./browser-page-dialogs.js";
import {
  browserRefs,
  SNAPSHOT_MAX_NODES,
  SNAPSHOT_MAX_CHARS,
  projectSnapshotNode,
  findByFingerprint,
  otherMatchesInfo,
  pageKey,
  roleAndName,
  type AXNode,
  type BrowserRefTable,
  type SameOriginFrameSnapshot,
} from "./browser-snapshot.js";
import { captureDomSnapshot, domSnapshotToAXNodes } from "./browser-dom-snapshot.js";

interface PageSession extends CdpSession {
  assertCurrent(): void;
}

const attached = new WeakMap<WebContents, Promise<PageSession>>();
const sessionGenerations = new WeakMap<WebContents, object>();

// Cache only the current debugger connection; a detached connection cannot own later page input.
async function cdpFor(guest: WebContents, signal: AbortSignal, onTrackingStarted: () => void): Promise<PageSession> {
  throwIfAborted(signal);
  const existing = attached.get(guest);
  if (existing) {
    const session = await existing;
    session.assertCurrent();
    return session;
  }
  const generation = {};
  sessionGenerations.set(guest, generation);
  const debuggerApi = guest.debugger;
  const eventSubscriptions = new Set<() => void>();
  let unsubscribeDestroyed = () => {};
  const invalidate = (): void => {
    if (sessionGenerations.get(guest) === generation) {
      sessionGenerations.delete(guest);
      attached.delete(guest);
      releasePageSession(guest);
      for (const unsubscribe of eventSubscriptions) unsubscribe();
      siteGates.get(guest)?.();
      siteGates.delete(guest);
      actionNavigations.get(guest)?.stop();
      actionNavigations.delete(guest);
    }
    debuggerApi.removeListener("detach", invalidate);
    unsubscribeDestroyed();
  };
  const assertCurrent = (): void => {
    if (sessionGenerations.get(guest) !== generation || guest.isDestroyed()) {
      throw new BrowserActionError("debugger-unavailable", "the page debugger session ended; try again");
    }
  };
  debuggerApi.once("detach", invalidate);
  unsubscribeDestroyed = subscribeBrowserGuestDestroyed(guest, invalidate);
  const pending = Promise.resolve().then(() => {
    assertCurrent();
    return attachCdp(guest, signal, onTrackingStarted, assertCurrent, eventSubscriptions);
  });
  attached.set(guest, pending);
  try {
    const session = await pending;
    assertCurrent();
    ownPageSession(guest);
    return session;
  } catch (err) {
    invalidate();
    throw err;
  }
}

async function attachCdp(guest: WebContents, signal: AbortSignal, onTrackingStarted: () => void, assertCurrent: () => void, eventSubscriptions: Set<() => void>): Promise<PageSession> {
  let pageDebugger: WebContents["debugger"];
  try {
    pageDebugger = guest.debugger;
    if (!pageDebugger.isAttached()) pageDebugger.attach("1.3");
  } catch (err) {
    throw new BrowserActionError(
      "debugger-unavailable",
      `cannot control this tab (${(err as Error).message}); close its developer tools and try again`,
    );
  }
  // The guest's native property becomes unreadable at destruction; its session still owns listener cleanup.
  const session: PageSession = {
    assertCurrent,
    captureKey: guest,
    clearDeviceMetrics: async () => {
      if (guest.isDestroyed()) return;
      assertCurrent();
      await pageDebugger.sendCommand("Emulation.clearDeviceMetricsOverride");
      assertCurrent();
    },
    send: async (method, params) => {
      assertCurrent();
      const result = await pageDebugger.sendCommand(method, params ?? {}) as unknown;
      assertCurrent();
      return result;
    },
    onEvent: (listener) => {
      assertCurrent();
      const onMessage = (_event: unknown, method: string, params: Record<string, unknown>) => listener(method, params);
      pageDebugger.on("message", onMessage);
      const unsubscribe = () => {
        pageDebugger.removeListener("message", onMessage);
        eventSubscriptions.delete(unsubscribe);
      };
      eventSubscriptions.add(unsubscribe);
      return unsubscribe;
    },
  };
  await Promise.all([
    session.send("DOM.enable"),
    session.send("Accessibility.enable"),
    session.send("Page.enable"),
  ]);
  throwIfAborted(signal);
  assertCurrent();
  // Establish this epoch before approval seals its document identity.
  onTrackingStarted();
  return session;
}

async function fullTree(cdp: CdpSession, frameId?: string): Promise<AXNode[]> {
  const result = (frameId !== undefined
    ? await cdp.send("Accessibility.getFullAXTree", { frameId })
    : await cdp.send("Accessibility.getFullAXTree")) as { nodes?: AXNode[] };
  return result.nodes ?? [];
}

function isProbeRecord(value: unknown, marker: string): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (value as Record<string, unknown>)[marker] === true;
}

async function resolveActionContextId(cdp: CdpSession, frameId?: string): Promise<number> {
  const targetFrameId = frameId ?? (await frameTree(cdp)).frame.id;
  const ctx = await cdp.send("Page.createIsolatedWorld", {
    frameId: targetFrameId,
    worldName: BROWSER_ACTION_WORLD,
  }) as { executionContextId?: number };
  if (typeof ctx.executionContextId !== "number" || !Number.isInteger(ctx.executionContextId)) {
    throw new BrowserActionError("wrong-input-target", "isolated browser action context is unavailable");
  }
  return ctx.executionContextId;
}

async function tryDomSettle(cdp: CdpSession, frameId?: string, maxMs = 500): Promise<boolean> {
  try {
    const contextId = await resolveActionContextId(cdp, frameId);
    const result = await cdp.send("Runtime.callFunctionOn", waitForDomSettleParameters(contextId, maxMs)) as {
      result?: { value?: unknown };
      exceptionDetails?: unknown;
    };
    return !result.exceptionDetails && isProbeRecord(result.result?.value, "__aveSettleProbe");
  } catch (err) {
    if (err instanceof BrowserActionError && ["document-changed", "cancelled", "tab-gone", "debugger-unavailable"].includes(err.code)) {
      throw err;
    }
    return false;
  }
}

/** A named content node is sufficient; a document title or empty layout is not. */
export async function settlePageContent(cdp: CdpSession, signal: AbortSignal, assertAllowed: () => void = () => {}): Promise<void> {
  const outcome = await runWithCeiling(async boundedSignal => {
    for (;;) {
      throwIfAborted(boundedSignal);
      assertAllowed();
      const nodes = await fullTree(cdp);
      throwIfAborted(boundedSignal);
      assertAllowed();
      if (nodes.some(node => !node.ignored && ["heading", "link", "button", "StaticText", "textbox"].includes(String(node.role?.value))
        && typeof node.name?.value === "string" && node.name.value.trim().length > 0)) return;
      await sleep(SETTLE_POLL_MS, boundedSignal);
    }
  }, TOOL_TIMEOUT_POLICY.browserContentSettleMs, signal, "browser content readiness");
  throwIfAborted(signal);
  assertAllowed();
  if (!outcome.ok && outcome.reason !== "ceiling") throw outcome.error;
}

/**
 * Bring a newly committed document to the point a read can use it: named content within `browserContentSettleMs`, then a bounded DOM
 * settle. Both bounds proceed when reached; a cancelled wait, a closed tab or a refused site still stop the caller.
 */
async function settleNewDocument(cdp: CdpSession, signal: AbortSignal, assertAllowed: () => void): Promise<void> {
  await settlePageContent(cdp, signal, assertAllowed);
  await tryDomSettle(cdp, undefined, 500).catch((err: unknown) => {
    throwIfAborted(signal);
    assertAllowed();
    if (err instanceof BrowserActionError && err.code === "debugger-unavailable") throw err;
    return false;
  });
}

async function readSelectOptionsForNodes(
  cdp: CdpSession,
  nodes: readonly AXNode[],
  signal: AbortSignal,
  frameId: string,
): Promise<Map<number, NativeOption[]>> {
  const nativeSelectOptions = new Map<number, NativeOption[]>();
  // Share only a valid world within this frame. Later controls may change
  // while a read is pending, so resolve, read and release each one in order.
  let executionContextId: number | undefined;
  let remaining = 12;
  for (const node of nodes) {
    if (node.role?.value !== "combobox" || node.backendDOMNodeId === undefined) continue;
    throwIfAborted(signal);
    const id = node.backendDOMNodeId;
    try {
      executionContextId ??= await resolveActionContextId(cdp, frameId);
      const { options } = await readNativeOptionsInContext(cdp, id, signal, executionContextId);
      nativeSelectOptions.set(id, options.map(({ value, label, disabled }) => ({ value, label: label.slice(0, 200), disabled })));
    } catch (err) {
      if (!(err instanceof BrowserActionError) || !["not-native-select", "ambiguous-select", "wrong-input-target"].includes(err.code)) throw err;
    }
    if (--remaining === 0) break;
  }
  return nativeSelectOptions;
}

export async function snapshot(
  target: ActionTarget,
  options: BrowserSnapshotOptions,
  refs: BrowserRefTable = browserRefs,
): Promise<BrowserPageSnapshot> {
  throwIfAborted(target.signal);
  let nodes: AXNode[] = [];
  let axError: unknown;
  let remaining = SNAPSHOT_MAX_NODES;
  let textBudget = SNAPSHOT_MAX_CHARS * 4;
  let remainingEdges = SNAPSHOT_MAX_NODES;
  let collectionTruncated = false;
  const collect = async (frameId?: string): Promise<AXNode[]> => {
    // The protocol accepts depth and frameId only. Bound the first response
    // by index, including child links, before indexing nodes or rendering refs.
    const result = await target.cdp.send("Accessibility.getFullAXTree", { depth: Math.min(128, remaining), ...(frameId ? { frameId } : {}) }) as { nodes?: AXNode[] };
    const raw = result.nodes ?? [];
    if (raw.length > remaining) collectionTruncated = true;
    const kept: AXNode[] = [];
    const limit = Math.min(raw.length, remaining);
    for (let index = 0; index < limit; index++) {
      const node = raw[index];
      if (!node) { collectionTruncated = true; break; }
      const projected = projectSnapshotNode(node, remainingEdges);
      textBudget -= projected.chars;
      if (textBudget < 0) { collectionTruncated = true; remaining = 0; break; }
      collectionTruncated ||= projected.truncated;
      remainingEdges -= projected.node.childIds?.length ?? 0;
      kept.push(projected.node);
      remaining--;
    }
    return kept;
  };
  const [axOutcome, frames] = await Promise.all([
    collect().catch((err: unknown) => { axError = err; return undefined; }),
    frameTree(target.cdp),
  ]);
  throwIfAborted(target.signal);
  const url = target.url();
  const mainOrigin = browserOrigin(frames.frame.url) ?? browserOrigin(url);
  const protocolChildOrigins: string[] = [];
  const descriptors: { frameId: string; loaderId: string; url: string; path: string }[] = [];
  const discover = (tree: FrameTree, depth = 0): void => {
    if (depth >= 32) { collectionTruncated = true; return; }
    for (const child of tree.childFrames ?? []) {
      if (protocolChildOrigins.length >= 128) { collectionTruncated = true; break; }
      protocolChildOrigins.push(browserOrigin(child.frame.url) ?? "opaque origin");
      const path = mainOrigin && descriptors.length < 8 && frameDocumentPath(frames, child.frame.id, mainOrigin);
      if (path) descriptors.push({ frameId: child.frame.id, loaderId: child.frame.loaderId, url: child.frame.url, path });
      discover(child, depth + 1);
    }
  };
  discover(frames);
  if (axOutcome?.some((entry) => !entry.ignored)) {
    nodes = axOutcome;
  } else {
    const fallback = await captureDomSnapshot(target.cdp, frames.frame.id).catch(() => undefined);
    if (fallback && fallback.nodes.length > 0) {
      nodes = domSnapshotToAXNodes(fallback, target.title());
      remaining = SNAPSHOT_MAX_NODES - nodes.length;
      collectionTruncated ||= fallback.truncated;
    } else if (axError !== undefined) {
      throw axError;
    } else {
      nodes = axOutcome ?? [];
    }
  }
  const nativeSelectOptions = await readSelectOptionsForNodes(target.cdp, nodes, target.signal, frames.frame.id);
  const sameOriginFrames: SameOriginFrameSnapshot[] = [];
  // A single budget covers the top document and all children. Never start a
  // fresh full-tree request once an earlier frame exhausted that budget.
  for (const descriptor of descriptors) {
    if (remaining <= 0) { collectionTruncated = true; break; }
    const { frameId, loaderId, url, path } = descriptor;
    const current = async () => {
      throwIfAborted(target.signal);
      return mainOrigin && frameDocumentPath(await frameTree(target.cdp), frameId, mainOrigin) === path;
    };
    if (!await current()) continue;
    try {
      const frameNodes = await collect(frameId);
      if (!await current() || !frameNodes.some(entry => !entry.ignored)) continue;
      const frameSelectOptions = await readSelectOptionsForNodes(target.cdp, frameNodes, target.signal, frameId);
      if (!await current()) continue;
      sameOriginFrames.push({ frameId, loaderId, url, nodes: frameNodes, nativeSelectOptions: frameSelectOptions });
    } catch (err) {
      throwIfAborted(target.signal);
      if (err instanceof BrowserActionError) throw err;
    }
  }
  const includedOriginCounts = new Map<string, number>();
  for (const frame of sameOriginFrames) {
    const key = browserOrigin(frame.url) ?? "opaque origin";
    includedOriginCounts.set(key, (includedOriginCounts.get(key) ?? 0) + 1);
  }
  const rawOrigins = target.iframeOrigins?.().slice(0, 128) ?? protocolChildOrigins;
  const iframeOrigins: string[] = [];
  for (const item of rawOrigins) {
    const count = includedOriginCounts.get(item) ?? 0;
    if (count > 0) includedOriginCounts.set(item, count - 1);
    else iframeOrigins.push(item);
  }
  return { url, title: target.title(), ...refs.render(target.tabId, url, nodes, {
    ...options, collectionTruncated, nativeSelectOptions, iframeOrigins, sameOriginFrames, loaderId: frames.frame.loaderId,
    documentId: target.documentId?.(), handbackGeneration: target.handbackGeneration,
  }) };
}

export async function screenshot(
  initialTarget: ActionTarget,
  maxMs: number = TOOL_TIMEOUT_POLICY.browserCaptureMs,
  options: BrowserScreenshotOptions = {},
  refs: BrowserRefTable = browserRefs,
  pixelRatio = 1,
) {
  return runBrowserCapture(initialTarget.signal, maxMs, (operation) => captureScreenshot(initialTarget, operation, options, refs, pixelRatio));
}

const MAX_SOM_BOXES = 80;
const SOM_QUERY_BATCH = 16;

async function collectSomBoxes(
  cdp: CdpSession,
  target: Pick<ActionTarget, "tabId" | "url" | "documentId">,
  viewport: CaptureViewport,
  refs: BrowserRefTable,
): Promise<SomBox[]> {
  const candidates = refs.listForTab(target.tabId, target.url(), target.documentId?.()).slice(0, MAX_SOM_BOXES);
  const boxes: SomBox[] = [];
  for (let offset = 0; offset < candidates.length; offset += SOM_QUERY_BATCH) {
    const chunk = candidates.slice(offset, offset + SOM_QUERY_BATCH);
    const settled = await Promise.all(chunk.map(async (entry) => {
      try {
        const described = await cdp.send("DOM.getBoxModel", { backendNodeId: entry.backendNodeId }) as { model?: { border?: number[] } };
        const border = described.model?.border;
        if (border?.length !== 8 || !border.every(Number.isFinite)) return null;
        const xs = [border[0] ?? 0, border[2] ?? 0, border[4] ?? 0, border[6] ?? 0];
        const ys = [border[1] ?? 0, border[3] ?? 0, border[5] ?? 0, border[7] ?? 0];
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        if (maxX <= 0 || maxY <= 0 || minX >= viewport.clientWidth || minY >= viewport.clientHeight) return null;
        const left = Math.max(0, Math.round(minX));
        const top = Math.max(0, Math.round(minY));
        const width = Math.max(0, Math.min(viewport.clientWidth, Math.round(maxX)) - left);
        const height = Math.max(0, Math.min(viewport.clientHeight, Math.round(maxY)) - top);
        return width > 0 && height > 0 ? { ref: entry.ref, x: left, y: top, width, height } satisfies SomBox : null;
      } catch {
        return null;
      }
    }));
    for (const box of settled) if (box) boxes.push(box);
  }
  return boxes;
}

async function captureScreenshot(
  initialTarget: ActionTarget, operation: BrowserCaptureOperation, options: BrowserScreenshotOptions,
  refs: BrowserRefTable, pixelRatio: number,
): Promise<BrowserScreenshot> {
  const target: ActionTarget = { ...initialTarget, signal: operation.signal, cdp: {
    ...initialTarget.cdp,
    send: async (method, params) => {
      operation.signal.throwIfAborted();
      return operation.wait(initialTarget.cdp.send(method, params));
    },
  } };
  const parsed = parseBrowserScreenshotOptions(options);
  if (!parsed) throw new BrowserActionError("invalid-capture", "use one capture mode; clip requires finite non-negative x/y and positive width/height");
  let clip = parsed.clip;
  let expectedViewport: CaptureViewport | undefined;
  if (parsed.ref !== undefined) {
    const backendNodeId = await resolveRef(target, parsed.ref, refs);
    const before = await target.cdp.send("Page.getLayoutMetrics") as { cssVisualViewport?: CaptureViewport };
    assertCaptureViewport(before.cssVisualViewport);
    expectedViewport = { ...before.cssVisualViewport };
    let border: number[] | undefined;
    try {
      const result = await target.cdp.send("DOM.getBoxModel", { backendNodeId }) as { model?: { border?: number[] } };
      border = result.model?.border;
    } catch (error) {
      throwIfAborted(target.signal);
      if (error instanceof BrowserActionError) throw error;
      throw new BrowserActionError("stale-ref", "the element has no capture bounds; take a new browser.snapshot()");
    }
    throwIfAborted(target.signal);
    if (border?.length !== 8 || !border.every(Number.isFinite)) throw new BrowserActionError("screenshot-unavailable", "the element has no visible capture bounds");
    const after = await target.cdp.send("Page.getLayoutMetrics") as typeof before;
    assertCaptureViewport(after.cssVisualViewport, expectedViewport);
    const xs = border.filter((_value, index) => index % 2 === 0), ys = border.filter((_value, index) => index % 2 === 1);
    clip = { x: Math.min(...xs) + expectedViewport.pageX, y: Math.min(...ys) + expectedViewport.pageY,
      width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    if (await resolveRef(target, parsed.ref, refs) !== backendNodeId) throw new BrowserActionError("stale-ref", "the element changed during capture; take a new browser.snapshot()");
  }
  let overlayContextId: number | undefined;
  let annotatedRefs: number | undefined;
  try {
    if (parsed.annotate === true) {
      const viewportMetrics = expectedViewport
        ? { cssVisualViewport: expectedViewport }
        : await target.cdp.send("Page.getLayoutMetrics") as { cssVisualViewport?: CaptureViewport };
      assertCaptureViewport(viewportMetrics.cssVisualViewport, expectedViewport);
      expectedViewport ??= { ...viewportMetrics.cssVisualViewport };
      const boxes = await collectSomBoxes(target.cdp, target, expectedViewport, refs);
      if (boxes.length > 0) {
        const contextId = await captureScrollContext(target.cdp);
        overlayContextId = contextId;
        throwIfAborted(operation.signal);
        const rendered = await renderCaptureSomOverlay(target.cdp, contextId, boxes);
        annotatedRefs = rendered;
      } else {
        annotatedRefs = 0;
      }
    }
    const shot = await captureBrowserPage(
      initialTarget.cdp,
      operation.signal,
      {
        ...(parsed.fullPage !== undefined ? { fullPage: parsed.fullPage } : {}),
        ...(clip ? { clip } : {}),
        ...(parsed.format !== undefined ? { format: parsed.format } : {}),
        ...(parsed.quality !== undefined ? { quality: parsed.quality } : {}),
      },
      pixelRatio,
      undefined,
      initialTarget.captureViewport,
      operation,
      expectedViewport,
    );
    return annotatedRefs === undefined ? shot : { ...shot, annotatedRefs };
  } finally {
    if (overlayContextId !== undefined) {
      await clearCaptureSomOverlay(initialTarget.cdp, overlayContextId).catch(() => {});
    }
  }
}

const WAIT_POLL_MS = 250;
const WAIT_MAX_MS = TOOL_TIMEOUT_POLICY.browserWaitMaxMs;

// Ends at `ms`, or at once when `signal` is aborted, including one aborted before the call.
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

// Wait for `text` to appear on the page, or for `timeMs`.
async function waitFor(
  target: ActionTarget,
  options: { text?: string; timeMs?: number },
  downloadSettled?: (settled: () => void) => () => void,
): Promise<{ found: boolean; waitedMs: number }> {
  const started = Date.now();
  const limit = Math.min(options.timeMs ?? WAIT_MAX_MS, WAIT_MAX_MS);
  if (downloadSettled) {
    // Ends when the page reports that a download ended, or at the agent's own limit, whichever is first.
    const ended = new AbortController();
    const signal = AbortSignal.any([target.signal, ended.signal]);
    let found = false;
    const stop = downloadSettled(() => { found = true; ended.abort(); });
    await sleep(limit, signal);
    stop();
    throwIfAborted(target.signal);
    return { found, waitedMs: Date.now() - started };
  }
  if (options.text === undefined) {
    await sleep(limit, target.signal);
    throwIfAborted(target.signal);
    return { found: false, waitedMs: Date.now() - started };
  }
  const mutated = await tryWaitForTextMutation(target, options.text, limit);
  if (mutated !== undefined) {
    throwIfAborted(target.signal);
    return { found: mutated, waitedMs: Date.now() - started };
  }
  for (;;) {
    throwIfAborted(target.signal);
    await target.cdp.send("DOM.getDocument", { depth: 0 });
    const search = await target.cdp.send("DOM.performSearch", { query: options.text }) as { searchId: string; resultCount: number };
    await target.cdp.send("DOM.discardSearchResults", { searchId: search.searchId });
    if (search.resultCount > 0) return { found: true, waitedMs: Date.now() - started };
    if (Date.now() - started >= limit) return { found: false, waitedMs: Date.now() - started };
    await sleep(WAIT_POLL_MS, target.signal);
  }
}

async function tryWaitForTextMutation(target: ActionTarget, query: string, limitMs: number): Promise<boolean | undefined> {
  try {
    const contextId = await resolveActionContextId(target.cdp, target.initialFrameId);
    const result = await target.cdp.send("Runtime.callFunctionOn", waitForTextMutationParameters(contextId, query, limitMs)) as {
      result?: { value?: unknown };
      exceptionDetails?: unknown;
    };
    if (!result.exceptionDetails && isProbeRecord(result.result?.value, "__aveWaitProbe")) {
      return Boolean(result.result.value.found);
    }
    return undefined;
  } catch (err) {
    if (err instanceof BrowserActionError && ["document-changed", "cancelled", "tab-gone", "debugger-unavailable"].includes(err.code)) {
      throw err;
    }
    return undefined;
  }
}

// Validate snapshot ownership and document identity without reading the accessibility tree.
async function boundRef(target: ActionTarget, ref: string, refs: BrowserRefTable) {
  const entry = refs.get(ref);
  if (!entry || entry.tabId !== target.tabId) {
    throw new BrowserActionError("unknown-ref", `ref ${ref} is not from this tab; take a browser.snapshot() of it first`);
  }
  if (entry.handbackGeneration !== target.handbackGeneration) {
    throw new BrowserActionError("stale-ref", `ref ${ref} is from before the user returned control; take a fresh browser.snapshot() and use its refs`);
  }
  if (entry.pageUrl !== pageKey(target.url())) {
    throw new BrowserActionError("stale-ref", `ref ${ref} is stale: the tab has navigated since the snapshot; take a new browser.snapshot()`);
  }
  if (entry.loaderId !== undefined || entry.frameId !== undefined) {
    const tree = entry.frameId !== undefined || target.initialLoaderId === undefined
      ? await frameTree(target.cdp)
      : undefined;
    if (entry.loaderId !== undefined) {
      const currentLoaderId = target.initialLoaderId ?? tree?.frame.loaderId;
      if (entry.loaderId !== currentLoaderId) {
        throw new BrowserActionError("stale-ref", `ref ${ref} belongs to a previous document; take a new browser.snapshot()`);
      }
    }
    if (entry.frameId !== undefined) {
      const origin = browserOrigin(target.url());
      const currentChildLoader = origin && tree ? collectSameOriginChildFrames(tree, origin).get(entry.frameId) : undefined;
      if (!currentChildLoader || currentChildLoader !== entry.frameLoaderId) {
        throw new BrowserActionError("stale-ref", `ref ${ref} belongs to a previous or cross-origin frame; take a new browser.snapshot()`);
      }
    }
  }
  if (entry.documentId !== undefined && entry.documentId !== target.documentId?.()) {
    throw new BrowserActionError("stale-ref", `ref ${ref} belongs to a previous document; take a new browser.snapshot()`);
  }
  return entry;
}

// The live DOM node a ref names. Fails clearly when the ref is from another tab or page, or its element is gone; follows a re-render that replaced the
// element with an identical one (same role and accessible name, unique).
export async function resolveRef(target: ActionTarget, ref: string, refs: BrowserRefTable = browserRefs): Promise<number> {
  const entry = await boundRef(target, ref, refs);
  const current = await nodeRoleAndName(target.cdp, entry.backendNodeId);
  if (current && current.role === entry.role && current.name === entry.name) return entry.backendNodeId;
  const full = await fullTree(target.cdp, entry.frameId);
  const moved = findByFingerprint(full, entry.role, entry.name, entry.nth, entry.siblingCount);
  if (moved !== undefined) {
    refs.rebind(ref, moved);
    return moved;
  }
  const hint = otherMatchesInfo(full, entry.role, entry.name);
  throw new BrowserActionError(
    "stale-ref",
    `ref ${ref} is stale: the ${entry.role.slice(0, 200)}${entry.name ? ` "${entry.name.slice(0, 200)}"` : ""} it named is no longer on the page; take a new browser.snapshot()${hint ? ` (${hint})` : ""}`,
  );
}

async function nodeRoleAndName(cdp: CdpSession, backendNodeId: number): Promise<{ role: string; name: string } | undefined> {
  try {
    const result = await cdp.send("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: false }) as { nodes?: AXNode[] };
    return roleAndName(result.nodes?.find((node) => node.backendDOMNodeId === backendNodeId) ?? result.nodes?.[0]);
  } catch {
    // The node is gone: CDP rejects an unknown backend node id.
    return undefined;
  }
}

function firstProjectedQuad(quads: readonly number[][] | undefined, viewport?: { readonly width: number; readonly height: number }): { x: number; y: number } | undefined {
  for (const candidate of quads ?? []) {
    const projected = projectPointIntoQuad(candidate, viewport);
    if (projected) return projected;
  }
  return undefined;
}

function pointWithinViewport(point: { readonly x: number; readonly y: number }, viewport?: { readonly width: number; readonly height: number }): boolean {
  return viewport !== undefined && point.x >= 0 && point.y >= 0 && point.x < viewport.width && point.y < viewport.height;
}

async function centerOf(cdp: CdpSession, backendNodeId: number, frameId?: string, checkStability = false): Promise<{ x: number; y: number }> {
  const [metrics, quads] = await Promise.all([
    cdp.send("Page.getLayoutMetrics") as Promise<{ cssVisualViewport?: { clientWidth?: number; clientHeight?: number } }>,
    cdp.send("DOM.getContentQuads", { backendNodeId }) as Promise<{ quads?: number[][] }>,
  ]);
  const vw = metrics.cssVisualViewport?.clientWidth;
  const vh = metrics.cssVisualViewport?.clientHeight;
  const viewport = typeof vw === "number" && typeof vh === "number" && vw > 0 && vh > 0
    ? { width: vw, height: vh } : undefined;
  let point = firstProjectedQuad(quads.quads);
  if (!point || (viewport && !pointWithinViewport(point, viewport))) {
    await cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
    point = await visibleCenter(cdp, backendNodeId);
  }
  if (checkStability) {
    const settled = await tryDomSettle(cdp, frameId, 120);
    if (settled) {
      const second = await visibleCenter(cdp, backendNodeId);
      if (Math.abs(second.x - point.x) > 1 || Math.abs(second.y - point.y) > 1) {
        await tryDomSettle(cdp, frameId, 120);
        point = await visibleCenter(cdp, backendNodeId);
      } else {
        point = second;
      }
    }
  }
  return point;
}

async function describeObscuringHit(target: ActionTarget, x: number, y: number): Promise<string | undefined> {
  try {
    target.assertCurrent?.(false);
    const contextId = await resolveActionContextId(target.cdp, target.initialFrameId);
    const result = await target.cdp.send("Runtime.callFunctionOn", shadowHitTestParameters(contextId, x, y)) as {
      result?: { value?: unknown };
      exceptionDetails?: unknown;
    };
    if (result.exceptionDetails || !isProbeRecord(result.result?.value, "__aveHitProbe")) return undefined;
    const tag = typeof result.result.value.tag === "string" ? result.result.value.tag : "";
    if (!tag) return undefined;
    const id = typeof result.result.value.id === "string" && result.result.value.id ? `#${result.result.value.id}` : "";
    const role = typeof result.result.value.role === "string" && result.result.value.role ? ` role=${result.result.value.role}` : "";
    const name = typeof result.result.value.name === "string" && result.result.value.name ? ` ${JSON.stringify(result.result.value.name.slice(0, 60))}` : "";
    const shadow = result.result.value.inShadow === true ? " [shadow]" : "";
    return `hit at (${x}, ${y}): <${tag}${id}>${role}${name}${shadow}`.slice(0, 160);
  } catch {
    return undefined;
  }
}

// Page-supplied semantics catch recognizable final actions; they cannot prove an arbitrary page's effects.
const MANUAL_ACTIVATION = /\b(?:pay(?:\s+now)?|buy\s+now|purchase|place\s+(?:an?\s+)?order|confirm\s+(?:payment|purchase|order|transfer)|(?:send|transfer)\s+(?:money|funds)|delete\s+permanently|permanently\s+delete|(?:delete|close|deactivate)\s+(?:(?:my|the|your)\s+)?account)\b|결제|구매|주문\s*확정|송금|영구\s*삭제|계정\s*삭제|회원\s*탈퇴/iu;
const MANUAL_FORM = /\b(?:checkout|payment|purchase|money\s+transfer)\b|결제|구매|송금|영구\s*삭제|계정\s*삭제|회원\s*탈퇴/iu;
const ACTIVATION_ROLES: ReadonlySet<string> = new Set(["button", "link", "menuitem"]);

function partialActivationTree(partialNodes: readonly AXNode[], backendNodeId: number): { nodes: readonly AXNode[]; target: AXNode } | undefined {
  const target = partialNodes.find((entry) => entry.backendDOMNodeId === backendNodeId);
  if (!target) return undefined;
  const byId = new Map(partialNodes.map((entry) => [entry.nodeId, entry]));
  const visited = new Set<string>();
  let cur: AXNode | undefined = target;
  let reachedRoot = false;
  let form: AXNode | undefined;
  while (cur && !visited.has(cur.nodeId)) {
    visited.add(cur.nodeId);
    if (!form && (cur.role?.value === "form" || cur.role?.value === "dialog")) form = cur;
    if (cur.parentId === undefined) {
      reachedRoot = true;
      break;
    }
    const parent = byId.get(cur.parentId);
    if (!parent) return undefined;
    cur = parent;
  }
  if (!reachedRoot) return undefined;
  if (form) {
    const queue = [form];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const node = queue.pop();
      if (!node) continue;
      if (seen.has(node.nodeId)) continue;
      seen.add(node.nodeId);
      for (const childId of node.childIds ?? []) {
        const child = byId.get(childId);
        if (!child) return undefined;
        queue.push(child);
      }
    }
  }
  return { nodes: partialNodes, target };
}

const DOM_BUTTON_INPUT_TYPES: ReadonlySet<string> = new Set(["submit", "button", "image", "reset"]);

function isDomActivationElement(node: ActivationDomNode): boolean {
  const tag = node.nodeName?.toUpperCase();
  const attrs = nodeAttributes(node);
  if (tag === "BUTTON" || tag === "A") return true;
  if (tag === "INPUT" && DOM_BUTTON_INPUT_TYPES.has((attrs.type ?? "").trim().toLowerCase())) return true;
  return ACTIVATION_ROLES.has((attrs.role ?? "").trim().toLowerCase());
}

// Form association uses the control's own tree. Neither a shadow boundary
// nor a frame boundary allows an ancestor or ID from a different tree.
function formOwner(path: ActivationDomNode[], index: number, formId: string | undefined): ActivationDomNode | undefined {
  let scope = path[index];
  for (let i = index + 1; i < path.length; i++) {
    const parent = path[i];
    if (!parent || !scope || !parent.children?.includes(scope)) break;
    scope = parent;
    if (formId === undefined && parent.nodeName === "FORM") return parent;
  }
  if (!formId || !scope) return undefined;
  const firstById = (node: ActivationDomNode): ActivationDomNode | undefined => {
    if (nodeAttributes(node).id === formId) return node;
    for (const child of node.children ?? []) {
      const match = firstById(child);
      if (match) return match;
    }
    return undefined;
  };
  const matched = firstById(scope);
  return matched?.nodeName === "FORM" ? matched : undefined;
}

function refuseManualSubmission(): never {
  throw new BrowserActionError("manual-submit-required", "refused: payment or irreversible submission is a user action; the user completes it themselves");
}

async function classifyClick(
  target: GuardedActionTarget, id: number, childFrameId: string | undefined, x: number, y: number,
  initialNodes?: readonly AXNode[],
): Promise<void> {
  const { root } = await target.cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root?: ActivationDomNode };
  const allowed = new Set(target.sameOriginFrames.keys());
  const present = childFrameId === undefined
    ? mainDocumentContainsNode(root, id)
    : sameOriginFrameContainsNode(root, childFrameId, id, allowed);
  if (!root || !present) {
    const hitDetail = await describeObscuringHit(target, x, y);
    throw new BrowserActionError("wrong-input-target",
      `the target coordinates fall outside the main document${hitDetail ? ` (${hitDetail})` : ""}`);
  }
  const path = activationPath(root, id, allowed);
  const controls: number[] = [];
  for (const [index, node] of path.entries()) {
    if (node.nodeName === "#document") break;
    if (index !== 0 && !isDomActivationElement(node)) continue;
    if (node.backendNodeId === undefined) refuseManualSubmission();
    const attrs = nodeAttributes(node);
    const type = attrs.type?.toLowerCase();
    const button = node.nodeName === "BUTTON";
    const input = node.nodeName === "INPUT";
    const submit = button
      ? type === "submit" || (type !== "button" && type !== "reset" && !("command" in attrs)
        && !("commandfor" in attrs) && path[index + 1]?.nodeName !== "SELECT")
      : input && (type === "submit" || type === "image");
    const owner = button || input ? formOwner(path, index, attrs.form) : undefined;
    if (owner && owner.backendNodeId === undefined) refuseManualSubmission();
    if (submit && owner) {
      const form = nodeAttributes(owner);
      if (MANUAL_FORM.test([form["aria-label"], form.title, form.name, form.id].join(" "))) refuseManualSubmission();
    }
    if (index !== 0) controls.push(node.backendNodeId);
  }
  await assertOrdinaryActivation(target.cdp, id, false, initialNodes, childFrameId, controls);
}

async function assertOrdinaryActivation(
  cdp: CdpSession,
  backendNodeId?: number,
  submitsForm = false,
  cachedNodes?: readonly AXNode[],
  frameId?: string,
  extraAncestorBackendIds: readonly number[] = [],
): Promise<number> {
  let nodes = cachedNodes;
  let node: AXNode | undefined;
  if (!nodes && backendNodeId !== undefined) {
    const partial = await cdp.send("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: true }) as { nodes?: AXNode[] };
    const resolved = partialActivationTree(partial.nodes ?? [], backendNodeId);
    if (resolved) {
      nodes = resolved.nodes;
      node = resolved.target;
    }
  }
  nodes ??= await fullTree(cdp, frameId);
  node ??= backendNodeId === undefined
    ? nodes.find((entry) => entry.role?.value !== "RootWebArea" && (entry.properties ?? []).some((property) => property.name === "focused" && property.value?.value === true))
    : nodes.find((entry) => entry.backendDOMNodeId === backendNodeId);
  if (!node || node.backendDOMNodeId === undefined) {
    throw new BrowserActionError("activation-unavailable", "cannot verify the current activation target; select an ordinary control explicitly");
  }
  const byId = new Map(nodes.map((entry) => [entry.nodeId, entry]));
  let manual = false;
  let hasActivationTarget = false;
  let form: AXNode | undefined;
  const checkedBackendIds = new Set<number>();

  const inspectBackendNode = async (id: number, axNode?: AXNode): Promise<void> => {
    if (checkedBackendIds.has(id)) return;
    checkedBackendIds.add(id);
    const attributes = await attributesOf(cdp, id);
    const identity = [axNode?.name?.value, attributes["aria-label"], attributes.title, attributes.value, attributes.name, attributes.id]
      .filter(Boolean)
      .join(" ");
    if (MANUAL_ACTIVATION.test(identity)) manual = true;
  };

  const inspectAxChain = async (start: AXNode): Promise<void> => {
    const visited = new Set<string>();
    let current: AXNode | undefined = start;
    while (current && !visited.has(current.nodeId)) {
      visited.add(current.nodeId);
      const role = String(current.role?.value ?? "");
      if (role === "form" || role === "dialog") form ??= current;
      if (ACTIVATION_ROLES.has(role)) {
        hasActivationTarget = true;
        if (current.backendDOMNodeId !== undefined) {
          await inspectBackendNode(current.backendDOMNodeId, current);
        } else if (MANUAL_ACTIVATION.test(String(current.name?.value ?? ""))) {
          manual = true;
        }
      }
      current = current.parentId === undefined ? undefined : byId.get(current.parentId);
    }
  };

  await inspectAxChain(node);
  for (const extraId of extraAncestorBackendIds) {
    hasActivationTarget = true;
    const matched = nodes.find((entry) => entry.backendDOMNodeId === extraId);
    if (matched) await inspectAxChain(matched);
    await inspectBackendNode(extraId, matched);
  }

  if (form && (submitsForm || hasActivationTarget)) {
    const children = new Map<string, AXNode[]>();
    for (const entry of nodes) {
      if (entry.parentId === undefined) continue;
      const siblings = children.get(entry.parentId) ?? [];
      siblings.push(entry);
      children.set(entry.parentId, siblings);
    }
    const pending = [form];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const entry = pending.pop()!;
      if (visited.has(entry.nodeId)) continue;
      visited.add(entry.nodeId);
      if (entry === form ? MANUAL_FORM.test(String(entry.name?.value ?? "")) : ACTIVATION_ROLES.has(String(entry.role?.value)) && MANUAL_ACTIVATION.test(String(entry.name?.value ?? ""))) manual = true;
      pending.push(...(children.get(entry.nodeId) ?? []));
    }
  }
  if (manual) refuseManualSubmission();
  return node.backendDOMNodeId;
}

function resolveClickOptions(clickInput?: readonly BrowserModifierKey[] | BrowserClickOptions): BrowserClickOptions {
  if (!clickInput) return {};
  return Array.isArray(clickInput) ? { modifiers: clickInput } : clickInput as BrowserClickOptions;
}

export async function click(target: ActionTarget, ref: string, refs: BrowserRefTable = browserRefs,
  onObservationTarget?: (element: BrowserObservationElement, downloadUrl?: string) => void,
  clickInput?: readonly BrowserModifierKey[] | BrowserClickOptions): Promise<void> {
  const clickOptions = resolveClickOptions(clickInput);
  return withGuardedAction(target, async (target) => {
    throwIfAborted(target.signal);
    const backendNodeId = await resolveRef(target, ref, refs);
    const targetFrameId = refs.get(ref)?.frameId;
    target.expectNode(backendNodeId, targetFrameId);
    if (onObservationTarget) {
      const attributes = await attributesOf(target.cdp, backendNodeId);
      const href = attributes.href;
      const candidate = href && URL.canParse(href, target.url()) ? new URL(href, target.url()).href : undefined;
      const download = candidate === undefined ? undefined : validateExternalUrl(candidate);
      onObservationTarget(observationElement(ref, refs, attributes, false), download?.ok ? download.url : undefined);
    }
    const activeFrameId = targetFrameId ?? target.initialFrameId;
    const { x, y } = await centerOf(target.cdp, backendNodeId, activeFrameId, true);
    throwIfAborted(target.signal);
    await target.injectInput(() => withPageFocus(target, async (initialNodes) => {
      try {
        return await desktopMouseClick(target, x, y, clickOptions, {
          id: backendNodeId, frameId: targetFrameId, initialNodes: targetFrameId === undefined ? initialNodes : undefined,
        });
      } catch (err) {
        if (err instanceof BrowserActionError && err.code === "wrong-input-target") {
          const hitDetail = await describeObscuringHit(target, x, y);
          if (hitDetail) throw new BrowserActionError("wrong-input-target", `${err.message} (${hitDetail})`);
        }
        throw err;
      }
    }));
  });
}

/** Guarded viewport-coordinate click: resolves DOM target at (x, y) inside the main or same-origin frame and verifies activation before dispatch. */
export async function clickAt(
  target: ActionTarget,
  x: number,
  y: number,
  clickInput?: readonly BrowserModifierKey[] | BrowserClickOptions,
): Promise<void> {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
    throw new BrowserActionError("bad-coordinates", "coordinates x and y must be finite non-negative numbers");
  }
  const clickOptions = resolveClickOptions(clickInput);
  return withGuardedAction(target, async (target) => {
    throwIfAborted(target.signal);
    const metrics = await target.cdp.send("Page.getLayoutMetrics") as {
      cssVisualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
    };
    const viewport = metrics.cssVisualViewport;
    if (viewport?.clientWidth === 0 || viewport?.clientHeight === 0) {
      throw new BrowserActionError("tab-not-laid-out", "the tab is not laid out; show the tab and retry");
    }
    const scrollX = viewport?.pageX;
    const scrollY = viewport?.pageY;
    const clientWidth = viewport?.clientWidth;
    const clientHeight = viewport?.clientHeight;
    if (typeof scrollX !== "number" || typeof scrollY !== "number"
      || typeof clientWidth !== "number" || typeof clientHeight !== "number"
      || !Number.isFinite(clientWidth) || !Number.isFinite(clientHeight) || clientWidth <= 0 || clientHeight <= 0) {
      throw new BrowserActionError("wrong-input-target", "the page viewport is unavailable");
    }
    if (x >= clientWidth || y >= clientHeight) {
      throw new BrowserActionError("out-of-viewport", "the requested coordinates are outside the visible viewport");
    }
    const vx = Math.floor(x);
    const vy = Math.floor(y);
    const hit = await target.cdp.send("DOM.getNodeForLocation", {
      x: Math.floor(x + scrollX),
      y: Math.floor(y + scrollY),
      includeUserAgentShadowDOM: true,
      ignorePointerEventsNone: false,
    }) as { backendNodeId?: number; frameId?: string };
    const hitFrameId = hit.frameId;
    const allowedFrame = hitFrameId !== undefined && (hitFrameId === target.initialFrameId || target.sameOriginFrames.has(hitFrameId));
    if (!allowedFrame || typeof hit.backendNodeId !== "number") {
      const hitDetail = await describeObscuringHit(target, vx, vy);
      throw new BrowserActionError(
        "wrong-input-target",
        `the target coordinates fall in another frame or have no element; take a new snapshot${hitDetail ? ` (${hitDetail})` : ""}`,
      );
    }
    const hitBackendNodeId = hit.backendNodeId;
    const childFrameId = hitFrameId === target.initialFrameId ? undefined : hitFrameId;
    target.expectNode(hitBackendNodeId, hitFrameId);
    throwIfAborted(target.signal);
    await target.injectInput(() => withPageFocus(target, async () => {
      try {
        return await desktopMouseClick(target, vx, vy, clickOptions, {
          id: hitBackendNodeId, frameId: childFrameId,
        });
      } catch (err) {
        if (err instanceof BrowserActionError && err.code === "wrong-input-target") {
          const hitDetail = await describeObscuringHit(target, vx, vy);
          if (hitDetail) throw new BrowserActionError("wrong-input-target", `${err.message} (${hitDetail})`);
        }
        throw err;
      }
    }));
  });
}

const FOCUS_POLL_MS = 25;
// How long one press waits for focus before pressing again.
const FOCUS_PRESS_WAIT_MS = 500;
const FOCUS_MAX_MS = TOOL_TIMEOUT_POLICY.browserFocusMaxMs;

async function pollUntil<T>(signal: AbortSignal, maxMs: number, probe: () => Promise<T | undefined>): Promise<T | undefined> {
  const started = Date.now();
  for (;;) {
    throwIfAborted(signal);
    const found = await probe();
    if (found !== undefined) return found;
    if (Date.now() - started >= maxMs) return undefined;
    await sleep(FOCUS_POLL_MS, signal);
  }
}

// Synthesized keyboard input silently drops without page focus; press, await accessibility focus, retry, then fail if focus never arrives.
async function pressForFocus(target: ActionTarget, x: number, y: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < FOCUS_MAX_MS) {
    await pressAt(target, x, y);
    if (await pollUntil(target.signal, FOCUS_PRESS_WAIT_MS, async () => (await pageHasFocus(target.cdp)) || undefined)) return;
  }
  throw new BrowserActionError("no-focus", "the page did not take keyboard focus, so nothing was typed; try again");
}

const RELEASE_MAX_MS = TOOL_TIMEOUT_POLICY.browserFocusReleaseMs;

// Restore focus after success or failure when the page did not initially own it; bounded restoration must still honor genuine user intervention.
async function withPageFocus<T>(
  target: ActionTarget,
  act: (initialNodes: readonly AXNode[] | undefined) => Promise<T>,
  initialTree?: { readonly hasFocus: boolean; readonly nodes: readonly AXNode[] },
): Promise<T> {
  let initialNodes: readonly AXNode[] | undefined;
  let hadFocus: boolean;
  if (initialTree) {
    initialNodes = initialTree.nodes;
    hadFocus = initialTree.hasFocus;
  } else {
    const probed = await tryPageFocusProbe(target.cdp, target.initialFrameId);
    if (probed !== undefined) {
      hadFocus = probed;
      initialNodes = undefined;
    } else {
      initialNodes = await fullTree(target.cdp);
      hadFocus = rootWebAreaHasFocus(initialNodes);
    }
  }
  try {
    await target.preparePageFocus?.();
    return await act(initialNodes);
  } finally {
    await target.releaseFocus(!hadFocus);
    if (!hadFocus) {
      // Not the action's signal: a cancelled action still hands focus back.
      await pollUntil(new AbortController().signal, RELEASE_MAX_MS, async () =>
        (await pageHasFocus(target.cdp, target.initialFrameId)) ? undefined : true).catch(() => undefined);
    }
  }
}

const MOUSE_BUTTON_BITS: Readonly<Record<BrowserMouseButton, number>> = {
  left: 1,
  right: 2,
  middle: 4,
};

// Convert CDP modifier bits (Alt=1, Ctrl=2, Meta=4, Shift=8) to Blink WebInputEvent::Modifiers (Shift=1, Ctrl=2, Alt=4, Meta=8).
function cdpModifiersToNativeMask(cdpMask: number): number {
  let native = 0;
  if ((cdpMask & 8) !== 0) native |= 1; // Shift
  if ((cdpMask & 2) !== 0) native |= 2; // Control
  if ((cdpMask & 1) !== 0) native |= 4; // Alt
  if ((cdpMask & 4) !== 0) native |= 8; // Meta
  return native;
}

async function desktopMouseClick(
  target: GuardedActionTarget,
  x: number,
  y: number,
  options: BrowserClickOptions,
  activation: { id: number; frameId: string | undefined; initialNodes?: readonly AXNode[] | undefined },
): Promise<void> {
  const button = options.button ?? "left";
  const clickCount = options.clickCount ?? 1;
  const finish = target.finishWithInput;
  const { id, frameId, initialNodes } = activation;
  target.guardClick(clickCount, hit => classifyClick(target, hit, frameId, x, y, hit === id ? initialNodes : undefined));
  if (button === "left" && clickCount === 1) {
    return pressAt(target, x, y, finish, options.modifiers);
  }
  const mask = modifierMask(options.modifiers);
  const modifierParam = mask > 0 ? { modifiers: mask } : {};
  const buttons = MOUSE_BUTTON_BITS[button];
  const runClick = target.mouseClick ?? target.pointerInput;
  for (let count = 1; count <= clickCount; count++) {
    await runClick.call(target, async () => {
      if (count === 1) {
        await target.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, ...modifierParam });
      }
      await target.cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button,
        buttons,
        clickCount: count,
        ...modifierParam,
      });
      const release = () => target.cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button,
        buttons: 0,
        clickCount: count,
        ...modifierParam,
      });
      if (count === clickCount) {
        await finish(release);
      } else {
        await release();
      }
    });
  }
}

async function pressAt(
  target: ActionTarget,
  x: number,
  y: number,
  finish = (dispatch: () => Promise<unknown>) => dispatch(),
  modifiers?: readonly BrowserModifierKey[],
): Promise<void> {
  const mask = modifierMask(modifiers);
  const modifierParam = mask > 0 ? { modifiers: mask } : {};
  await target.press(async () => {
    await target.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, ...modifierParam });
    await target.cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }], ...modifierParam });
    await finish(() => target.cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], ...modifierParam }));
  });
}

async function attributesOf(cdp: CdpSession, backendNodeId: number): Promise<Record<string, string>> {
  const result = await cdp.send("DOM.describeNode", { backendNodeId }) as { node?: ActivationDomNode };
  if (!result.node) throw new BrowserActionError("stale-ref", "the field is no longer available; take a new snapshot");
  return nodeAttributes(result.node);
}

function observationElement(ref: string, refs: BrowserRefTable, attributes: Readonly<Record<string, string>>,
  typing: boolean): BrowserObservationElement {
  const entry = refs.get(ref);
  if (!entry) throw new Error("Missing browser observation target");
  const credential = /pass(?:word|code)?|pwd|secret|token|api[-_ ]?key|credential|one[-_ ]?time|otp|security[-_ ]?code|비밀번호|암호|토큰|인증.?코드/i;
  const fieldIdentity = [attributes.type, attributes.autocomplete, attributes.name, attributes.id,
    attributes["aria-label"], attributes.placeholder, entry.role, entry.name].filter(Boolean).join(" ");
  const redacted = typing || ["textbox", "searchbox", "combobox", "spinbutton"].includes(entry.role)
    || sensitiveFieldReason(attributes) !== null || credential.test(fieldIdentity);
  return { ref, role: entry.role.slice(0, OBSERVATION_LIMITS.browserTextChars),
    name: redacted ? "" : entry.name.slice(0, OBSERVATION_LIMITS.browserTextChars), redacted };
}

async function syncControlledInput(target: ActionTarget, backendNodeId: number, value: string, frameId?: string): Promise<boolean> {
  const contextId = await resolveActionContextId(target.cdp, frameId ?? target.initialFrameId);
  const resolved = await target.cdp.send("DOM.resolveNode", { backendNodeId, executionContextId: contextId }) as { object: { objectId: string } };
  try {
    const result = await target.cdp.send("Runtime.callFunctionOn", syncControlledInputParameters(resolved.object.objectId, value)) as { result?: { value?: unknown }; exceptionDetails?: unknown };
    return !result.exceptionDetails && result.result?.value === true;
  } finally {
    await target.cdp.send("Runtime.releaseObject", { objectId: resolved.object.objectId }).catch(() => {});
  }
}

async function readEditableText(target: ActionTarget, backendNodeId: number, frameId?: string): Promise<string | null> {
  try {
    const contextId = await resolveActionContextId(target.cdp, frameId ?? target.initialFrameId);
    const resolved = await target.cdp.send("DOM.resolveNode", { backendNodeId, executionContextId: contextId }) as { object: { objectId: string } };
    try {
      const result = await target.cdp.send("Runtime.callFunctionOn", readEditableTextParameters(resolved.object.objectId)) as {
        result?: { value?: unknown };
        exceptionDetails?: unknown;
      };
      if (!result.exceptionDetails && isProbeRecord(result.result?.value, "__aveEditableProbe") && result.result.value.editable === true) {
        return typeof result.result.value.value === "string" ? collapse(result.result.value.value) : null;
      }
      return null;
    } finally {
      await target.cdp.send("Runtime.releaseObject", { objectId: resolved.object.objectId }).catch(() => {});
    }
  } catch (err) {
    if (err instanceof BrowserActionError && ["document-changed", "cancelled", "tab-gone", "debugger-unavailable"].includes(err.code)) {
      throw err;
    }
    return null;
  }
}

/** Whether a masked/formatted field kept all alphanumeric content from `typed`. */
export function inputMaskKeepsValue(typed: string, observed: string): boolean {
  if (!typed || !observed) return false;
  const strip = (raw: string) => raw.replace(/[\s\-/.,():$€£¥₩_]+/gu, "");
  const a = strip(typed);
  const b = strip(observed);
  return a.length > 0 && a === b;
}

function canHybridTypeLastChar(value: string): boolean {
  if (value.length < 2) return false;
  const code = value.charCodeAt(value.length - 1);
  return code >= 0x20 && code !== 0x7f && (code < 0xd800 || code > 0xdfff);
}

function matchesExpectedFieldValue(typed: string, observed: string | null): boolean {
  if (observed === null) return true;
  return observed === collapse(typed) || inputMaskKeepsValue(typed, observed);
}

async function readFieldForVerification(target: ActionTarget, backendNodeId: number, isContentEditable: boolean, frameId?: string): Promise<string | null> {
  const axVal = await fieldValue(target.cdp, backendNodeId);
  if (axVal !== null) return axVal;
  return isContentEditable ? readEditableText(target, backendNodeId, frameId) : null;
}

export async function type(
  target: ActionTarget,
  ref: string,
  value: string,
  options: { submit?: boolean },
  refs: BrowserRefTable = browserRefs,
  onObservationTarget?: (element: BrowserObservationElement, downloadUrl?: string) => void,
): Promise<void> {
  return withGuardedAction(target, async (target) => {
    throwIfAborted(target.signal);
    const backendNodeId = await resolveRef(target, ref, refs);
    const targetFrameId = refs.get(ref)?.frameId;
    target.expectNode(backendNodeId, targetFrameId);
    const attributes = await attributesOf(target.cdp, backendNodeId);
    const sensitive = sensitiveFieldReason(attributes);
    if (sensitive) {
      throw new BrowserActionError("sensitive-field", `refused: ${ref} is ${sensitive}; the user types those themselves`);
    }
    const isContentEditable = attributes.contenteditable === "" || attributes.contenteditable?.toLowerCase() === "true";
    let precheckedTree: { hasFocus: boolean; nodes: AXNode[] } | undefined;
    if (options.submit) {
      const nodes = await fullTree(target.cdp, targetFrameId);
      if (targetFrameId === undefined) precheckedTree = { hasFocus: rootWebAreaHasFocus(nodes), nodes };
      await assertOrdinaryActivation(target.cdp, backendNodeId, true, nodes, targetFrameId);
    }
    onObservationTarget?.(observationElement(ref, refs, attributes, true));
    const activeFrameId = targetFrameId ?? target.initialFrameId;
    const { x, y } = await centerOf(target.cdp, backendNodeId, activeFrameId, true);
    throwIfAborted(target.signal);
    await target.injectInput(() => withPageFocus(target, async () => {
      // Press to acquire real guest focus, then verify the field value and retry typing if focus moved; focus emulation cannot replace the press.
      let previousObserved: string | undefined;
      for (let attempt = 1; ; attempt++) {
        await pressForFocus(target, x, y);
        await target.cdp.send("DOM.focus", { backendNodeId });
        // Replace what the field holds: select all of it, then insert.
        await target.cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, commands: ["selectAll"] });
        await target.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
        const useHybrid = attempt >= 2 && previousObserved !== undefined && previousObserved !== "" && canHybridTypeLastChar(value);
        if (useHybrid) {
          const prefix = value.slice(0, -1);
          const lastChar = value.slice(-1);
          await target.cdp.send("Input.insertText", { text: prefix });
          await target.finishWithInput(async () => {
            await target.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: lastChar, text: lastChar });
            await target.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: lastChar });
          });
        } else {
          await target.finishWithInput(() => target.cdp.send("Input.insertText", { text: value }));
        }
        let lastObserved: string | null = null;
        const landed = await pollUntil(target.signal, TYPE_CHECK_MS, async () => {
          const now = await readFieldForVerification(target, backendNodeId, isContentEditable, activeFrameId);
          lastObserved = now;
          return matchesExpectedFieldValue(value, now) ? true : undefined;
        });
        if (landed) break;
        previousObserved = lastObserved ?? undefined;
        if (lastObserved !== null && (lastObserved !== "" || isContentEditable) && !matchesExpectedFieldValue(value, lastObserved)) {
          const liveAttributes = await attributesOf(target.cdp, backendNodeId);
          const liveSensitive = sensitiveFieldReason(liveAttributes);
          if (liveSensitive) {
            throw new BrowserActionError("sensitive-field", `refused: ${ref} is ${liveSensitive}; the user types those themselves`);
          }
          const synced = await syncControlledInput(target, backendNodeId, value, activeFrameId);
          if (synced && matchesExpectedFieldValue(value, await readFieldForVerification(target, backendNodeId, isContentEditable, activeFrameId))) break;
        }
        if (attempt >= TYPE_ATTEMPTS) {
          throw new BrowserActionError("not-typed", `the text did not reach ${ref} (the page kept losing focus); check the field and try again`);
        }
      }
      if (options.submit) {
        await assertOrdinaryActivation(target.cdp, backendNodeId, true, undefined, targetFrameId);
        await target.finishWithInput(() => dispatchKey(target.cdp, "Enter"));
      }
    }, precheckedTree));
  });
}

const TYPE_ATTEMPTS = 3;
const TYPE_CHECK_MS = 500;

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

// The field's current value as the accessibility tree reports it, whitespace collapsed like the snapshot's; null when the node reports no value at all
// (some editors), where typing cannot be checked.
async function fieldValue(cdp: CdpSession, backendNodeId: number): Promise<string | null> {
  const result = await cdp.send("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: false }) as { nodes?: AXNode[] };
  const node = result.nodes?.find((candidate) => candidate.backendDOMNodeId === backendNodeId) ?? result.nodes?.[0];
  const raw = node?.value?.value;
  if (raw === undefined || raw === null) return null;
  return collapse(String(raw));
}

// The keys `browser_press_key` may press.
const PRESSABLE_KEYS: Readonly<Record<string, { code: string; keyCode: number; text?: string }>> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Space: { code: "Space", keyCode: 32, text: " " },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
};

async function dispatchKey(cdp: CdpSession, key: string, modifiers?: readonly BrowserModifierKey[]): Promise<void> {
  const spec = PRESSABLE_KEYS[key];
  if (!spec) throw new BrowserActionError("bad-key", `cannot press ${JSON.stringify(key)}`);
  const mask = modifierMask(modifiers);
  const modifierParam = mask > 0 ? { modifiers: mask } : {};
  const domKey = key === "Space" ? " " : key;
  await cdp.send("Input.dispatchKeyEvent", {
    type: spec.text ? "keyDown" : "rawKeyDown",
    key: domKey,
    code: spec.code,
    windowsVirtualKeyCode: spec.keyCode,
    ...(spec.text ? { text: spec.text } : {}),
    ...modifierParam,
  });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: domKey, code: spec.code, windowsVirtualKeyCode: spec.keyCode, ...modifierParam });
}

// Roles a click activates: pressing Enter or Space into them after the click would activate them again.
const ACTIVATED_BY_CLICK: ReadonlySet<string> = new Set([
  "button", "link", "checkbox", "radio", "switch", "tab", "option",
  "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem",
]);

function rootWebAreaHasFocus(nodes: readonly AXNode[]): boolean {
  return nodes.some((node) => node.role?.value === "RootWebArea"
    && (node.properties ?? []).some((property) => property.name === "focused" && property.value?.value === true));
}

async function tryPageFocusProbe(cdp: CdpSession, frameId?: string): Promise<boolean | undefined> {
  try {
    const contextId = await resolveActionContextId(cdp, frameId);
    const result = await cdp.send("Runtime.callFunctionOn", pageHasFocusParameters(contextId)) as {
      result?: { value?: unknown };
      exceptionDetails?: unknown;
    };
    if (!result.exceptionDetails && isProbeRecord(result.result?.value, "__aveFocusProbe")) {
      return Boolean(result.result.value.hasFocus);
    }
    return undefined;
  } catch (err) {
    if (err instanceof BrowserActionError && ["document-changed", "cancelled", "tab-gone", "debugger-unavailable"].includes(err.code)) {
      throw err;
    }
    return undefined;
  }
}

// Whether the page holds keyboard focus: checks isolated document focus first, falling back to the accessibility root.
async function pageHasFocus(cdp: CdpSession, frameId?: string): Promise<boolean> {
  const probed = await tryPageFocusProbe(cdp, frameId);
  if (probed !== undefined) return probed;
  return rootWebAreaHasFocus(await fullTree(cdp));
}

// Press `key`. With `ref`, click into that element first (as `type` does); without one, the key goes to what the page has focused, and fails clearly
// when the page holds no focus (a synthesized key would be dropped silently).
export async function pressKey(
  target: ActionTarget,
  key: string,
  ref: string | undefined,
  refs: BrowserRefTable = browserRefs,
  modifiers?: readonly BrowserModifierKey[],
): Promise<void> {
  return withGuardedAction(target, async (target) => {
    throwIfAborted(target.signal);
    let point: { x: number; y: number; backendNodeId: number; frameId?: string } | undefined;
    let initialTree: { hasFocus: boolean; nodes: AXNode[] } | undefined;
    if (ref !== undefined) {
      const entry = refs.get(ref);
      const role = entry?.role;
      if ((key === "Enter" || key === "Space") && role !== undefined && ACTIVATED_BY_CLICK.has(role)) {
        // Clicking into it already activates it; the key would activate it twice.
        throw new BrowserActionError(
          "use-click",
          `${ref} is a ${role}: pressing ${key} in it would click it twice; use browser.click()`,
        );
      }
      const backendNodeId = await resolveRef(target, ref, refs);
      const targetFrameId = refs.get(ref)?.frameId;
      target.expectNode(backendNodeId, targetFrameId);
      point = { ...(await centerOf(target.cdp, backendNodeId, targetFrameId ?? target.initialFrameId)), backendNodeId, ...(targetFrameId !== undefined ? { frameId: targetFrameId } : {}) };
    } else {
      const probed = await tryPageFocusProbe(target.cdp, target.initialFrameId);
      let hasFocus: boolean;
      let nodes: AXNode[] | undefined;
      if (probed !== undefined) {
        hasFocus = probed;
      } else {
        nodes = await fullTree(target.cdp);
        hasFocus = rootWebAreaHasFocus(nodes);
      }
      if (!hasFocus) {
        throw new BrowserActionError(
          "no-focus",
          "the page does not have keyboard focus, so the key would go nowhere; pass ref to press it in an element",
        );
      }
      if (nodes) initialTree = { hasFocus, nodes };
    }
    throwIfAborted(target.signal);
    if (key === "Enter" || key === "Space") {
      if (!initialTree && point === undefined) {
        const nodes = await fullTree(target.cdp);
        initialTree = { hasFocus: rootWebAreaHasFocus(nodes), nodes };
      }
      await assertOrdinaryActivation(target.cdp, point?.backendNodeId, key === "Enter", initialTree?.nodes, point?.frameId);
    }
    await target.injectInput(() => withPageFocus(target, async () => {
      if (point) {
        await pressForFocus(target, point.x, point.y);
        await target.cdp.send("DOM.focus", { backendNodeId: point.backendNodeId });
      }
      if (key === "Enter" || key === "Space") {
        const activationNodeId = await assertOrdinaryActivation(target.cdp, point?.backendNodeId, key === "Enter", undefined, point?.frameId);
        if (!point) target.expectNode(activationNodeId);
      }
      await target.finishWithInput(() => dispatchKey(target.cdp, key, modifiers));
    }, initialTree));
  });
}

// Move over one live, main- or same-origin-document ref.
export async function hover(target: ActionTarget, ref: string, refs: BrowserRefTable = browserRefs): Promise<void> {
  return withGuardedAction(target, async (target) => {
    const id = await resolveRef(target, ref, refs);
    const targetFrameId = refs.get(ref)?.frameId;
    target.expectNode(id, targetFrameId);
    const point = await centerOf(target.cdp, id, targetFrameId ?? target.initialFrameId);
    await target.injectInput(() => target.pointerInput(() => withPageFocus(target,
      () => target.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point }))));
  });
}

// Drag between visible endpoints, serialized with all other window gestures.
export async function drag(target: ActionTarget, sourceRef: string, targetRef: string, refs: BrowserRefTable = browserRefs): Promise<void> {
  return withGuardedAction(target, async (target) => {
    if (!target.mouseDrag) throw new BrowserActionError("drag-unavailable", "native pointer delivery cannot be verified for this tab");
    const source = await resolveRef(target, sourceRef, refs);
    const sourceFrameId = refs.get(sourceRef)?.frameId;
    const destination = await resolveRef(target, targetRef, refs);
    const destFrameId = refs.get(targetRef)?.frameId;
    target.expectNode(source, sourceFrameId);
    const start = await centerOf(target.cdp, source, sourceFrameId ?? target.initialFrameId);
    const end = await visibleCenter(target.cdp, destination);
    const sourceAttributes = await attributesOf(target.cdp, source);
    const expectsHtmlDrag = sourceAttributes.draggable === "true" || ["link", "img", "image"].includes(refs.get(sourceRef)?.role ?? "");
    await target.injectInput(() => target.mouseDrag!(async (receipt) => {
      const data = await withPageFocus(target, async () => {
        await target.cdp.send("Input.setInterceptDrags", { enabled: true });
        await target.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...start });
        await target.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...start, button: "left", buttons: 1, clickCount: 1 });
        target.expectNode(destination, destFrameId);
        await target.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...end, button: "left", buttons: 1 });
        const captured = expectsHtmlDrag
          ? await pollUntil(target.signal, 1_000, () => Promise.resolve(receipt.intercepted())) : receipt.intercepted();
        if (expectsHtmlDrag && !captured) throw new BrowserActionError("drag-not-intercepted", "the page did not provide a native drag payload; no drop was sent");
        // Interception and its source drag end BEFORE the destination can receive a drop. A failed teardown is therefore safe to retry.
        if (captured) await target.cdp.send("Input.cancelDragging");
        else {
          // Keep interception armed through ordinary release: a late native HTML5 drag must be captured, never delivered as an unchecked drop.
          await target.finishWithInput(() => target.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...end, button: "left", buttons: 0, clickCount: 1 }));
          if (receipt.intercepted()) throw new BrowserActionError("drag-not-intercepted", "the native drag payload arrived too late; no destination drop was sent");
        }
        await target.cdp.send("Input.setInterceptDrags", { enabled: false });
        return captured;
      });
      if (data) {
        if (await resolveRef(target, sourceRef, refs) !== source || await resolveRef(target, targetRef, refs) !== destination) {
          throw new BrowserActionError("stale-ref", "the drag endpoints changed; no drop was sent");
        }
        target.expectNode(destination, destFrameId);
        const point = await visibleCenter(target.cdp, destination);
        await target.cdp.send("Input.dispatchDragEvent", { type: "dragEnter", ...point, data });
        await target.cdp.send("Input.dispatchDragEvent", { type: "dragOver", ...point, data });
        await target.finishWithInput(() => target.cdp.send("Input.dispatchDragEvent", { type: "drop", ...point, data }));
      }
    }));
  });
}

interface QuadPoint { readonly x: number; readonly y: number }

function clipPolygonHalfPlane(points: readonly QuadPoint[], inside: (point: QuadPoint) => boolean, intersect: (a: QuadPoint, b: QuadPoint) => QuadPoint): QuadPoint[] {
  const result: QuadPoint[] = [];
  for (let index = 0; index < points.length; index++) {
    const current = points[index];
    const previous = points[(index + points.length - 1) % points.length];
    if (!current || !previous) continue;
    const currentIn = inside(current), previousIn = inside(previous);
    if (currentIn) {
      if (!previousIn) result.push(intersect(previous, current));
      result.push(current);
    } else if (previousIn) {
      result.push(intersect(previous, current));
    }
  }
  return result;
}

/** Projects a 4-vertex CDP quad (optionally clipped to the visible viewport) to a rounded interior point. */
export function projectPointIntoQuad(quad: readonly number[], viewport?: { readonly width: number; readonly height: number }): { x: number; y: number } | null {
  if (quad.length !== 8 || !quad.every(Number.isFinite)) return null;
  const [x0, y0, x1, y1, x2, y2, x3, y3] = quad;
  if (x0 === undefined || y0 === undefined || x1 === undefined || y1 === undefined
    || x2 === undefined || y2 === undefined || x3 === undefined || y3 === undefined) return null;
  let points: QuadPoint[] = [
    { x: x0, y: y0 },
    { x: x1, y: y1 },
    { x: x2, y: y2 },
    { x: x3, y: y3 },
  ];
  if (viewport && viewport.width > 0 && viewport.height > 0) {
    const intersectX = (edgeX: number) => (a: QuadPoint, b: QuadPoint): QuadPoint => {
      const dx = b.x - a.x;
      const t = dx === 0 ? 0 : (edgeX - a.x) / dx;
      return { x: edgeX, y: a.y + (b.y - a.y) * t };
    };
    const intersectY = (edgeY: number) => (a: QuadPoint, b: QuadPoint): QuadPoint => {
      const dy = b.y - a.y;
      const t = dy === 0 ? 0 : (edgeY - a.y) / dy;
      return { x: a.x + (b.x - a.x) * t, y: edgeY };
    };
    points = clipPolygonHalfPlane(points, (p) => p.x >= 0, intersectX(0));
    points = clipPolygonHalfPlane(points, (p) => p.x <= viewport.width, intersectX(viewport.width));
    points = clipPolygonHalfPlane(points, (p) => p.y >= 0, intersectY(0));
    points = clipPolygonHalfPlane(points, (p) => p.y <= viewport.height, intersectY(viewport.height));
    if (points.length === 0) return null;
  }
  let signedArea2 = 0, centroidX = 0, centroidY = 0;
  for (let index = 0; index < points.length; index++) {
    const current = points[index], next = points[(index + 1) % points.length];
    if (!current || !next) continue;
    const cross = current.x * next.y - next.x * current.y;
    signedArea2 += cross;
    centroidX += (current.x + next.x) * cross;
    centroidY += (current.y + next.y) * cross;
  }
  const rawX = Math.abs(signedArea2) > 1e-6
    ? centroidX / (3 * signedArea2)
    : points.reduce((sum, point) => sum + point.x, 0) / points.length;
  const rawY = Math.abs(signedArea2) > 1e-6
    ? centroidY / (3 * signedArea2)
    : points.reduce((sum, point) => sum + point.y, 0) / points.length;
  const clamp = (value: number, max?: number) => max === undefined || max <= 0 ? Math.round(value) : Math.max(0, Math.min(Math.floor(max - 1e-6), Math.round(value)));
  return { x: clamp(rawX, viewport?.width), y: clamp(rawY, viewport?.height) };
}

async function visibleCenter(cdp: CdpSession, backendNodeId: number, viewport?: { readonly width: number; readonly height: number }): Promise<{ x: number; y: number }> {
  const result = await cdp.send("DOM.getContentQuads", { backendNodeId }) as { quads?: number[][] };
  for (const candidate of result.quads ?? []) {
    const projected = projectPointIntoQuad(candidate, viewport);
    if (projected) return projected;
  }
  throw new BrowserActionError("not-visible", "the element has no visible box");
}

export async function scroll(target: ActionTarget, ref: string, direction: "up" | "down" | "left" | "right", pixels: number, refs: BrowserRefTable = browserRefs): Promise<void> {
  if (!Number.isInteger(pixels) || pixels < 1 || pixels > 2000 || !["up", "down", "left", "right"].includes(direction)) {
    throw new BrowserActionError("bad-scroll", "scroll needs a direction and 1 to 2000 pixels");
  }
  return withGuardedAction(target, async (target) => {
    const id = await resolveRef(target, ref, refs);
    const targetFrameId = refs.get(ref)?.frameId;
    target.expectNode(id, targetFrameId);
    const point = await centerOf(target.cdp, id, targetFrameId ?? target.initialFrameId);
    const deltaX = direction === "left" ? -pixels : direction === "right" ? pixels : 0;
    const deltaY = direction === "up" ? -pixels : direction === "down" ? pixels : 0;
    await target.injectInput(() => target.wheelInput(async () => {
      await target.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
      await target.cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX, deltaY });
    }));
  });
}

type NativeOption = { value: string; label: string; disabled: boolean };

function selectTooLarge(): never {
  throw new BrowserActionError("ambiguous-select", "the native select options are empty, ambiguous or exceed the limit");
}

async function readNativeOptions(cdp: CdpSession, backendNodeId: number, signal: AbortSignal, frameId: string) {
  throwIfAborted(signal);
  const executionContextId = await resolveActionContextId(cdp, frameId);
  return readNativeOptionsInContext(cdp, backendNodeId, signal, executionContextId);
}

async function readNativeOptionsInContext(cdp: CdpSession, backendNodeId: number, signal: AbortSignal, executionContextId: number) {
  throwIfAborted(signal);
  const resolved = await cdp.send("DOM.resolveNode", { backendNodeId, executionContextId }) as { object?: { objectId?: string } };
  const objectId = resolved.object?.objectId;
  if (!objectId) throw new BrowserActionError("wrong-input-target", "the native select is no longer in the approved frame");
  try {
    throwIfAborted(signal);
    const result = await cdp.send("Runtime.callFunctionOn", { objectId,
      functionDeclaration: READ_NATIVE_OPTIONS, arguments: [], returnByValue: true }) as {
      result?: { value?: { options?: NativeOption[]; selected?: number } | string }; exceptionDetails?: unknown;
    };
    throwIfAborted(signal);
    const data = result.result?.value;
    if (data === "wrong-input-target") throw new BrowserActionError(data, "the native select is outside the current document");
    if (data === "not-native-select") throw new BrowserActionError(data, "only an enabled native single select is supported");
    if (result.exceptionDetails || !data || typeof data === "string" || !Array.isArray(data.options)
      || !data.options.length || data.options.length > 200 || !Number.isInteger(data.selected)) selectTooLarge();
    let remaining = SNAPSHOT_MAX_CHARS;
    const options = data.options.map(option => {
      if (typeof option?.value !== "string" || typeof option.label !== "string" || typeof option.disabled !== "boolean") selectTooLarge();
      remaining -= option.value.length + option.label.length;
      if (remaining < 0) selectTooLarge();
      return { value: option.value, label: option.label, disabled: option.disabled };
    });
    return { options, selected: data.selected };
  } finally {
    await cdp.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

// Select the exact native option without borrowing the window's keyboard focus.
export async function select(target: ActionTarget, ref: string, value: string, refs: BrowserRefTable = browserRefs): Promise<void> {
  return withGuardedAction(target, async (target) => {
    // Pin the original node. A replacement needs a new snapshot, never an AX search.
    const { backendNodeId: id, frameId: targetFrameId } = await boundRef(target, ref, refs);
    target.expectNode(id, targetFrameId, "native-select");
    const frameId = targetFrameId ?? target.initialFrameId;
    const readOptions = () => readNativeOptions(target.cdp, id, target.signal, frameId);
    const { options } = await readOptions();
    const index = options.findIndex(option => !option.disabled && option.value === value);
    const desired = options[index];
    if (!desired) throw new BrowserActionError("bad-select", "the requested enabled option is not present");
    await centerOf(target.cdp, id, targetFrameId ?? target.initialFrameId);
    await target.injectInput(async () => {
      const executionContextId = await resolveActionContextId(target.cdp, frameId);
      const resolved = await target.cdp.send("DOM.resolveNode", { backendNodeId: id, executionContextId }) as { object: { objectId: string } };
      try {
        const result = await target.cdp.send("Runtime.callFunctionOn", { objectId: resolved.object.objectId,
          functionDeclaration: SELECT_NATIVE_OPTION, arguments: [{ value }], returnByValue: true }) as { result?: { value?: unknown }; exceptionDetails?: unknown };
        if (result.exceptionDetails || result.result?.value !== true) throw new BrowserActionError("select-changed", "the native select no longer has that enabled option");
      } finally {
        await target.cdp.send("Runtime.releaseObject", { objectId: resolved.object.objectId }).catch(() => {});
      }
      const current = await readOptions();
      if (JSON.stringify(current.options) !== JSON.stringify(options)) throw new BrowserActionError("select-changed", "the options changed while selecting; take a new snapshot");
      if (current.selected !== index) throw new BrowserActionError("select-unverified", "the requested option did not become the final selected value");
    });
  });
}

const retainedUploads = new Map<string, BrowserUploadSelection>();

export async function upload(
  target: ActionTarget,
  ref: string,
  options: BrowserUploadPickerRequest & { pickFiles: (request: BrowserUploadPickerRequest) => Promise<readonly string[] | null> },
  refs: BrowserRefTable = browserRefs,
): Promise<BrowserUploadResult> {
  let result: BrowserUploadResult = { status: "cancelled", files: [], count: 0, bytes: 0 };
  await withGuardedAction(target, async (target) => {
    const id = await resolveRef(target, ref, refs);
    const targetFrameId = refs.get(ref)?.frameId;
    if (targetFrameId !== undefined && targetFrameId !== target.initialFrameId) {
      throw new BrowserActionError("wrong-input-target", "file uploads are limited to elements in the main document");
    }
    target.expectNode(id);
    const described = await target.cdp.send("DOM.describeNode", { backendNodeId: id }) as { node?: ActivationDomNode };
    const attributes = described.node ? nodeAttributes(described.node) : {};
    if (described.node?.nodeName !== "INPUT" || attributes.type?.toLowerCase() !== "file" || "disabled" in attributes) {
      throw new BrowserActionError("not-file-input", "upload requires an enabled native file input");
    }
    const selection = await stageBrowserUpload(options, options.pickFiles, () => target.assertCurrent?.(false));
    if (!selection) return;
    const key = `${target.tabId}:${ref}`;
    let retained = false;
    try {
      if (!("multiple" in attributes) && selection.result.count !== 1) throw new BrowserActionError("single-file-input", "this input accepts only one file; choose again");
      if (await resolveRef(target, ref, refs) !== id) throw new BrowserActionError("stale-ref", "the upload input changed after file selection");
      await selection.dispatch(options, async (paths) => { await target.cdp.send("DOM.setFileInputFiles", { backendNodeId: id, files: [...paths] }); });
      selection.retainUntil((revoke) => {
        const stopDocument = target.cdp.onEvent((method) => {
          if (method === "Page.frameNavigated" || method === "Page.frameDetached" || method === "DOM.documentUpdated") revoke();
        });
        const stopDestroyed = target.onDestroyed?.(revoke);
        return () => { stopDocument(); stopDestroyed?.(); if (retainedUploads.get(key) === selection) retainedUploads.delete(key); };
      });
      const previous = retainedUploads.get(key);
      retainedUploads.set(key, selection);
      retained = true;
      await previous?.release();
      result = selection.result;
    } catch (error) {
      if (!retained) {
        try { await selection.release(); }
        catch (cleanupError) {
          // Preserve the refusal when cleanup also refuses an unowned replacement.
          if (!(error instanceof BrowserActionError) || error.code !== "upload-refused") throw cleanupError;
          error.cause = cleanupError;
        }
      }
      throw error;
    }
  });
  return result;
}

// What navigation needs of a guest. Production passes Electron `WebContents`.
export interface NavigableGuest {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  isLoading(): boolean;
  on(event: "dom-ready" | "did-navigate" | "did-navigate-in-page", listener: (...args: unknown[]) => void): unknown;
  on(event: "will-redirect" | "will-navigate" | "will-frame-navigate", listener: (details: { url: string; isMainFrame: boolean; preventDefault: () => void }) => void): unknown;
  removeListener(event: "dom-ready" | "did-navigate" | "did-navigate-in-page", listener: (...args: unknown[]) => void): unknown;
  removeListener(event: "will-redirect" | "will-navigate" | "will-frame-navigate", listener: (details: { url: string; isMainFrame: boolean; preventDefault: () => void }) => void): unknown;
  stop(): void;
}

// Load `url` in the tab, refusing a main-frame redirect to any origin other than `approvedOrigin`: the user approved that origin, not wherever the
// server sends the tab next.
export async function navigate(
  guest: NavigableGuest,
  url: string,
  approvedOrigin: string,
  signal: AbortSignal,
  originOf: (url: string) => string | null,
  siteGateInstalled = false,
  gate?: BrowserSiteNavigationGate,
): Promise<BrowserPageReadiness> {
  throwIfAborted(signal);
  if (originOf(url) !== approvedOrigin) throw new BrowserActionError("unapproved-origin", "the requested URL does not match the approved origin");
  let refusedRedirect: string | null = null;
  const onRedirect = (details: { url: string; isMainFrame: boolean; preventDefault: () => void }) => {
    if (!details.isMainFrame) return;
    if (originOf(details.url) === null || !siteGateInstalled && originOf(details.url) !== approvedOrigin) {
      refusedRedirect = details.url;
      details.preventDefault();
      guest.stop();
    }
  };
  const onAbort = () => guest.stop();
  guest.on("will-redirect", onRedirect);
  guest.on("will-navigate", onRedirect);
  guest.on("will-frame-navigate", onRedirect);
  signal.addEventListener("abort", onAbort, { once: true });
  const initialUrl = guest.getURL();
  const sameDocumentExpected = initialUrl !== url && initialUrl.split("#")[0] === url.split("#")[0];
  const load: { error?: Error } = {};
  let committed = false;
  let documentReady = false;
  let completed = false;
  const onCommit = () => { committed = browserOrigin(guest.getURL()) !== null; documentReady = false; };
  const onDocumentReady = () => { if (committed) documentReady = true; };
  const onSameDocument = (_event: unknown, _url: unknown, mainFrame: unknown) => {
    if (sameDocumentExpected && mainFrame === true && guest.getURL() === url) { onCommit(); documentReady = true; }
  };
  guest.on("did-navigate", onCommit);
  guest.on("dom-ready", onDocumentReady);
  guest.on("did-navigate-in-page", onSameDocument);
  const started = Date.now();
  const pausedBefore = gate?.pausedMs() ?? 0;
  try {
    // Consume the full-load promise even when readiness wins; late subresource failures remain page data.
    try {
      void guest.loadURL(url).then(() => { completed = true; }, error => { load.error = error instanceof Error ? error : new Error(String(error)); });
    } catch (error) { load.error = error instanceof Error ? error : new Error(String(error)); }
    for (;;) {
      throwIfAborted(signal);
      gate?.assertAllowed();
      const waiting = gate?.waiting() ?? false;
      if (!waiting && (refusedRedirect !== null || load.error || completed && browserOrigin(guest.getURL()) !== null || committed && documentReady)) break;
      const elapsed = Date.now() - started - ((gate?.pausedMs() ?? 0) - pausedBefore);
      if (!waiting && elapsed >= TOOL_TIMEOUT_POLICY.browserNavigationReadyMs) {
        if (committed) break;
        guest.stop();
        throw new BrowserActionError("load-timeout", "the main browser document did not commit before the readiness deadline");
      }
      await sleep(SETTLE_POLL_MS, signal);
    }
  } catch (error) {
    if (signal.aborted) throwIfAborted(signal);
    throw error;
  } finally {
    guest.removeListener("did-navigate", onCommit);
    guest.removeListener("dom-ready", onDocumentReady);
    guest.removeListener("did-navigate-in-page", onSameDocument);
    guest.removeListener("will-redirect", onRedirect);
    guest.removeListener("will-navigate", onRedirect);
    guest.removeListener("will-frame-navigate", onRedirect);
    signal.removeEventListener("abort", onAbort);
  }
  throwIfAborted(signal);
  if (refusedRedirect !== null) {
    const redirectOrigin = originOf(refusedRedirect) ?? "a non-web address";
    throw new BrowserActionError(
      "cross-origin-redirect",
      `${approvedOrigin} redirected to ${redirectOrigin}; the redirect was not followed. Call browser.navigate() with that URL to ask for it.`,
    );
  }
  if (load.error) throw new BrowserActionError("load-failed", `the page did not load: ${load.error.message}`);
  return { url: guest.getURL() };
}

// What settling needs of a guest. Production passes Electron `WebContents`.
export interface LoadingGuest {
  getURL(): string;
  isLoading(): boolean;
}

const SETTLE_POLL_MS = 100;
const SETTLE_MAX_MS = TOOL_TIMEOUT_POLICY.browserNavigationReadyMs;

// Input navigation has already passed its commit watcher; do not wait for unrelated subresources.
export async function settle(guest: LoadingGuest, signal: AbortSignal, maxMs: number = SETTLE_MAX_MS): Promise<BrowserPageReadiness> {
  const started = Date.now();
  for (;;) {
    throwIfAborted(signal);
    const url = guest.getURL();
    if (browserOrigin(url) !== null) return { url };
    if (Date.now() - started >= maxMs) throw new BrowserActionError("load-timeout", "the main browser document did not commit before the readiness deadline");
    await sleep(SETTLE_POLL_MS, signal);
  }
}

// What waiting for an action's navigation needs of a guest. Production passes Electron `WebContents`.
export interface NavigationGuest extends LoadingGuest, BrowserLifecycleGuest {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
}

// A navigation an input action may have started in a tab's main frame, watched from before the input goes out until it commits or fails.
export interface ActionNavigation {
  // Whether the main frame was asked to navigate in this tab after the watch began.
  readonly requested: boolean;
  // Whether that navigation committed a new document (not a same-document change), so its content may still be loading.
  readonly newDocument: boolean;
  // Resolve once a requested navigation commits or ends without a new document; refuse a failed one, a closed tab, or one still pending at `maxMs`.
  // Resolves at once when nothing was requested.
  outcome(signal: AbortSignal, maxMs: number, gate?: BrowserSiteNavigationGate): Promise<void>;
  stop(): void;
}

type NavigationEnd = { kind: "committed"; newDocument: boolean } | { kind: "stopped" | "download" } | { kind: "failed"; error: BrowserActionError };

// Types a tab shows as a page; a response of any other type, or one marked as an attachment, is saved instead. A response with no content
// (204, 205) leaves the page as it is and saves nothing.
const SHOWN_RESPONSE_TYPE = /^(?:text\/|image\/|audio\/|video\/|multipart\/x-mixed-replace$|application\/(?:xhtml\+xml|xml|json|pdf|javascript|ecmascript|wasm)$)/u;
function responseAsksToBeSaved(response: { status?: unknown; mimeType?: unknown; headers?: unknown }): boolean {
  if (response.status === 204 || response.status === 205) return false;
  const headers = response.headers !== null && typeof response.headers === "object" ? response.headers as Record<string, unknown> : {};
  const disposition = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-disposition")?.[1];
  if (typeof disposition === "string" && /^\s*attachment\b/iu.test(disposition)) return true;
  const type = typeof response.mimeType === "string" ? response.mimeType.toLowerCase() : "";
  return type !== "" && !SHOWN_RESPONSE_TYPE.test(type);
}

type WaitForRead = <T>(pending: Promise<T>) => Promise<T>;

// Watch the main frame for a navigation the action is about to start. A link activation reaches the page after its input is acknowledged, so the
// browser learns of the navigation only after the action returns: the request (CDP Page.frameRequestedNavigation, renderer side) is the signal, and
// commit (did-navigate / did-navigate-in-page) or its end (did-fail-load / did-stop-loading / tab gone) settles it. Electron 45 emits no
// did-fail-load for a cancelled (ERR_ABORTED) navigation (electron_api_web_contents.cc DidFinishNavigation); did-stop-loading ends that one.
// A navigation becomes a download when its own document request (the one CDP Page.frameStartedNavigating names) receives a response that
// asks to be saved and then ends in an aborted load without committing; a link the page asks to download is one too. Its loading stops
// before the download is recorded, so such a navigation ends when this page records a download whose URL chain holds that response's URL
// (and the action's result can name it), not when loading stops. Any other download leaves the navigation to its own commit, failure or stop.
export async function watchActionNavigation(guest: NavigationGuest, cdp: CdpSession, wait: WaitForRead = pending => pending): Promise<ActionNavigation> {
  const mainFrameId = (await wait(frameTree(cdp))).frame.id;
  // Only response headers are read here, so no response body is kept.
  const disableNetwork = () => {
    void Promise.resolve().then(() => cdp.send("Network.disable")).catch((err: unknown) => {
      if (!(err instanceof BrowserActionError && err.code === "debugger-unavailable")) {
        console.warn("[browser-actions] failed to disable network monitor", err);
      }
    });
  };
  try { await wait(cdp.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 })); }
  catch (error) { disableNetwork(); throw error; }
  let requested = false;
  // The current navigation's download candidate: its document request, that request's response when it asked to be saved, and the URL of the
  // download it became (or of the link the page asked to download). All three belong to one navigation: a newer request in the main frame, or
  // a document request with another identity, starts a new navigation and clears them, so a download recorded for an earlier navigation
  // never settles the current one.
  let documentRequest: string | undefined;
  let savedResponseUrl: string | undefined;
  let downloadUrl: string | undefined;
  const newNavigation = () => { documentRequest = undefined; savedResponseUrl = undefined; downloadUrl = undefined; };
  let ended: NavigationEnd | undefined;
  const end = (outcome: NavigationEnd) => {
    if (!requested || ended) return;
    ended = outcome;
  };
  const stopCdp = cdp.onEvent((method, params) => {
    if (method === "Page.frameRequestedNavigation" && params.frameId === mainFrameId && params.disposition === "currentTab") {
      requested = true;
      newNavigation();
    }
    if (method === "Page.frameRequestedNavigation" && params.frameId === mainFrameId && params.disposition === "download" && typeof params.url === "string") {
      requested = true;
      newNavigation();
      downloadUrl = params.url;
    }
    if (method === "Page.frameStartedNavigating" && params.frameId === mainFrameId) {
      requested = true;
      if (typeof params.loaderId === "string" && params.loaderId !== documentRequest) {
        // The document request of a link the page asked to download is that same navigation; any other is a new one.
        const askedDownload = documentRequest === undefined && downloadUrl !== undefined && params.url === downloadUrl ? downloadUrl : undefined;
        newNavigation();
        documentRequest = params.loaderId;
        downloadUrl = askedDownload;
      }
    }
    if (method === "Network.responseReceived" && params.requestId === documentRequest && params.frameId === mainFrameId) {
      const response = params.response as { url?: unknown; status?: unknown; mimeType?: unknown; headers?: unknown } | undefined;
      savedResponseUrl = response && typeof response.url === "string" && responseAsksToBeSaved(response) ? response.url : undefined;
    }
    if (method === "Network.loadingFailed" && params.requestId === documentRequest && params.canceled === true && savedResponseUrl !== undefined) {
      downloadUrl = savedResponseUrl;
    }
  });
  const stopDownloads = dismissedPageDialogs.onDownloadNoted(guest.id, (urlChain) => {
    if (downloadUrl !== undefined && urlChain.includes(downloadUrl)) end({ kind: "download" });
  });
  const listeners: Array<[string, (...args: unknown[]) => void]> = [
    ["did-start-navigation", ((details: { isMainFrame?: boolean }) => { if (details.isMainFrame) requested = true; }) as never],
    ["did-navigate", (() => { requested = true; end({ kind: "committed", newDocument: true }); }) as never],
    ["did-navigate-in-page", ((_event: unknown, _url: string, isMainFrame: boolean) => {
      if (isMainFrame) { requested = true; end({ kind: "committed", newDocument: false }); }
    }) as never],
    ["did-fail-load", ((_event: unknown, _errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => {
      if (!isMainFrame) return;
      end({
        kind: "failed",
        error: new BrowserActionError("load-failed", `the action started loading ${validatedURL.slice(0, 200)}, which failed: ${String(errorDescription).slice(0, 200)}`, true),
      });
    }) as never],
    ["did-stop-loading", (() => { if (downloadUrl === undefined) end({ kind: "stopped" }); }) as never],
    ["render-process-gone", (() => end({ kind: "failed", error: new BrowserActionError("tab-gone", "the tab's page crashed while loading", true) })) as never],
  ];
  for (const [event, listener] of listeners) guest.on(event, listener);
  const unsubscribe = subscribeBrowserGuestDestroyed(guest, () => end({ kind: "failed", error: new BrowserActionError("tab-gone", "the tab was closed while its page was loading", true) }));
  let networkDisabled = false;
  const stop = () => {
    unsubscribe();
    stopCdp();
    stopDownloads();
    for (const [event, listener] of listeners) guest.removeListener(event, listener);
    if (!networkDisabled) {
      networkDisabled = true;
      disableNetwork();
    }
  };
  return {
    get requested() { return requested; },
    get newDocument() { return ended?.kind === "committed" && ended.newDocument; },
    stop,
    outcome: async (signal, maxMs, gate) => {
      throwIfAborted(signal);
      let elapsed = 0;
      while ((!ended && requested || gate?.waiting()) && elapsed < maxMs) {
        gate?.assertAllowed();
        const paused = gate?.waiting();
        const before = Date.now();
        await sleep(SETTLE_POLL_MS, signal);
        if (!paused && !gate?.waiting()) elapsed += Date.now() - before;
      }
      gate?.assertAllowed();
      if (!requested) return;
      throwIfAborted(signal);
      if (!ended) {
        throw new BrowserActionError("navigation-incomplete",
          `the action started a navigation from ${guest.getURL().slice(0, 200)} that did not finish within ${Math.round(maxMs / 1000)}s; take a new browser.snapshot() to see the page`, true);
      }
      if (ended.kind === "failed") throw ended.error;
    },
  };
}

// The navigation each tab's last input action started, kept from the action until its settle.
const actionNavigations = new WeakMap<object, ActionNavigation>();

// What the adapter needs of the tab registry.
interface InputAttribution {
  isParkedAgentGuest(guestId: number): boolean;
  isIndependentGuest(guestId: number): boolean;
  setAgentTabAwake(guestId: number, awake: boolean): boolean;
  withAgentInput<T>(guestId: number, inject: () => Promise<T>): Promise<T>;
  releaseFocus(guestId: number, leaseId?: string): void | Promise<void>;
  focusGuest(guestId: number): Promise<void>;
  documentChanged(guestId: number): void;
  // Record the touch input every guest of `guestId`'s window reports until `stop`.
  watchTouches(guestId: number): TouchWatch;
  armMouse(guestId: number, input: BrowserMouseExpectation): void;
  watchWheel(guestId: number): { delivery(): { started: boolean; ended: boolean; elsewhere: number }; stop(): void };
  watchMouse(guestId: number): { delivery(): { pressed: boolean; released: boolean; elsewhere: number }; stop(): void };
}

function isAllowedFocusedFrame(guest: WebContents, allowedOrigin: string | undefined): boolean {
  const focused = guest.focusedFrame;
  if (focused === guest.mainFrame) return true;
  if (!focused || !allowedOrigin) return false;
  for (let frame: typeof focused | null = focused; frame; frame = frame.parent) {
    if (frame === guest.mainFrame) return true;
    if (frame.detached || browserOrigin(frame.url) !== allowedOrigin || browserOrigin(frame.origin) !== allowedOrigin) return false;
  }
  return false;
}

// Native frame tokens and protocol frame ids are distinct. Match the live path
// only when every sibling choice is unique, otherwise refuse the dispatch.
function checkFocusedFrame(guest: WebContents, tree: FrameTree, expectedId: string): void {
  function wrongFrame(): never { throw new BrowserActionError("wrong-input-target", "keyboard focus does not match the approved frame"); }
  if (expectedId === tree.frame.id) {
    if (guest.focusedFrame !== guest.mainFrame && guest.focusedFrame !== null) wrongFrame();
    return;
  }
  const chain = [];
  let current = guest.focusedFrame;
  while (current && current !== guest.mainFrame) {
    chain.unshift(current);
    current = current.parent;
  }
  if (current !== guest.mainFrame) wrongFrame();
  let node = tree;
  for (const frame of chain) {
    const matches = node.childFrames?.filter(child => child.frame.url === frame.url
      && child.frame.securityOrigin && browserOrigin(child.frame.securityOrigin) === browserOrigin(frame.origin));
    if (matches?.length !== 1 || !matches[0]) wrongFrame();
    node = matches[0];
  }
  if (node.frame.id !== expectedId) wrongFrame();
}

interface TouchWatch {
  delivery(): TouchDeliveryReport;
  stop(): void;
}

// The screen position of the content area of the window that hosts `guest`, or null when the guest has no live host window. Production reads the owning
// BrowserWindow's content bounds.
export type HostContentOrigin = (guest: WebContents) => { x: number; y: number; windowId: number } | null;

// How long a pointer move may take to be reported back before a tap is refused.
const POINTER_ECHO_MAX_MS = 1_000;
// How long one pointer or touch dispatch may take; healthy ones return in milliseconds.
const INPUT_DISPATCH_MAX_MS = 3_000;
// How long one press may hold its window: every protocol call it makes, the guard's reads included, and its delivery check share this budget. Its
// closing touch cancel, if needed, has its own dispatch budget after it.
const PRESS_MAX_MS = 5_000;
// How long the tap derived from a press may take to be reported back.
const TAP_ECHO_MAX_MS = 1_000;
// Bound the entire painting hold, including setup, both presses, cancellation and focus cleanup.
const CLICK_MAX_MS = 2 * PRESS_MAX_MS + INPUT_DISPATCH_MAX_MS + RELEASE_MAX_MS;
const TAP_POLL_MS = 20;

// Serialize the entire touch sequence per window and always end a started press; overlapping page sessions join the same native sequence.
const windowPresses = new Map<number, Promise<void>>();

// Only a confirmed end of the sequence or loss of the page can free its window.
// A timeout or a broken connection leaves the input outcome unknown.
const wedgedWindows = new Map<number, { guest: WebContents; tabId: string; pending: boolean }>();
const INPUT_DRAIN_MS = 200;

function markWedged(windowId: number, guest: WebContents, tabId: string, closing?: Promise<unknown>): void {
  const mark = { guest, tabId, pending: closing !== undefined };
  wedgedWindows.set(windowId, mark);
  const events = ["did-navigate", "render-process-gone"] as const;
  let unsubscribe = () => {};
  const clear = () => {
    if (wedgedWindows.get(windowId) === mark) wedgedWindows.delete(windowId);
    for (const event of events) guest.removeListener(event as never, clear);
    unsubscribe();
  };
  for (const event of events) guest.once(event as never, clear);
  unsubscribe = subscribeBrowserGuestDestroyed(guest, clear);
  closing?.then(clear, () => { mark.pending = false; });
}

function refuseIfWedged(windowId: number): void {
  const mark = wedgedWindows.get(windowId);
  if (mark) {
    throw new BrowserActionError(
      "window-input-busy",
      `an earlier press on ${mark.tabId} may still be active. No new input was sent. ${mark.pending ? "Wait for the page to respond or close" : "Close"} and reopen ${mark.tabId} before trying again.`,
    );
  }
}

async function aloneInWindow<T>(windowId: number, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  const before = windowPresses.get(windowId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const turn = before.then(() => mine);
  windowPresses.set(windowId, turn);
  try {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        try { throwIfAborted(signal); } catch (err) { reject(err); }
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
      void before.then(() => { signal.removeEventListener("abort", onAbort); resolve(); });
    });
    throwIfAborted(signal);
    return await run();
  } finally {
    release();
    // An aborted waiter can finish before its predecessor. Keep the chain
    // visible to later presses until the entire turn has drained.
    void turn.then(() => {
      if (windowPresses.get(windowId) === turn) windowPresses.delete(windowId);
    });
  }
}

// `call`, or a clear failure once `ms` pass or `signal` aborts. Inside a press every protocol call is bounded this way: a page that stops answering must
// not hold its window's press lock (and every other page's press) with it.
function within<T>(call: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  // A call that loses the race still settles later; nobody awaits it then.
  call.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new BrowserActionError(
      "input-not-delivered",
      "the page did not answer in time, so the action did not complete; close and reopen the page if this keeps happening",
    )), Math.max(0, ms));
    if (signal) {
      onAbort = () => {
        try { throwIfAborted(signal); } catch (err) { reject(err); }
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  return Promise.race([call, cut]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  });
}

// Touch echoes carry no point; derive coordinates from the pointer-move echo and confirm only this page received the marked start, end, and tap.
async function confirmDelivery(watch: TouchWatch, signal: AbortSignal, requireTap: boolean, deadline: number): Promise<void> {
  const until = Math.min(Date.now() + TAP_ECHO_MAX_MS, deadline);
  // Judge once this page's sequence is complete (or never will be): its derived tap arrives after the touch end.
  let delivery = watch.delivery();
  while (!(delivery.started && delivery.ended && (delivery.tapped || !requireTap)) && Date.now() < until) {
    await sleep(TAP_POLL_MS, signal);
    throwIfAborted(signal);
    delivery = watch.delivery();
  }
  if (delivery.elsewhere > 0) {
    throw new BrowserActionError("input-not-delivered", "the press reached another page in this window, so this action did not complete; take a new snapshot and try again");
  }
  if (!(delivery.started && delivery.ended)) {
    throw new BrowserActionError("input-not-delivered", "this page did not report the press, so the action did not complete; try again");
  }
  if (requireTap && !delivery.tapped) {
    throw new BrowserActionError("input-not-delivered", "the page took the touch but made no tap of it, so nothing is known to have been pressed; try again");
  }
}

// Protocol input stays in guest CSS pixels; native local receipts use zoomed float32 DIP coordinates.
function nativeInputPoint(guest: WebContents, x: unknown, y: unknown) {
  const zoom = guest.getZoomFactor();
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)
    || !Number.isFinite(zoom) || zoom <= 0) {
    throw new BrowserActionError("no-pointer-position", "the page has no valid native pointer coordinates");
  }
  return { x: Math.fround(x * Math.fround(zoom)), y: Math.fround(y * Math.fround(zoom)), zoom };
}

// Pointer echoes prove the native page recipient before contact; both pointer and touch dispatch use viewport coordinates.
function createTouchPositionGuard(guest: WebContents, hostContentOrigin: HostContentOrigin) {
  let positionKnown = false;
  let positionZoom: number | undefined;
  type PointerEcho = { type?: string; x?: number; y?: number; globalX?: number; globalY?: number };
  return {
    // The exact page point and its native screen echo must be observed before a contact starts.
    watch(method: string, params: Record<string, unknown> | undefined): { settle(): Promise<void>; stop(): void } | null {
      if (method !== "Input.dispatchMouseEvent" || params?.type !== "mouseMoved") return null;
      // An echo that never comes must leave no earlier receipt behind for the press that follows.
      positionKnown = false;
      const point = nativeInputPoint(guest, params.x, params.y);
      let onInput: ((event: unknown, input: PointerEcho) => void) | undefined;
      let timer: ReturnType<typeof setTimeout>;
      const echo = new Promise<PointerEcho | null>((resolve) => {
        timer = setTimeout(() => resolve(null), POINTER_ECHO_MAX_MS);
        onInput = (_event, input) => {
          if (input.type !== "mouseMove" || input.x !== point.x || input.y !== point.y || guest.isDestroyed() || guest.getZoomFactor() !== point.zoom) return;
          if (!Number.isFinite(input.globalX) || !Number.isFinite(input.globalY)) return;
          clearTimeout(timer);
          resolve(input);
        };
        guest.on("input-event", onInput as never);
      });
      const stop = () => {
        clearTimeout(timer);
        guest.removeListener("input-event", onInput as never);
      };
      return {
        stop,
        settle: async () => {
          try {
            const seen = await echo;
            const host = hostContentOrigin(guest);
            if (!seen || !host || guest.getZoomFactor() !== point.zoom) throw new BrowserActionError("no-pointer-position", "the page did not report the pointer move in its window");
            positionKnown = true;
            positionZoom = point.zoom;
          } finally { stop(); }
        },
      };
    },
    // A host offset must not be added to a point that already belongs to the guest viewport.
    checked(method: string, params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
      if (method !== "Input.dispatchTouchEvent") return params;
      const points = (params?.touchPoints as Array<{ x: number; y: number }> | undefined) ?? [];
      if (points.length === 0) return params;
      if (!positionKnown || guest.getZoomFactor() !== positionZoom) {
        throw new BrowserActionError("no-pointer-position", "could not tell where the page sits in its window, so nothing was pressed; try again");
      }
      return params;
    },
  };
}

// One live registry tab and the signal that cancels its action.
type LiveTab = BrowserActionTab<WebContents> & { readonly waitForRead?: WaitForRead };

function assertPageAuthority(live: LiveTab, guest: WebContents, input: boolean): void {
  const approval = live.approval;
  live.assertGrantCurrent?.();
  if (input && (!live.leaseId || live.tab.lease?.id !== live.leaseId)) throw new BrowserActionError("control-revoked", "the browser control lease changed; nothing more was done");
  if (input && live.tab.controlMode === "human-paused") throw new BrowserActionError("control-paused", "browser control is paused; ask the user to resume this tab");
  if ((input || approval) && (!approval || approval.tabId !== live.tab.handle || approval.origin !== browserOrigin(guest.getURL())
    || approval.documentId !== live.tab.documentId || approval.controlGeneration !== live.tab.controlGeneration)) {
    throw new BrowserActionError("document-changed", "this tab or document is no longer the approved target; nothing more was done");
  }
}

async function targetFor(live: LiveTab, attribution: InputAttribution, hostContentOrigin: HostContentOrigin, input = false, pageSession?: PageSession): Promise<ActionTarget & { releaseSnapshotObject(): Promise<void> }> {
  const guest = live.tab.guest;
  if (!guest || guest.isDestroyed()) throw new BrowserActionError("tab-gone", "the tab was closed");
  const approval = live.approval;
  let emulatedFocus = false;
  let emulatedFocusNode: number | undefined;
  const assertGuest = () => {
    throwIfAborted(live.signal);
    if (guest.isDestroyed() || live.tab.guest !== guest) throw new BrowserActionError("tab-gone", "the tab was closed or replaced");
  };
  const assertCurrent = (keyboard: boolean) => {
    assertGuest();
    assertPageAuthority(live, guest, input);
    if (keyboard && !isAllowedFocusedFrame(guest, approval?.origin)
      && !(emulatedFocus && guest.focusedFrame === null && emulatedFocusNode !== undefined)) {
      throw new BrowserActionError("wrong-input-target", "keyboard focus belongs to another frame; nothing more was done");
    }
  };
  assertCurrent(false);
  const session = pageSession ?? await cdpFor(guest, live.signal, () => attribution.documentChanged(guest.id));
  session.assertCurrent();
  assertCurrent(false);
  const touch = createTouchPositionGuard(guest, hostContentOrigin);
  // A touch start went out and its sequence is not ended yet.
  let touchOpen = false;
  let touchEnded = false;
  let touchMoved = false;
  let mouseOpen = false;
  let mouseRelease: Promise<unknown> | undefined;
  let nativeDrag: {
    enabled: boolean; disabled: boolean; cancelled: boolean; dropped: boolean; dropSent: boolean; awaitingPayload: boolean;
    data?: BrowserDragData; error?: unknown;
    destination?: { x: number; y: number; data: BrowserDragData };
    delivery(): { pressed: boolean; released: boolean; elsewhere: number };
    stop(): void;
  } | undefined;
  // While a press holds the window: when its budget runs out.
  let pressDeadline: number | null = null;
  const returnNativeRouting = async () => {
    if (attribution.isIndependentGuest(guest.id)) return;
    await attribution.releaseFocus(guest.id, live.leaseId);
    if (guest.isDestroyed() || !attribution.isParkedAgentGuest(guest.id)) return;
    const host = guest.hostWebContents;
    if (!host) throw new BrowserActionError("no-focus", "the parked page has no owning keyboard surface");
    if (!host.isFocused()) return;
    const restored = await pollUntil(new AbortController().signal, RELEASE_MAX_MS, async () => {
      if (guest.isDestroyed() || !host.isFocused()) return true;
      const focused = host.focusedFrame;
      return focused === null || !guest.mainFrame.framesInSubtree.includes(focused) ? true : undefined;
    });
    if (!restored) throw new BrowserActionError("no-focus", "the parked page did not return native keyboard routing to the visible surface");
  };
  const preparePageFocus = async () => {
    if (emulatedFocus || !attribution.isParkedAgentGuest(guest.id) && !attribution.isIndependentGuest(guest.id)) return;
    assertCurrent(false);
    await attribution.focusGuest(guest.id);
    assertCurrent(false);
    emulatedFocus = true;
    await session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    assertCurrent(false);
  };
  const captureDocumentId = live.tab.documentId, captureControlGeneration = live.tab.controlGeneration;
  let snapshotObjectId: string | undefined;
  const cdp: CdpSession = {
    captureKey: guest,
    fullPageTiling: live.tab.targetKind === "embedded",
    restoreCaptureScroll: async (position) => {
      if (guest.isDestroyed() || live.tab.guest !== guest || live.tab.documentId !== captureDocumentId || live.tab.controlGeneration !== captureControlGeneration) return;
      try { await session.send("Runtime.callFunctionOn", captureScrollParameters(position)); }
      catch (error) { if (!captureContextGone(error)) throw error; }
    },
    restoreCaptureSticky: async (executionContextId) => {
      if (guest.isDestroyed() || live.tab.guest !== guest || live.tab.documentId !== captureDocumentId) return;
      try { await session.send("Runtime.callFunctionOn", restoreCaptureStickyParameters(executionContextId)); }
      catch (error) { if (!captureContextGone(error)) throw error; }
    },
    clearCaptureSomOverlay: async (executionContextId) => {
      if (guest.isDestroyed() || live.tab.guest !== guest || live.tab.documentId !== captureDocumentId) return;
      try { await session.send("Runtime.callFunctionOn", clearSomOverlayParameters(executionContextId)); }
      catch (error) { if (!captureContextGone(error)) throw error; }
    },
    clearDeviceMetrics: session.clearDeviceMetrics,
    onEvent: (listener) => session.onEvent(listener),
    send: async (method, params) => {
      assertCurrent(method === "Input.dispatchKeyEvent" || method === "Input.insertText" || (method === "Runtime.callFunctionOn" && params?.functionDeclaration === SYNC_CONTROLLED_INPUT_VALUE));
      if (method === "DOM.focus" && emulatedFocus) {
        const document = await session.send("DOM.getDocument", { depth: -1, pierce: true }) as { root?: Parameters<typeof mainDocumentContainsNode>[0] };
        const nodeId = params?.backendNodeId;
        if (typeof nodeId !== "number" || (!mainDocumentContainsNode(document.root, nodeId)
          && !sameOriginSubframeDocumentContainsNode(document.root, nodeId, approval?.origin))) {
          throw new BrowserActionError("wrong-input-target", "the focus target is outside the main document; nothing more was done");
        }
        assertCurrent(false);
        emulatedFocusNode = nodeId;
      }
      if (method === "Input.setInterceptDrags") {
        if (!nativeDrag || typeof params?.enabled !== "boolean") throw new BrowserActionError("drag-unavailable", "no native drag sequence owns interception");
        if (params.enabled) { nativeDrag.enabled = true; nativeDrag.disabled = false; }
      }
      if (method === "Input.cancelDragging" && !nativeDrag) throw new BrowserActionError("drag-unavailable", "no native drag sequence owns cancellation");
      if (method === "Input.dispatchDragEvent" && (!nativeDrag?.data || params?.data !== nativeDrag.data
        || nativeDrag.enabled || !nativeDrag.disabled || !nativeDrag.cancelled || nativeDrag.error || nativeDrag.delivery().elsewhere !== 0)) {
        throw new BrowserActionError("drag-unavailable", "the native source drag has not been safely released; no drop was sent");
      }
      params = touch.checked(method, params);
      const echo = touch.watch(method, params);
      const pointer = method === "Input.dispatchTouchEvent" || method === "Input.dispatchMouseEvent";
      const phase = method === "Input.dispatchTouchEvent" ? params?.type : undefined;
      if (phase === "touchStart") touchOpen = true;
      if (phase === "touchMove") touchMoved = true;
      if (method === "Input.dispatchMouseEvent" && (params?.type === "mousePressed" || params?.type === "mouseReleased")) {
        const point = nativeInputPoint(guest, params.x, params.y);
        const button = params.button === "right" || params.button === "middle" ? params.button : "left";
        const clickCount = params.clickCount === 2 ? 2 : 1;
        const nativeModifiers = typeof params.modifiers === "number" && params.modifiers > 0
          ? cdpModifiersToNativeMask(params.modifiers) : undefined;
        attribution.armMouse(guest.id, {
          type: params.type === "mousePressed" ? "mouseDown" : "mouseUp",
          x: point.x,
          y: point.y,
          button,
          clickCount,
          ...(nativeModifiers !== undefined ? { modifiers: nativeModifiers } : {}),
        });
      }
      if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") {
        mouseOpen = true;
        mouseRelease = undefined;
      }
      if (method === "Input.dispatchMouseEvent" && params?.type === "mouseMoved" && params.buttons === 1 && nativeDrag) nativeDrag.awaitingPayload = true;
      try {
        if (method === "Input.dispatchDragEvent" && params?.type === "dragEnter" && nativeDrag?.data) {
          nativeDrag.destination = { x: params.x as number, y: params.y as number, data: nativeDrag.data };
        }
        if (method === "Input.dispatchDragEvent" && params?.type === "drop" && nativeDrag) nativeDrag.dropSent = true;
        const sent = session.send(method, params);
        if (method === "Runtime.releaseObject" && params?.objectId === snapshotObjectId) snapshotObjectId = undefined;
        if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") mouseRelease = sent;
        const result = pressDeadline !== null
          ? await within(sent, Math.min(INPUT_DISPATCH_MAX_MS, pressDeadline - Date.now()), live.callerSignal)
          : pointer ? await within(sent, INPUT_DISPATCH_MAX_MS) : await (live.waitForRead?.(sent) ?? sent);
        // Cancellation can discard a resolve reply at the post-send check or
        // prevent the reader's finally from dispatching its normal release.
        if (!input && method === "DOM.resolveNode") {
          const id = (result as { object?: { objectId?: unknown } })?.object?.objectId;
          if (typeof id === "string") snapshotObjectId = id;
        }
        if (method === "Input.cancelDragging" && nativeDrag) { nativeDrag.cancelled = true; mouseOpen = false; }
        if (method === "Input.setInterceptDrags" && params?.enabled === false && nativeDrag) {
          nativeDrag.enabled = false; nativeDrag.disabled = true; nativeDrag.stop();
        }
        if (method === "Input.dispatchDragEvent" && params?.type === "drop" && nativeDrag) nativeDrag.dropped = true;
        if (phase === "touchEnd" || phase === "touchCancel") {
          touchOpen = false;
          touchEnded = phase === "touchEnd";
        }
        if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") mouseOpen = false;
        await echo?.settle();
        if (emulatedFocus && (phase === "touchStart" || method === "DOM.focus"
          || method === "Input.dispatchMouseEvent" && params?.type === "mousePressed")) {
          // Keep native keyboard routing with chrome while page-local focus remains emulated.
          await returnNativeRouting();
        }
        // The action guard owns input completion: its last input may navigate.
        if (method.startsWith("Input.")) assertGuest();
        else assertCurrent(false);
        return result;
      } finally { echo?.stop(); }
    },
  };
  return {
    tabId: live.tab.handle,
    url: () => guest.getURL(),
    title: () => guest.getTitle(),
    cdp,
    releaseSnapshotObject: async () => {
      const objectId = snapshotObjectId;
      snapshotObjectId = undefined;
      if (!objectId || guest.isDestroyed() || live.tab.guest !== guest) return;
      // Only the original debugger session can dispose of its own handle.
      await session.send("Runtime.releaseObject", { objectId }).catch(() => {});
    },
    injectInput: (inject) => attribution.withAgentInput(guest.id, inject),
    press: async (run) => {
      const host = hostContentOrigin(guest);
      if (!host) {
        throw new BrowserActionError("no-pointer-position", "could not tell where the page sits in its window, so nothing was pressed; try again");
      }
      refuseIfWedged(host.windowId);
      return aloneInWindow(host.windowId, live.signal, async () => {
        refuseIfWedged(host.windowId);
        touchEnded = false;
        touchMoved = false;
        const deadline = Date.now() + PRESS_MAX_MS;
        pressDeadline = deadline;
        const watch = attribution.watchTouches(guest.id);
        try {
          let result: Awaited<ReturnType<typeof run>>;
          try {
            result = await run();
          } catch (err) {
            // A press whose end went out and then changed the document is a completed effect (the action guard decides); it still must have reached this page and no other.
            if (touchEnded && err instanceof BrowserActionError && err.code === "document-changed") {
              await confirmDelivery(watch, new AbortController().signal, false, deadline);
            }
            throw err;
          }
          await confirmDelivery(watch, live.signal, !touchMoved, deadline);
          return result;
        } finally {
          pressDeadline = null;
          if (touchOpen) {
            // The one dispatch made after a failure, past the document checks: it presses nothing, it only ends the window's open sequence.
            touchOpen = false;
            const cancelled = session.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
            try { await within(cancelled, INPUT_DISPATCH_MAX_MS); }
            catch { markWedged(host.windowId, guest, live.tab.handle, cancelled); }
          }
          watch.stop();
        }
      });
    },
    pointerInput: async (run) => {
      const host = hostContentOrigin(guest);
      if (!host) throw new BrowserActionError("no-pointer-position", "the page has no live input window");
      refuseIfWedged(host.windowId);
      return aloneInWindow(host.windowId, live.signal, async () => {
        refuseIfWedged(host.windowId);
        pressDeadline = Date.now() + PRESS_MAX_MS;
        try { return await run(); } finally { pressDeadline = null; }
      });
    },
    wheelInput: async (run) => {
      const host = hostContentOrigin(guest);
      if (!host) throw new BrowserActionError("no-pointer-position", "the page has no live input window");
      refuseIfWedged(host.windowId);
      return aloneInWindow(host.windowId, live.signal, async () => {
        refuseIfWedged(host.windowId);
        const watch = attribution.watchWheel(guest.id);
        pressDeadline = Date.now() + PRESS_MAX_MS;
        try {
          const value = await run();
          const until = Math.min(Date.now() + TAP_ECHO_MAX_MS, pressDeadline);
          let delivery = watch.delivery();
          while (!(delivery.started && delivery.ended) && Date.now() < until) {
            await sleep(TAP_POLL_MS, live.signal);
            throwIfAborted(live.signal);
            delivery = watch.delivery();
          }
          if (!delivery.started || !delivery.ended || delivery.elsewhere > 0) throw new BrowserActionError("input-not-delivered", "the scroll did not reach only the intended page");
          return value;
        } finally { pressDeadline = null; watch.stop(); }
      });
    },
    mouseDrag: async (run) => {
      const host = hostContentOrigin(guest);
      if (!host) throw new BrowserActionError("no-pointer-position", "the page has no live input window");
      refuseIfWedged(host.windowId);
      return aloneInWindow(host.windowId, live.signal, async () => {
        refuseIfWedged(host.windowId);
        const watch = attribution.watchMouse(guest.id);
        const state: NonNullable<typeof nativeDrag> = { enabled: false, disabled: false, cancelled: false, dropped: false, dropSent: false, awaitingPayload: false,
          delivery: () => watch.delivery(), stop: () => {} };
        nativeDrag = state;
        state.stop = session.onEvent((method, params) => {
          if (method !== "Input.dragIntercepted") return;
          try {
            assertCurrent(false);
            const delivery = watch.delivery();
            if (!state.enabled || !state.awaitingPayload || state.data || !mouseOpen || !delivery.pressed || delivery.elsewhere !== 0) {
              throw new BrowserActionError("invalid-drag-source", "the intercepted payload did not follow the observed source press; no drop was sent");
            }
            state.data = browserDragData(params.data, approval!.origin);
          } catch (error) { state.error = error; }
        });
        pressDeadline = Date.now() + PRESS_MAX_MS;
        try {
          const value = await run({ intercepted: () => {
            assertCurrent(false);
            if (state.error) throw state.error;
            return state.data;
          } });
          const until = Math.min(Date.now() + TAP_ECHO_MAX_MS, pressDeadline);
          let delivery = watch.delivery();
          while (!(delivery.pressed && (state.dropped || delivery.released)) && Date.now() < until) {
            await sleep(TAP_POLL_MS, live.signal);
            throwIfAborted(live.signal);
            delivery = watch.delivery();
          }
          if (state.error) throw state.error;
          if (!delivery.pressed || !(state.data ? state.dropped && state.cancelled && state.disabled : delivery.released)
            || delivery.elsewhere > 0) throw new BrowserActionError("input-not-delivered", "the drag did not reach only the intended page");
          return value;
        } catch (error) {
          if (state.dropSent) throw new BrowserActionError(state.dropped && error instanceof BrowserActionError ? error.code : "drag-outcome-unknown",
            state.dropped ? "the destination acknowledged the drop before this action stopped; do not repeat it automatically"
              : "the destination drop was sent but its outcome is unknown; do not repeat it automatically", true);
          throw error;
        } finally {
          pressDeadline = null;
          state.stop();
          try {
            let clean = true;
            // Only the private, same-action entered target may be cancelled. After drop dispatch, acknowledgement loss is never retry-safe.
            if (state.destination && !state.dropSent) {
              const destination = state.destination;
              await within(session.send("Input.dispatchDragEvent", { type: "dragCancel", ...destination }), INPUT_DISPATCH_MAX_MS)
                .catch(() => { clean = false; });
            }
            // Cleanup uses the original session even after document/user cancellation. Neither command can create a destination effect.
            if (mouseOpen || state.enabled) {
              if (!state.dropped) await within(session.send("Input.cancelDragging"), INPUT_DISPATCH_MAX_MS).then(() => { mouseOpen = false; }, () => { clean = false; });
              if (state.enabled) await within(session.send("Input.setInterceptDrags", { enabled: false }), INPUT_DISPATCH_MAX_MS).then(() => { state.enabled = false; }, () => { clean = false; });
            }
            if (!clean || (state.dropSent && !state.dropped)) {
              // An unproved cleanup or drop outcome cannot own later input.
              attached.delete(guest);
              releasePageSession(guest);
              try { guest.debugger.detach(); } catch { /* guest destruction also ends its session */ }
              markWedged(host.windowId, guest, live.tab.handle);
            }
          } finally {
            state.data = undefined;
            state.destination = undefined;
            state.error = undefined;
            nativeDrag = undefined;
            watch.stop();
            if (mouseOpen) markWedged(host.windowId, guest, live.tab.handle);
          }
        }
      });
    },
    mouseClick: async (run) => {
      const host = hostContentOrigin(guest);
      if (!host) throw new BrowserActionError("no-pointer-position", "the page has no live input window");
      refuseIfWedged(host.windowId);
      return aloneInWindow(host.windowId, live.signal, async () => {
        refuseIfWedged(host.windowId);
        const watch = attribution.watchMouse(guest.id);
        pressDeadline = Date.now() + PRESS_MAX_MS;
        const confirmMouseDelivery = async (signal: AbortSignal, deadline: number) => {
          const until = Math.min(Date.now() + TAP_ECHO_MAX_MS, deadline);
          let delivery = watch.delivery();
          while (!(delivery.pressed && delivery.released) && Date.now() < until) {
            await sleep(TAP_POLL_MS, signal);
            throwIfAborted(signal);
            delivery = watch.delivery();
          }
          if (!delivery.pressed || !delivery.released || delivery.elsewhere > 0) {
            throw new BrowserActionError("input-not-delivered", "the click did not reach only the intended page");
          }
        };
        try {
          const value = await run();
          await confirmMouseDelivery(live.signal, pressDeadline);
          return value;
        } catch (err) {
          if (!mouseOpen && err instanceof BrowserActionError && err.code === "document-changed") {
            await confirmMouseDelivery(new AbortController().signal, pressDeadline);
          }
          throw err;
        } finally {
          pressDeadline = null;
          watch.stop();
          // Only observe a release already sent. Synthesizing one here could activate the target.
          if (mouseOpen) markWedged(host.windowId, guest, live.tab.handle, mouseRelease);
        }
      });
    },
    releaseFocus: async (restoreNativeFocus = true) => {
      const releaseReceipt = restoreNativeFocus || emulatedFocus;
      try {
        if (emulatedFocus) {
          emulatedFocus = false;
          await session.send("Emulation.setFocusEmulationEnabled", { enabled: false });
        }
      } finally {
        if (releaseReceipt) await returnNativeRouting();
      }
    },
    focusPage: async () => {
      assertCurrent(false);
      if (attribution.isParkedAgentGuest(guest.id) || attribution.isIndependentGuest(guest.id)) { await preparePageFocus(); return; }
      try { await attribution.focusGuest(guest.id); }
      catch { assertCurrent(false); throw new BrowserActionError("no-focus", "the approved page did not take native keyboard focus"); }
      assertCurrent(false);
      const focused = await pollUntil(live.signal, FOCUS_MAX_MS, async () => {
        assertCurrent(false); return guest.focusedFrame === guest.mainFrame ? true : undefined;
      });
      if (!focused) throw new BrowserActionError("no-focus", "the approved main frame did not take native keyboard focus");
    },
    preparePageFocus,
    onDestroyed: (listener) => subscribeBrowserGuestDestroyed(guest, listener),
    signal: live.signal,
    documentId: () => live.tab.documentId,
    handbackGeneration: live.tab.handback?.generation,
    navigationOutcome: () => !live.callerSignal?.aborted && live.tab.controlMode !== "human-paused" && live.tab.guest === guest && !guest.isDestroyed() && live.tab.lease?.id === live.leaseId,
    iframeOrigins: () => guest.mainFrame.framesInSubtree
      .filter((frame) => frame !== guest.mainFrame)
      .map((frame) => browserOrigin(frame.url) ?? "opaque origin"),
    // Revalidate host identity and site grant in the same turn that dispatches the command.
    assertGrantCurrent: () => live.assertGrantCurrent?.(),
    assertCurrent: (keyboard) => { session.assertCurrent(); assertCurrent(keyboard); },
    assertKeyboardFrame: (tree, id) => checkFocusedFrame(guest, tree, id),
  };
}

// Fresh adapters share page interception and its native destruction cleanup.
const siteGates = new WeakMap<WebContents, BrowserSiteNavigationGate>();

// The page actions over real guests, as browser-tools.ts calls them. `origin` is the tools' own origin rule, passed in so both sides use one definition.
export function createBrowserPageActions(
  attribution: InputAttribution,
  originOf: (url: string) => string | null,
  hostContentOrigin: HostContentOrigin,
  previewHost: AgentPreviewHost,
  capturePixelRatioForGuest: (guest: WebContents) => number,
): BrowserPageActions<WebContents> {
  const withActivity = createBrowserTabActivity((guestId, awake) => attribution.setAgentTabAwake(guestId, awake));
  const awake = async <T>(live: LiveTab, act: () => Promise<T>): Promise<T> => {
    const guest = live.tab.guest;
    if (!guest || guest.isDestroyed()) throw new BrowserActionError("tab-gone", "the tab was closed");
    if (!attribution.isIndependentGuest(guest.id) && live.tab.opener !== "agent" || live.tab.owner === null || live.tab.targetKind !== "embedded") return act();
    const session = await cdpFor(guest, live.signal, () => attribution.documentChanged(guest.id));
    return withActivity(guest, live.signal, () => browserLayoutReady(session), act);
  };
  const installSiteGate = async (live: LiveTab, guest: WebContents, session: PageSession, signal: AbortSignal) => {
    session.assertCurrent();
    if (!live.authorizeSite) return;
    setBrowserPopupNavigation(live);
    siteGates.get(guest)?.();
    const frameId = (await frameTree(session)).frame.id;
    const stop = await gateBrowserSiteNavigation(session, frameId, {
      userControlled: () => live.tab.opener === "user" || live.tab.controlMode === "human-paused",
      active: () => !guest.isDestroyed() && live.tab.guest === guest && live.tab.controlMode !== "human-paused" && live.tab.lease?.id === live.leaseId && !live.callerSignal?.aborted,
      authorize: live.authorizeSite,
      signal,
    });
    try { session.assertCurrent(); }
    catch (error) { stop(); throw error; }
    let unsubscribe = () => {};
    const dispose = () => { stop(); unsubscribe(); };
    siteGates.set(guest, Object.assign(dispose, { waiting: stop.waiting, pausedMs: stop.pausedMs, assertAllowed: stop.assertAllowed }));
    unsubscribe = subscribeBrowserGuestDestroyed(guest, dispose);
  };
  const observeChallenge = async (live: LiveTab, guest: WebContents, session: CdpSession, signal: AbortSignal): Promise<BrowserChallenge | undefined> => {
    const documentId = live.tab.documentId;
    let challenge: BrowserChallenge | undefined;
    try { challenge = await detectBrowserChallenge(session, guest.getTitle(), signal); }
    catch { throwIfAborted(signal); } // Optional observation must not fail an otherwise usable page on unsupported reads.
    throwIfAborted(signal);
    if (guest.isDestroyed() || live.tab.guest !== guest) throw new BrowserActionError("tab-gone", "the tab was closed or replaced");
    return live.tab.documentId === documentId ? challenge : undefined;
  };
  // Run one input action with its tab's main frame watched, so the settle after it waits for a navigation the input started. The closing Page.enable
  // is a renderer round trip: navigation requests the page made while handling the input arrive before its reply (the same epilogue Playwright uses).
  const tracked = async (live: LiveTab, act: (session: PageSession) => Promise<void>): Promise<void> => awake(live, async () => {
    const guest = live.tab.guest;
    if (!guest || guest.isDestroyed()) throw new BrowserActionError("tab-gone", "the tab was closed");
    const session = await cdpFor(guest, live.signal, () => attribution.documentChanged(guest.id));
    const lifecycle = browserControlLifecycle(live, guest, listener => subscribeBrowserGuestDestroyed(guest, listener));
    actionNavigations.get(guest)?.stop();
    actionNavigations.delete(guest);
    const navigation = await watchActionNavigation(guest as unknown as NavigationGuest, session, live.waitForRead)
      .catch(error => { lifecycle.cancel(); throw error; });
    try {
      await installSiteGate(live, guest, session, lifecycle.signal);
      session.assertCurrent();
      await act(session);
      try {
        const enabled = session.send("Page.enable");
        await (live.waitForRead?.(enabled) ?? enabled);
      } catch (err) {
        throw new BrowserActionError("tab-gone", `the action was sent, but the tab stopped answering: ${(err as Error).message.slice(0, 200)}`, true);
      }
    } catch (err) {
      navigation.stop();
      lifecycle.cancel();
      throw err;
    }
    actionNavigations.set(guest, {
      get requested() { return navigation.requested; },
      get newDocument() { return navigation.newDocument; },
      outcome: (_signal, maxMs) => navigation.outcome(lifecycle.signal, maxMs, siteGates.get(guest)),
      stop: () => { navigation.stop(); lifecycle.cancel(); },
    });
  });
  const trackedClick = async (live: LiveTab, act: (target: ActionTarget) => Promise<void>) => {
    const guest = live.tab.guest;
    if (!guest || guest.isDestroyed()) throw new BrowserActionError("tab-gone", "the tab was closed");
    throwIfAborted(live.signal);
    if (live.callerSignal) throwIfAborted(live.callerSignal);
    assertPageAuthority(live, guest, true);
    const run = async (current: LiveTab) => {
      // A busy page may never answer even the first navigation-watcher read.
      const host = hostContentOrigin(guest);
      if (host) {
        const mark = wedgedWindows.get(host.windowId);
        if (mark?.pending && mark.guest !== guest) {
          // Let an acknowledgement already queued by the other page settle.
          await sleep(0, current.signal);
        } else if (mark?.pending) {
          await pollUntil(current.signal, INPUT_DRAIN_MS, async () => !mark.pending || wedgedWindows.get(host.windowId) !== mark || undefined);
        }
        refuseIfWedged(host.windowId);
      }
      throwIfAborted(current.signal);
      await tracked(current, async session => act(await targetFor(current, attribution, hostContentOrigin, true, session)));
    };
    if (live.tab.opener !== "user" || live.tab.targetKind !== "embedded") return run(live);

    // A document commit can be the outcome of this click. Only caller or
    // control loss should interrupt the wait across that transition.
    const control = browserControlLifecycle(live, guest, listener => subscribeBrowserGuestDestroyed(guest, listener));
    const stop = new AbortController();
    const callerSignal = live.callerSignal ? AbortSignal.any([stop.signal, live.callerSignal]) : stop.signal;
    // Unwind stalled reads as well as the outer wait so an abandoned click
    // does not retain its navigation watcher or input attribution scope.
    const deadline = Date.now() + CLICK_MAX_MS;
    const waitForRead: WaitForRead = pending => within(pending, deadline - Date.now(), callerSignal);
    const current = { ...live, callerSignal, signal: AbortSignal.any([live.signal, callerSignal]), waitForRead };
    let release: (() => void) | undefined;
    try {
      release = holdBrowserTabPainting(guest);
      await within(run(current), deadline - Date.now(), control.signal);
    } catch (error) {
      // Invalidate late continuations even when the original command never settles.
      stop.abort(error);
      throw error;
    } finally {
      control.stop();
      release?.();
    }
  };
  // After an action committed a new document, wait for its content as browser.navigate() does, so a read right after the action sees the new
  // page rather than an empty one. Only the readiness of the page is probed: the action already succeeded, so a failed probe is not its
  // failure, but a cancelled wait, a closed tab or a refused site still is, with the error browser.navigate() gives for each.
  // Like browser.navigate(), this runs after the commit budget in settle: the worst case is SETTLE_MAX_MS for the commit (site-approval
  // pauses excluded) plus browserContentSettleMs for content plus 500 ms of DOM settle. Every action that settles gets it (click, type,
  // pressKey, select, hover, drag, scroll, eval), but only when it committed a new document.
  async function settleActionDocument(guest: WebContents, callerSignal: AbortSignal, ready: BrowserPageReadiness): Promise<BrowserPageReadiness> {
    const closed = new AbortController();
    const unsubscribe = subscribeBrowserGuestDestroyed(guest, () => closed.abort(new Error("the browser tab was closed")));
    const signal = AbortSignal.any([callerSignal, closed.signal]);
    try {
      const session = await cdpFor(guest, signal, () => attribution.documentChanged(guest.id));
      await settleNewDocument(session, signal, () => siteGates.get(guest)?.assertAllowed());
    } catch (err) {
      throwIfAborted(signal);
      siteGates.get(guest)?.assertAllowed();
      if (err instanceof BrowserActionError && (err.code === "debugger-unavailable" || err.code === "tab-gone")) throw err;
    } finally { unsubscribe(); }
    return ready;
  }
  return {
    prepare: async (live) => {
      const guest = live.tab.guest;
      if (!guest || guest.isDestroyed()) throw new BrowserActionError("tab-gone", "the tab was closed");
      await cdpFor(guest, live.signal, () => attribution.documentChanged(guest.id));
      throwIfAborted(live.signal);
      if (live.tab.guest !== guest) throw new BrowserActionError("tab-gone", "the tab was replaced");
    },
    snapshot: async (live: LiveTab, options: BrowserSnapshotOptions) => awake(live, async () => {
      const guest = live.tab.guest;
      if (!guest || guest.isDestroyed()) throw new BrowserActionError("tab-gone", "the tab was closed");
      const [target, session] = await Promise.all([
        targetFor(live, attribution, hostContentOrigin),
        cdpFor(guest, live.signal, () => attribution.documentChanged(guest.id)),
      ]);
      const [shot, challenge] = await Promise.all([
        snapshot(target, options).finally(target.releaseSnapshotObject),
        observeChallenge(live, guest, session, live.signal),
      ]);
      target.assertCurrent?.(false);
      return { ...shot, ...(challenge ? { challenge } : {}) };
    }),
    readText: async (live: LiveTab) => awake(live, async () => {
      const guest = live.tab.guest;
      if (!guest || guest.isDestroyed()) throw new BrowserActionError("tab-gone", "the tab was closed");
      const target = await targetFor(live, attribution, hostContentOrigin);
      const nodes = await fullTree(target.cdp);
      throwIfAborted(target.signal);
      const session = await cdpFor(guest, live.signal, () => attribution.documentChanged(guest.id));
      const challenge = await observeChallenge(live, guest, session, live.signal);
      target.assertCurrent?.(false);
      return { url: target.url(), title: target.title(), ...readablePageText(nodes), ...(challenge ? { challenge } : {}) };
    }),
    screenshot: async (live: LiveTab, options) => {
      return runBrowserCapture(live.signal, TOOL_TIMEOUT_POLICY.browserCaptureMs, async (operation) => {
        const scoped = { ...live, signal: operation.signal };
        return awake(scoped, async () => {
          const target = await operation.wait(targetFor(scoped, attribution, hostContentOrigin));
          const guest = live.tab.guest;
          if (!guest || guest.isDestroyed()) throw new BrowserActionError("tab-gone", "the tab was closed");
          const pixelRatio = capturePixelRatioForGuest(guest);
          const assertCaptureCurrent = () => {
            target.assertCurrent?.(false);
            if (capturePixelRatioForGuest(guest) !== pixelRatio) throw new BrowserActionError("screenshot-unavailable", "the viewport changed during capture");
          };
          const effectiveFormat = options?.format ?? "jpeg";
          const normalizedOptions: BrowserScreenshotOptions = {
            ...options,
            format: effectiveFormat,
            ...(effectiveFormat === "jpeg" ? { quality: options?.quality ?? 80 } : {}),
          };
          return captureScreenshot({ ...target, captureViewport: () => captureBrowserViewport(guest, assertCaptureCurrent, pixelRatio, target.cdp) }, operation, normalizedOptions, browserRefs, pixelRatio);
        });
      });
    },
    capturePreview: (live: LiveTab, png) => captureAgentPreview(live.tab, png, previewHost, { signals: [live.signal, live.callerSignal] }),
    hover: async (live, ref) => tracked(live, async (session) => hover(await targetFor(live, attribution, hostContentOrigin, true, session), ref)),
    drag: async (live, sourceRef, targetRef) => tracked(live, async (session) => drag(await targetFor(live, attribution, hostContentOrigin, true, session), sourceRef, targetRef)),
    select: async (live, ref, value) => tracked(live, async (session) => select(await targetFor(live, attribution, hostContentOrigin, true, session), ref, value)),
    scroll: async (live, ref, direction, pixels) => tracked(live, async (session) => scroll(await targetFor(live, attribution, hostContentOrigin, true, session), ref, direction, pixels)),
    upload: async (live, ref, options) => awake(live, async () => {
      if (!live.approval) throw new BrowserActionError("upload-unapproved", "upload requires approval for the current document");
      return upload(await targetFor(live, attribution, hostContentOrigin, true), ref, { ...options, ...live.approval, ref, signal: live.signal });
    }),
    waitFor: async (live: LiveTab, options: { text?: string; timeMs?: number; download?: boolean }) =>
      awake(live, async () => {
        const target = await targetFor(live, attribution, hostContentOrigin);
        const guest = live.tab.guest;
        if (options.download !== true || !guest) return waitFor(target, options);
        const guestId = guest.id;
        return waitFor(target, options, (settled) => dismissedPageDialogs.onceDownloadSettled(guestId, settled));
      }),
    click: async (live: LiveTab, ref: string, clickInput?: readonly BrowserModifierKey[] | BrowserClickOptions) =>
      trackedClick(live, target => click(target, ref, browserRefs, live.onObservationTarget, clickInput)),
    clickAt: async (live: LiveTab, x: number, y: number, clickInput?: readonly BrowserModifierKey[] | BrowserClickOptions) =>
      trackedClick(live, target => clickAt(target, x, y, clickInput)),
    type: async (live: LiveTab, ref: string, text: string, options: { submit?: boolean }) =>
      tracked(live, async (session) => type(await targetFor(live, attribution, hostContentOrigin, true, session), ref, text, options, browserRefs, live.onObservationTarget)),
    pressKey: async (live: LiveTab, key: string, ref?: string, modifiers?: readonly BrowserModifierKey[]) =>
      tracked(live, async (session) => pressKey(await targetFor(live, attribution, hostContentOrigin, true, session), key, ref, browserRefs, modifiers)),
    evalPage: async (live: LiveTab, expression: string, args: readonly unknown[] | undefined, timeoutMs: number) => {
      let result!: BrowserEvalResult;
      await tracked(live, async (session) => {
        const target = await targetFor(live, attribution, hostContentOrigin, true, session);
        result = await evaluateBrowserExpression(target, live.tab, expression, args, timeoutMs);
      });
      return result;
    },
    fetchPage: async (live: LiveTab, options: BrowserPageFetchOptions) =>
      awake(live, async () => {
        throwIfAborted(live.signal);
        live.assertGrantCurrent?.();
        options.assertAuthorized?.();
        const guest = live.tab.guest;
        if (!guest || guest.isDestroyed()) throw new BrowserActionError("tab-gone", "the tab was closed");
        if (live.approval && (live.approval.tabId !== live.tab.handle || live.approval.origin !== browserOrigin(guest.getURL())
          || live.approval.documentId !== live.tab.documentId || live.approval.controlGeneration !== live.tab.controlGeneration)) {
          throw new BrowserActionError("document-changed", "this tab or document is no longer the approved target; nothing more was done");
        }
        return executeBrowserPageFetch(live.tab, options, live.signal);
      }),
    navigate: async (live: LiveTab, url: string, approvedOrigin: string) => awake(live, async () => {
      const guest = live.tab.guest;
      if (!guest || guest.isDestroyed()) throw new BrowserActionError("tab-gone", "the tab was closed");
      const session = await cdpFor(guest, live.signal, () => attribution.documentChanged(guest.id));
      const lifecycle = browserControlLifecycle(live, guest, listener => subscribeBrowserGuestDestroyed(guest, listener));
      try {
        await installSiteGate(live, guest, session, lifecycle.signal);
        session.assertCurrent();
        const loaded = await navigate(guest as unknown as NavigableGuest, url, approvedOrigin, lifecycle.signal, originOf, live.authorizeSite !== undefined, siteGates.get(guest));
        await settleNewDocument(session, lifecycle.signal, () => siteGates.get(guest)?.assertAllowed());
        const documentId = live.tab.documentId;
        const challenge = await observeChallenge(live, guest, session, lifecycle.signal);
        const gate = siteGates.get(guest);
        while (gate?.waiting()) { gate.assertAllowed(); await sleep(SETTLE_POLL_MS, lifecycle.signal); }
        gate?.assertAllowed();
        throwIfAborted(lifecycle.signal);
        session.assertCurrent();
        return { ...loaded, url: guest.getURL(), ...(challenge && live.tab.documentId === documentId ? { challenge } : {}) };
      }
      finally { lifecycle.cancel(); }
    }),
    settle: async (live: LiveTab) => {
      const guest = live.tab.guest;
      if (!guest || guest.isDestroyed()) throw new BrowserActionError("tab-gone", "the tab was closed");
      const navigation = actionNavigations.get(guest);
      actionNavigations.delete(guest);
      if (navigation && !navigation.requested && !guest.isLoading()) {
        const currentUrl = guest.getURL();
        if (browserOrigin(currentUrl) !== null) {
          navigation.stop();
          return { url: currentUrl };
        }
      }
      const started = Date.now();
      const gate = siteGates.get(guest);
      const pausedBefore = gate?.pausedMs() ?? 0;
      // The action's navigation watch, and with it the control lifecycle its site gate answers to, lasts until the page is ready to read.
      try {
        await navigation?.outcome(live.signal, SETTLE_MAX_MS);
        const ready = await settle(guest, live.signal, Math.max(0, SETTLE_MAX_MS - (Date.now() - started - ((gate?.pausedMs() ?? 0) - pausedBefore))));
        return navigation?.newDocument ? await settleActionDocument(guest, live.signal, ready) : ready;
      } finally { navigation?.stop(); }
    },
  };
}
