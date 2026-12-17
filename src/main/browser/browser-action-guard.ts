import { BrowserDocumentChangedError } from "./browser-tab-registry.js";
import { browserOrigin } from "../../shared/browser-tools.js";
import { browserDragData, type BrowserDragData } from "./browser-drag-data.js";
import { BROWSER_ACTION_WORLD, SELECT_NATIVE_OPTION } from "./browser-select-script.js";
import {
  PAGE_HAS_FOCUS,
  READ_EDITABLE_TEXT,
  SHADOW_HIT_TEST,
  SYNC_CONTROLLED_INPUT_VALUE,
  WAIT_FOR_DOM_SETTLE,
} from "./browser-action-scripts.js";

const HOST_NODE_STRING_SCRIPTS: ReadonlySet<string> = new Set([SELECT_NATIVE_OPTION, SYNC_CONTROLLED_INPUT_VALUE]);
const HOST_NODE_ZERO_ARG_SCRIPTS: ReadonlySet<string> = new Set([READ_EDITABLE_TEXT]);
const HOST_WORLD_SCRIPTS: ReadonlySet<string> = new Set([PAGE_HAS_FOCUS, SHADOW_HIT_TEST, WAIT_FOR_DOM_SETTLE]);
import type { BrowserCaptureScroll, BrowserViewportImage } from "../../shared/browser-capture.js";

interface NativeDragReceipt { intercepted(): BrowserDragData | undefined }

export interface CdpSession {
  readonly captureKey?: object;
  readonly fullPageTiling?: boolean;
  clearDeviceMetrics?(): Promise<void>;
  restoreCaptureScroll?(position: BrowserCaptureScroll): Promise<void>;
  restoreCaptureSticky?(executionContextId: number): Promise<void>;
  clearCaptureSomOverlay?(executionContextId: number): Promise<void>;
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void;
}

// Guests whose debugger session the agent's page actions opened and still own. A debugger attached by anything else (DevTools
// clients, the e2e focus-emulation policy) is not evidence that the agent drove the guest.
const ownedPageSessions = new WeakSet<object>();

export function ownPageSession(guest: object): void { ownedPageSessions.add(guest); }
export function releasePageSession(guest: object): void { ownedPageSessions.delete(guest); }
export function ownsPageSession(guest: object): boolean { return ownedPageSessions.has(guest); }

export class BrowserActionError extends Error {
  constructor(readonly code: string, message: string, readonly effectCommitted = false) {
    super(message);
    this.name = "BrowserActionError";
  }
}

/** Thrown when a page modal dialog interrupts a running browser_batch sequence. */
export class DialogOpenError extends BrowserActionError {
  constructor(readonly dialogType: string, readonly dialogMessage: string) {
    super("dialog-open", `batch aborted: a ${dialogType} dialog opened (${dialogMessage.slice(0, 120)})`, true);
    this.name = "DialogOpenError";
  }
}

export interface ActionTarget {
  readonly tabId: string;
  url(): string;
  title(): string;
  readonly cdp: CdpSession;
  injectInput<T>(inject: () => Promise<T>): Promise<T>;
  // Run one press (pointer move, touch start, touch end) as the only touch sequence in the page's window, and fail unless it reached this page.
  press<T>(run: () => Promise<T>): Promise<T>;
  pointerInput<T>(run: () => Promise<T>): Promise<T>;
  wheelInput<T>(run: () => Promise<T>): Promise<T>;
  releaseFocus(restoreNativeFocus?: boolean): void | Promise<void>;
  focusPage(): Promise<void>;
  preparePageFocus?(): Promise<void>;
  mouseDrag?<T>(run: (receipt: NativeDragReceipt) => Promise<T>): Promise<T>;
  mouseClick?<T>(run: () => Promise<T>): Promise<T>;
  navigationOutcome?(): boolean;
  onDestroyed?(listener: () => void): () => void;
  readonly signal: AbortSignal;
  // Host frame metadata also includes children outside the protocol target.
  iframeOrigins?(): readonly string[];
  documentId?(): number;
  readonly handbackGeneration?: number | undefined;
  readonly initialFrameId?: string;
  readonly initialLoaderId?: string;
  captureViewport?(): Promise<BrowserViewportImage>;
  // Revalidate host identity and site grant in the same turn that dispatches the command.
  assertGrantCurrent?(): void;
  assertCurrent?(keyboard: boolean): void;
  assertKeyboardFrame?(tree: FrameTree, expectedId: string): void;
}

export interface FrameTree {
  frame: { id: string; loaderId: string; url: string; securityOrigin?: string };
  childFrames?: FrameTree[];
}

export interface DomNode {
  nodeId?: number;
  assignedSlot?: { backendNodeId?: number };
  backendNodeId?: number;
  nodeName?: string;
  attributes?: string[];
  frameId?: string;
  documentURL?: string;
  contentDocument?: DomNode;
  children?: DomNode[];
  shadowRoots?: DomNode[];
}

export function nodeAttributes(node: { attributes?: string[] } | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  const attributes = node?.attributes;
  if (!attributes) return values;
  for (let index = 0; index + 1 < attributes.length; index += 2) {
    const key = attributes[index];
    const value = attributes[index + 1];
    if (key !== undefined && value !== undefined) {
      values[key.toLowerCase()] = value;
    }
  }
  return values;
}

/** Reason a field is refused for agent typing, or null when it is not sensitive. */
export function sensitiveFieldReason(attributes: Readonly<Record<string, string>>): string | null {
  if ((attributes.type ?? "").trim().toLowerCase() === "password") return "a password field";
  const tokens = (attributes.autocomplete ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.some((token) => token.startsWith("cc-"))) return "a payment card field";
  if (tokens.includes("one-time-code")) return "a one-time code field";
  if (tokens.includes("current-password") || tokens.includes("new-password")) return "a password field";
  return null;
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    const reason = signal.reason instanceof Error ? signal.reason.message.slice(0, 200) : "cancelled";
    throw new BrowserActionError(signal.reason instanceof BrowserDocumentChangedError ? "document-changed" : "cancelled", `nothing more was done: ${reason}`);
  }
}

function changed(): never {
  throw new BrowserActionError("document-changed", "the approved document changed; nothing more was done. Take a new snapshot and ask again");
}

function wrongTarget(): never {
  throw new BrowserActionError("wrong-input-target", "the input would reach another element or frame; nothing more was done. Take a new snapshot");
}

export async function frameTree(cdp: CdpSession): Promise<FrameTree> {
  const result = await cdp.send("Page.getFrameTree") as { frameTree?: FrameTree };
  if (!result.frameTree?.frame.id || !result.frameTree.frame.loaderId) changed();
  return result.frameTree;
}

export function mainDocumentContainsNode(node: DomNode | undefined, id: number): boolean {
  if (!node) return false;
  if (!node.nodeName || /^(?:IFRAME|FRAME)$/i.test(node.nodeName)) return false;
  if (node.backendNodeId === id) return true;
  return [...(node.children ?? []), ...(node.shadowRoots ?? [])].some((child) => mainDocumentContainsNode(child, id));
}

/** Collects nested child frames whose URLs match `origin`, stopping whenever a cross-origin or opaque frame is reached. */
export function collectSameOriginChildFrames(tree: FrameTree, origin: string): Map<string, string> {
  const collected = new Map<string, string>();
  const visit = (children: readonly FrameTree[] | undefined): void => {
    for (const child of children ?? []) {
      if (browserOrigin(child.frame.url) !== origin) continue;
      if (!child.frame.securityOrigin || browserOrigin(child.frame.securityOrigin) !== origin) continue;
      if (!child.frame.id || !child.frame.loaderId) continue;
      collected.set(child.frame.id, child.frame.loaderId);
      visit(child.childFrames);
    }
  };
  visit(tree.childFrames);
  return collected;
}

/** Include the full ancestor chain, since a stable child id alone cannot identify its embedding document. */
export function frameDocumentPath(tree: FrameTree, id: string, origin: string): string | undefined {
  let remaining = 512;
  const visit = (node: FrameTree, path: string): string | undefined => {
    if (--remaining < 0) return undefined;
    const frame = node.frame;
    if (!frame.id || !frame.loaderId || browserOrigin(frame.url) !== origin
      || (node !== tree && !frame.securityOrigin)
      || (frame.securityOrigin !== undefined && browserOrigin(frame.securityOrigin) !== origin)) return undefined;
    const current = path + JSON.stringify([frame.id, frame.loaderId, frame.url, frame.securityOrigin]);
    if (frame.id === id) return current;
    for (const child of node.childFrames ?? []) {
      if (remaining <= 0) break;
      const result = visit(child, current);
      if (result) return result;
    }
    return undefined;
  };
  return visit(tree, "");
}

/** Verifies `id` resides inside the allowed same-origin child frame `targetFrameId` (including its open shadow roots). */
export function sameOriginFrameContainsNode(
  node: DomNode | undefined,
  targetFrameId: string,
  id: number,
  allowedFrameIds: ReadonlySet<string>,
): boolean {
  if (!node || !allowedFrameIds.has(targetFrameId)) return false;
  if (node.nodeName && /^(?:IFRAME|FRAME)$/i.test(node.nodeName)) {
    if (!node.frameId || !allowedFrameIds.has(node.frameId)) return false;
    if (node.frameId === targetFrameId) return mainDocumentContainsNode(node.contentDocument, id);
    return sameOriginFrameContainsNode(node.contentDocument, targetFrameId, id, allowedFrameIds);
  }
  return [...(node.children ?? []), ...(node.shadowRoots ?? [])].some((child) =>
    sameOriginFrameContainsNode(child, targetFrameId, id, allowedFrameIds));
}

/** Verifies `id` resides inside a same-origin iframe contentDocument whose documentURL matches `origin`. */
export function sameOriginSubframeDocumentContainsNode(node: DomNode | undefined, id: number, origin: string | undefined): boolean {
  if (!node || !origin) return false;
  if (node.nodeName && /^(?:IFRAME|FRAME)$/i.test(node.nodeName)) {
    const doc = node.contentDocument;
    if (!doc?.documentURL || browserOrigin(doc.documentURL) !== origin) return false;
    return mainDocumentContainsNode(doc, id) || sameOriginSubframeDocumentContainsNode(doc, id, origin);
  }
  return [...(node.children ?? []), ...(node.shadowRoots ?? [])].some((child) =>
    sameOriginSubframeDocumentContainsNode(child, id, origin));
}

export function activationPath(root: DomNode, id: number, allowed: ReadonlySet<string>): DomNode[] {
  const path: DomNode[] = [];
  const visit = (node: DomNode): boolean => {
    if (/^(?:IFRAME|FRAME)$/i.test(node.nodeName ?? "")) {
      return !!node.frameId && allowed.has(node.frameId) && !!node.contentDocument && visit(node.contentDocument);
    }
    if (node.backendNodeId === id || node.children?.some(visit) || node.shadowRoots?.some(visit)) {
      path.push(node);
      return true;
    }
    return false;
  };
  visit(root);
  return path;
}

const DOUBLE_CLICK_CONTROLS = new Set(["BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY", "OPTION", "AREA", "AUDIO", "VIDEO"]);
const DOUBLE_CLICK_ROLES = new Set([
  "button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "checkbox", "radio", "switch", "tab", "option",
  "textbox", "combobox", "searchbox", "slider", "spinbutton", "treeitem",
]);

function interactiveDoubleClick(): never {
  throw new BrowserActionError("interactive-double-click", "double-click is only for non-interactive content; use click");
}

// Walk the actual hit and its ancestors on each press, including the host of a
// shadow tree and the slot path of distributed content. Disabled controls count.
async function assertPlainDoubleClick(
  read: CdpSession["send"], hit: number, expected: number, frame: string, main: string, frames: ReadonlySet<string>,
): Promise<void> {
  const { root } = await read("DOM.getDocument", { depth: -1, pierce: true }) as { root?: DomNode };
  if (!root || !(frame === main ? mainDocumentContainsNode(root, hit) : sameOriginFrameContainsNode(root, frame, hit, frames))) wrongTarget();
  const path = activationPath(root, hit, frames);
  if (!path.some(node => node.backendNodeId === expected)) wrongTarget();
  const paths = [path];
  const checked = new Set<DomNode>();
  for (const chain of paths) {
    for (const [index, node] of chain.entries()) {
      if (checked.has(node)) continue;
      checked.add(node);
      const name = node.nodeName?.toUpperCase();
      if (!name) wrongTarget();
      const attrs = nodeAttributes(node);
      if (DOUBLE_CLICK_CONTROLS.has(name) || (name === "A" && ("href" in attrs || "xlink:href" in attrs))
        || (attrs.role ?? "").toLowerCase().split(/\s+/).some(role => DOUBLE_CLICK_ROLES.has(role))
        || ("contenteditable" in attrs && attrs.contenteditable?.toLowerCase() !== "false")
        || Object.keys(attrs).some(key => /^(?:on)?(?:click|dblclick|auxclick|command|commandfor)$/.test(key))) interactiveDoubleClick();
      if (node.assignedSlot) {
        const slot = node.assignedSlot.backendNodeId;
        if (!slot) wrongTarget();
        const slotted = activationPath(root, slot, frames);
        if (!slotted.length) wrongTarget();
        paths.push(slotted);
      }
      if (name.startsWith("#") || !name.includes("-")) continue;
      // Both enabled and disabled form-associated custom elements are controls.
      // Require positive membership of this exact node in the non-control set.
      const parent = chain[index + 1];
      if (!parent?.nodeId || !node.nodeId) interactiveDoubleClick();
      const selector = parent.nodeName?.startsWith("#")
        ? ":not(:enabled):not(:disabled)" : ":scope > :not(:enabled):not(:disabled)";
      try {
        const matches = await read("DOM.querySelectorAll", { nodeId: parent.nodeId, selector }) as { nodeIds?: number[] };
        if (!matches.nodeIds?.includes(node.nodeId)) interactiveDoubleClick();
      } catch (error) {
        if (error instanceof BrowserActionError) throw error;
        interactiveDoubleClick();
      }
    }
  }
}

export interface GuardedActionTarget extends ActionTarget {
  readonly initialFrameId: string;
  readonly initialLoaderId: string;
  readonly sameOriginFrames: ReadonlyMap<string, string>;
  expectNode(id: number, frameId?: string): void;
  requirePlainDoubleClick(): void;
  finishWithInput<T>(dispatch: () => Promise<T>): Promise<T>;
}

// One document lease, invalidated by navigation, checked at every CDP boundary.
export async function withGuardedAction(
  target: ActionTarget,
  work: (target: GuardedActionTarget) => Promise<void>,
): Promise<void> {
  throwIfAborted(target.signal);
  const origin = browserOrigin(target.url());
  if (!origin) changed();
  let invalidated = false;
  let finishingInput = false;
  let completedInput = false;
  let inputNode: number | undefined;
  let doubleClick = false;
  let touchPoint: { x: number; y: number } | undefined;
  let selectionContextId: number | undefined;
  let selectionContextFrameId: string | undefined;
  let selectionObjectId: string | undefined;
  const stop = target.cdp.onEvent((method) => {
    if (method === "Page.frameNavigated" || method === "Page.frameDetached" || method === "DOM.documentUpdated") invalidated = true;
  });
  const assertCurrent = (keyboard = false) => {
    throwIfAborted(target.signal);
    if (invalidated || browserOrigin(target.url()) !== origin) changed();
    target.assertGrantCurrent?.();
    target.assertCurrent?.(keyboard);
  };
  const read = async (method: string, params?: Record<string, unknown>) => {
    assertCurrent();
    const result = await target.cdp.send(method, params);
    assertCurrent();
    return result;
  };
  try {
    assertCurrent();
    const initial = await frameTree({ ...target.cdp, send: read });
    if (browserOrigin(initial.frame.url) !== origin) changed();
    const frameId = initial.frame.id;
    const loaderId = initial.frame.loaderId;
    const sameOriginFrames = collectSameOriginChildFrames(initial, origin);
    const sameOriginFrameIds = new Set(sameOriginFrames.keys());
    let expectedFrameId = frameId;
    assertCurrent();
    const guarded: Parameters<typeof work>[0] = {
      ...target,
      initialFrameId: frameId,
      initialLoaderId: loaderId,
      sameOriginFrames,
      assertCurrent,
      requirePlainDoubleClick: () => { doubleClick = true; },
      expectNode: (id, targetFrameId) => {
        inputNode = id;
        if (targetFrameId !== undefined && targetFrameId !== frameId) {
          if (!sameOriginFrames.has(targetFrameId)) wrongTarget();
          expectedFrameId = targetFrameId;
        } else {
          expectedFrameId = frameId;
        }
      },
      // A navigation after this dispatch is a completed effect. Unwind the sequence without sending releases, verification or submit to a new page.
      finishWithInput: async (dispatch) => {
        finishingInput = true;
        try { return await dispatch(); } finally { finishingInput = false; }
      },
      cdp: {
        onEvent: (listener) => target.cdp.onEvent(listener),
        send: async (method, params) => {
          assertCurrent();
          const input = method.startsWith("Input.");
          const keyboard = method === "Input.dispatchKeyEvent" || method === "Input.insertText";
          const controlledInput = method === "Runtime.callFunctionOn" && params?.functionDeclaration === SYNC_CONTROLLED_INPUT_VALUE;
          const requiresFocus = keyboard || controlledInput;
          const upload = method === "DOM.setFileInputFiles";
          const runtimeEval = method === "Runtime.evaluate";
          const runtimeToggle = method === "Runtime.enable" || method === "Runtime.disable";
          const isWorldProbeCall = method === "Runtime.callFunctionOn"
            && typeof params?.functionDeclaration === "string"
            && HOST_WORLD_SCRIPTS.has(params.functionDeclaration);
          const effect = input || upload || runtimeEval || method === "DOM.focus" || method === "DOM.scrollIntoViewIfNeeded"
            || (method === "Runtime.callFunctionOn" && !isWorldProbeCall);
          if (runtimeToggle && params !== undefined && Object.keys(params).length > 0) wrongTarget();
          if (runtimeEval) {
            const hasUniqueContextId = typeof params?.uniqueContextId === "string" && params.uniqueContextId.length > 0;
            const hasContextId = typeof params?.contextId === "number" && Number.isInteger(params.contextId);
            if (hasUniqueContextId === hasContextId) wrongTarget();
          }
          if (method === "Page.createIsolatedWorld" && ((params?.frameId !== frameId && params?.frameId !== expectedFrameId)
            || params.worldName !== BROWSER_ACTION_WORLD
            || Object.keys(params).some(key => key !== "frameId" && key !== "worldName"))) wrongTarget();
          if (method === "DOM.resolveNode") {
            if (inputNode === undefined || selectionContextId === undefined
              || (selectionContextFrameId !== undefined && selectionContextFrameId !== expectedFrameId)
              || params?.backendNodeId !== inputNode
              || params.executionContextId !== selectionContextId
              || Object.keys(params).some(key => key !== "backendNodeId" && key !== "executionContextId")) wrongTarget();
            const document = await read("DOM.getDocument", { depth: -1, pierce: true }) as { root?: DomNode };
            const allowed = expectedFrameId === frameId
              ? mainDocumentContainsNode(document.root, inputNode)
              : sameOriginFrameContainsNode(document.root, expectedFrameId, inputNode, sameOriginFrameIds);
            if (!allowed) wrongTarget();
          }
          if (method === "Runtime.callFunctionOn") {
            if (isWorldProbeCall) {
              const fn = params?.functionDeclaration;
              const args = params?.arguments;
              const validKeys = fn === WAIT_FOR_DOM_SETTLE
                ? ["executionContextId", "functionDeclaration", "arguments", "returnByValue", "awaitPromise"]
                : ["executionContextId", "functionDeclaration", "arguments", "returnByValue"];
              if (selectionContextId === undefined || params?.executionContextId !== selectionContextId
                || params.returnByValue !== true || !Array.isArray(args)
                || (fn === WAIT_FOR_DOM_SETTLE && (params.awaitPromise !== true || args.length !== 1 || typeof args[0]?.value !== "number"))
                || (fn === PAGE_HAS_FOCUS && args.length !== 0)
                || (fn === SHADOW_HIT_TEST && (args.length !== 2 || typeof args[0]?.value !== "number" || typeof args[1]?.value !== "number"))
                || args.some((entry) => entry === null || typeof entry !== "object" || Object.keys(entry).length !== 1)
                || Object.keys(params).some((key) => !validKeys.includes(key))) wrongTarget();
            } else {
              const fn = typeof params?.functionDeclaration === "string" ? params.functionDeclaration : "";
              const isStringNodeScript = HOST_NODE_STRING_SCRIPTS.has(fn)
                && Array.isArray(params?.arguments) && params.arguments.length === 1
                && typeof params.arguments[0]?.value === "string" && Object.keys(params.arguments[0]).length === 1;
              const isZeroArgNodeScript = HOST_NODE_ZERO_ARG_SCRIPTS.has(fn)
                && Array.isArray(params?.arguments) && params.arguments.length === 0;
              if (selectionObjectId === undefined || params?.objectId !== selectionObjectId
                || (!isStringNodeScript && !isZeroArgNodeScript) || params.returnByValue !== true
                || Object.keys(params).some(key => !["objectId", "functionDeclaration", "arguments", "returnByValue"].includes(key))) wrongTarget();
            }
          }
          if (method === "Runtime.releaseObject" && (selectionObjectId === undefined || params?.objectId !== selectionObjectId
            || Object.keys(params).length !== 1)) wrongTarget();
          let keyboardTree: FrameTree | undefined;
          if (effect) {
            const current = await frameTree({ ...target.cdp, send: read });
            if (current.frame.id !== frameId || current.frame.loaderId !== loaderId
              || browserOrigin(current.frame.url) !== origin) changed();
            if (expectedFrameId !== frameId && collectSameOriginChildFrames(current, origin).get(expectedFrameId) !== sameOriginFrames.get(expectedFrameId)) {
              changed();
            }
            if (requiresFocus) {
              const path = frameDocumentPath(current, expectedFrameId, origin);
              if (!path || path !== frameDocumentPath(initial, expectedFrameId, origin)) changed();
              keyboardTree = current;
            }
            if (controlledInput) {
              if (inputNode === undefined) wrongTarget();
              const described = await read("DOM.describeNode", { backendNodeId: inputNode }) as { node?: DomNode };
              const sensitive = sensitiveFieldReason(nodeAttributes(described.node));
              if (sensitive) {
                throw new BrowserActionError("sensitive-field", `refused: target is ${sensitive}; the user types those themselves`);
              }
            }
            if (method === "Input.setInterceptDrags" && (!params || Object.keys(params).length !== 1 || typeof params.enabled !== "boolean")) wrongTarget();
            if (method === "Input.cancelDragging" && params && Object.keys(params).length !== 0) wrongTarget();
            if (method === "Input.dispatchDragEvent") {
              if (!params || !["dragEnter", "dragOver", "drop"].includes(String(params.type))
                || Object.keys(params).some((key) => !["type", "x", "y", "data"].includes(key))
                || !Number.isInteger(params.x) || !Number.isInteger(params.y)) wrongTarget();
              browserDragData(params.data, origin);
            }
            if (method === "Input.dispatchMouseEvent" || method === "Input.dispatchTouchEvent" || method === "Input.dispatchDragEvent") {
              if (inputNode === undefined) wrongTarget();
              if (method === "Input.dispatchTouchEvent" && (params?.type === "touchStart" || params?.type === "touchMove")) {
                const point = (params.touchPoints as { x: number; y: number }[] | undefined)?.[0];
                if (!point || !Number.isInteger(point.x) || !Number.isInteger(point.y)) wrongTarget();
                touchPoint = { x: point.x, y: point.y };
              }
              const position = method === "Input.dispatchTouchEvent" ? touchPoint : params as { x: number; y: number } | undefined;
              if (!position) wrongTarget();
              // Input points are in the viewport; the hit test takes document points (measured: on a page scrolled sideways the viewport point found nothing). The
              // scroll offset turns one into the other. The offset is fractional on a scaled display, and CDP takes only whole pixels: the one holding the point.
              const metrics = await read("Page.getLayoutMetrics") as { cssVisualViewport?: { pageX?: unknown; pageY?: unknown; clientWidth?: number; clientHeight?: number } };
              if (metrics.cssVisualViewport?.clientWidth === 0 || metrics.cssVisualViewport?.clientHeight === 0) {
                throw new BrowserActionError("tab-not-laid-out", "the tab is not laid out; show the tab and retry");
              }
              const scrollX = metrics.cssVisualViewport?.pageX;
              const scrollY = metrics.cssVisualViewport?.pageY;
              if (typeof scrollX !== "number" || typeof scrollY !== "number") wrongTarget();
              const point = await read("DOM.getNodeForLocation", {
                x: Math.floor(position.x + scrollX), y: Math.floor(position.y + scrollY),
                includeUserAgentShadowDOM: true, ignorePointerEventsNone: false,
              }) as { backendNodeId?: number; frameId?: string };
              // Cross-origin or unregistered child frames stay outside expectedFrameId and therefore fail closed.
              if (point.frameId !== expectedFrameId || !point.backendNodeId) wrongTarget();
              if (doubleClick && method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") {
                await assertPlainDoubleClick(read, point.backendNodeId, inputNode, expectedFrameId, frameId, sameOriginFrameIds);
              } else {
                const subtree = await read("DOM.describeNode", { backendNodeId: inputNode, depth: -1, pierce: true }) as { node?: DomNode };
                if (!mainDocumentContainsNode(subtree.node, point.backendNodeId)) wrongTarget();
              }
            }
            if (upload) {
              if (expectedFrameId !== frameId || inputNode === undefined || params?.backendNodeId !== inputNode || !Array.isArray(params.files)
                || params.files.length === 0 || !params.files.every((path) => typeof path === "string")
                || Object.keys(params).some((key) => key !== "backendNodeId" && key !== "files")) wrongTarget();
              const document = await read("DOM.getDocument", { depth: -1, pierce: true }) as { root?: DomNode };
              if (!mainDocumentContainsNode(document.root, inputNode)) wrongTarget();
              const described = await read("DOM.describeNode", { backendNodeId: inputNode }) as { node?: DomNode & { attributes?: string[] } };
              const attributes = described.node?.attributes ?? [];
              const typeIndex = attributes.findIndex((attribute, index) => index % 2 === 0 && attribute.toLowerCase() === "type");
              if (described.node?.nodeName?.toUpperCase() !== "INPUT" || typeIndex < 0 || attributes[typeIndex + 1]?.toLowerCase() !== "file"
                || attributes.some((attribute, index) => index % 2 === 0 && attribute.toLowerCase() === "disabled")
                || (params.files.length > 1 && !attributes.some((attribute, index) => index % 2 === 0 && attribute.toLowerCase() === "multiple"))) wrongTarget();
            }
            if (requiresFocus && inputNode !== undefined) {
              const tree = await read("Accessibility.getPartialAXTree", { backendNodeId: inputNode, fetchRelatives: false }) as {
                nodes?: { backendDOMNodeId?: number; properties?: { name: string; value?: { value?: unknown } }[] }[];
              };
              const focused = tree.nodes?.find((node) => node.backendDOMNodeId === inputNode);
              if (!focused?.properties?.some((property) => property.name === "focused" && property.value?.value === true)) wrongTarget();
            }
          }
          // No await separates this host identity/focus check from dispatch.
          assertCurrent(requiresFocus);
          if (keyboardTree) target.assertKeyboardFrame?.(keyboardTree, expectedFrameId);
          if (effect) completedInput = input && finishingInput;
          const result = await target.cdp.send(method, params);
          if (method === "Page.createIsolatedWorld") {
            const context = result as { executionContextId?: number };
            if (!Number.isInteger(context.executionContextId)) wrongTarget();
            selectionContextId = context.executionContextId;
            selectionContextFrameId = typeof params?.frameId === "string" ? params.frameId : undefined;
          }
          if (method === "DOM.resolveNode") {
            const resolved = result as { object?: { objectId?: string } };
            if (typeof resolved.object?.objectId !== "string") wrongTarget();
            selectionObjectId = resolved.object.objectId;
          }
          assertCurrent();
          return result;
        },
      },
    };
    return await work(guarded);
  } catch (err) {
    // Once an activating input has reached the approved document, a later document change is its outcome. No following step reaches that new page.
    const completedNavigation = completedInput && err instanceof BrowserActionError && err.code === "document-changed"
      && (!target.signal.aborted || (target.signal.reason instanceof BrowserDocumentChangedError && target.navigationOutcome?.() === true));
    if (!completedNavigation) {
      if (err instanceof BrowserActionError && err.effectCommitted) {
        const code = target.signal.aborted
          ? target.signal.reason instanceof BrowserDocumentChangedError ? "document-changed" : "cancelled" : err.code;
        throw new BrowserActionError(code, err.message, true);
      }
      throwIfAborted(target.signal); throw err;
    }
  } finally {
    stop();
  }
}
