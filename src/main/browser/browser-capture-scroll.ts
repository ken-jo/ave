import type { BrowserCaptureScroll } from "../../shared/browser-capture.js";
import { BrowserActionError, type CdpSession } from "./browser-action-guard.js";
import { clearSomOverlayParameters, renderSomOverlayParameters } from "./browser-action-scripts.js";

const CAPTURE_SCROLL = `function(x, y) {
  return new Promise(resolve => {
    const beforeX = scrollX, beforeY = scrollY;
    const done = () => {
      window.removeEventListener('scrollend', done);
      resolve({ x: scrollX, y: scrollY });
    };
    window.addEventListener('scrollend', done, { once: true });
    window.scrollTo({ left: x, top: y, behavior: 'instant' });
    if (scrollX === beforeX && scrollY === beforeY) done();
  });
}`;

const CAPTURE_HIDE_STICKY = `function() {
  const saved = [];
  for (const element of document.querySelectorAll("*")) {
    const position = getComputedStyle(element).position;
    if (position !== "fixed" && position !== "sticky") continue;
    saved.push({ element, visibility: element.style.visibility });
    element.style.visibility = "hidden";
  }
  globalThis.__aveCaptureHiddenSticky = saved;
  return saved.length;
}`;

const CAPTURE_RESTORE_STICKY = `function() {
  const saved = globalThis.__aveCaptureHiddenSticky;
  if (!Array.isArray(saved)) return false;
  for (const entry of saved) {
    if (entry && entry.element && entry.element.style) entry.element.style.visibility = entry.visibility ?? "";
  }
  delete globalThis.__aveCaptureHiddenSticky;
  return true;
}`;

export function captureContextGone(error: unknown): boolean {
  return error instanceof Error && /Cannot find context|Execution context was destroyed/iu.test(error.message);
}

/** Await scroll completion before readback; coordinates alone can precede scroll event delivery. */
export function captureScrollParameters(position: BrowserCaptureScroll): Record<string, unknown> {
  return { executionContextId: position.executionContextId, functionDeclaration: CAPTURE_SCROLL, returnByValue: true, awaitPromise: true,
    arguments: [{ value: position.x }, { value: position.y }] };
}

export function restoreCaptureStickyParameters(executionContextId: number): Record<string, unknown> {
  return { executionContextId, functionDeclaration: CAPTURE_RESTORE_STICKY, returnByValue: true, arguments: [] };
}

export async function captureScrollContext(cdp: CdpSession): Promise<number> {
  const tree = await cdp.send("Page.getFrameTree") as { frameTree?: { frame?: { id?: string } } };
  if (!tree.frameTree?.frame?.id) throw new BrowserActionError("screenshot-unavailable", "the page has no capture frame");
  const world = await cdp.send("Page.createIsolatedWorld", { frameId: tree.frameTree.frame.id, worldName: "ave-browser-capture" }) as { executionContextId?: number };
  if (!Number.isSafeInteger(world.executionContextId)) throw new BrowserActionError("screenshot-unavailable", "the page has no capture context");
  return Number(world.executionContextId);
}

export async function scrollBrowserCapture(cdp: CdpSession, position: BrowserCaptureScroll): Promise<void> {
  const result = await cdp.send("Runtime.callFunctionOn", captureScrollParameters(position)) as { exceptionDetails?: unknown };
  if (result.exceptionDetails) throw new BrowserActionError("screenshot-unavailable", "the page could not scroll for capture");
}

export async function hideCaptureStickyElements(cdp: CdpSession, executionContextId: number): Promise<boolean> {
  try {
    const result = await cdp.send("Runtime.callFunctionOn", {
      executionContextId, functionDeclaration: CAPTURE_HIDE_STICKY, returnByValue: true, arguments: [],
    }) as { exceptionDetails?: unknown };
    return !result?.exceptionDetails;
  } catch (error) {
    if (captureContextGone(error)) throw error;
    return false;
  }
}

export async function restoreCaptureStickyElements(cdp: CdpSession, executionContextId: number): Promise<void> {
  if (cdp.restoreCaptureSticky) {
    await cdp.restoreCaptureSticky(executionContextId);
    return;
  }
  await cdp.send("Runtime.callFunctionOn", restoreCaptureStickyParameters(executionContextId));
}

export interface SomBox {
  readonly ref: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export async function renderCaptureSomOverlay(cdp: CdpSession, executionContextId: number, boxes: readonly SomBox[]): Promise<number> {
  const result = await cdp.send("Runtime.callFunctionOn", renderSomOverlayParameters(executionContextId, JSON.stringify(boxes))) as {
    result?: { value?: unknown };
    exceptionDetails?: unknown;
  };
  if (result?.exceptionDetails) return 0;
  return typeof result?.result?.value === "number" ? result.result.value : 0;
}

export async function clearCaptureSomOverlay(cdp: CdpSession, executionContextId: number): Promise<void> {
  if (cdp.clearCaptureSomOverlay) {
    await cdp.clearCaptureSomOverlay(executionContextId);
    return;
  }
  await cdp.send("Runtime.callFunctionOn", clearSomOverlayParameters(executionContextId));
}
