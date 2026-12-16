/** Host-fixed isolated-world script constants and parameter builders; never interpolates page or model input as code. */
export { BROWSER_ACTION_WORLD } from "./browser-select-script.js";

/** Synchronizes controlled/masked inputs and contenteditable elements in the isolated action world. */
export const SYNC_CONTROLLED_INPUT_VALUE = `function(expected) {
  const root = typeof this.getRootNode === "function" ? this.getRootNode() : null;
  const active = root && "activeElement" in root ? root.activeElement : (typeof document === "object" && document ? document.activeElement : null);
  if (active !== this) return false;
  if (this instanceof HTMLInputElement && String(this.type || "").trim().toLowerCase() === "password") return false;
  const autocompleteAttr = typeof this.getAttribute === "function" ? this.getAttribute("autocomplete") : this.autocomplete;
  const tokens = String(autocompleteAttr || "").toLowerCase().split(/\\s+/).filter(Boolean);
  if (tokens.some((token) => token.startsWith("cc-") || token === "one-time-code" || token === "current-password" || token === "new-password")) return false;
  if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
    if (this.disabled || this.readOnly) return false;
    const proto = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (!descriptor || typeof descriptor.set !== "function") return false;
    const previous = this.value;
    descriptor.set.call(this, expected);
    const tracker = this._valueTracker;
    if (tracker && typeof tracker.setValue === "function") tracker.setValue(previous);
    this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
    return this.value === expected;
  }
  if (typeof HTMLElement === "function" && this instanceof HTMLElement && this.isContentEditable) {
    this.textContent = expected;
    const inputEvent = typeof InputEvent === "function"
      ? new InputEvent("input", { bubbles: true, composed: true, data: expected, inputType: "insertText" })
      : new Event("input", { bubbles: true, composed: true });
    this.dispatchEvent(inputEvent);
    this.dispatchEvent(new Event("change", { bubbles: true }));
    const observed = typeof this.innerText === "string" ? this.innerText : (this.textContent ?? "");
    return observed.replace(/\\s+/g, " ").trim() === expected.replace(/\\s+/g, " ").trim() || this.textContent === expected;
  }
  return false;
}`;

export function syncControlledInputParameters(objectId: string, value: string): Record<string, unknown> {
  return { objectId, functionDeclaration: SYNC_CONTROLLED_INPUT_VALUE, arguments: [{ value }], returnByValue: true };
}

/** Reads the live editable text from an input, textarea, or contenteditable target. */
export const READ_EDITABLE_TEXT = `function() {
  if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
    return { __aveEditableProbe: true, editable: !this.disabled && !this.readOnly, value: String(this.value ?? "") };
  }
  if (typeof HTMLElement === "function" && this instanceof HTMLElement && this.isContentEditable) {
    const raw = typeof this.innerText === "string" ? this.innerText : (this.textContent ?? "");
    return { __aveEditableProbe: true, editable: true, value: String(raw) };
  }
  return { __aveEditableProbe: true, editable: false, value: null };
}`;

export function readEditableTextParameters(objectId: string): Record<string, unknown> {
  return { objectId, functionDeclaration: READ_EDITABLE_TEXT, arguments: [], returnByValue: true };
}

/** Checks document focus in the isolated world without walking the accessibility tree. */
export const PAGE_HAS_FOCUS = `function() {
  return { __aveFocusProbe: true, hasFocus: typeof document.hasFocus === "function" ? Boolean(document.hasFocus()) : false };
}`;

export function pageHasFocusParameters(executionContextId: number): Record<string, unknown> {
  return { executionContextId, functionDeclaration: PAGE_HAS_FOCUS, arguments: [], returnByValue: true };
}

/** Waits for web fonts and two compositor animation frames within a bounded budget. */
export const WAIT_FOR_DOM_SETTLE = `async function(maxMs) {
  const budget = typeof maxMs === "number" && Number.isFinite(maxMs) && maxMs > 0 ? Math.min(maxMs, 2000) : 500;
  const deadline = Date.now() + budget;
  try {
    const fonts = document.fonts;
    if (fonts && fonts.ready && typeof fonts.ready.then === "function") {
      await Promise.race([fonts.ready, new Promise((resolve) => setTimeout(resolve, Math.min(budget, 250)))]);
    }
  } catch {}
  const remaining = Math.max(0, deadline - Date.now());
  if (remaining > 0 && typeof requestAnimationFrame === "function") {
    await new Promise((resolve) => {
      let finished = false;
      const done = () => { if (!finished) { finished = true; resolve(undefined); } };
      const timer = setTimeout(done, Math.min(remaining, 100));
      requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); done(); }));
    });
  }
  return { __aveSettleProbe: true, settled: true };
}`;

export function waitForDomSettleParameters(executionContextId: number, maxMs: number): Record<string, unknown> {
  return { executionContextId, functionDeclaration: WAIT_FOR_DOM_SETTLE, arguments: [{ value: maxMs }], returnByValue: true, awaitPromise: true };
}

/** Observes DOM mutations in an isolated world until `query` appears in page text or `maxMs` elapses. */
export const WAIT_FOR_TEXT_MUTATION = `function(query, maxMs) {
  const needle = typeof query === "string" ? query : "";
  const timeout = typeof maxMs === "number" && Number.isFinite(maxMs) && maxMs > 0 ? maxMs : 500;
  const hasText = () => {
    const root = document.body || document.documentElement;
    if (!root || needle.length === 0) return false;
    const text = typeof root.innerText === "string" ? root.innerText : (root.textContent ?? "");
    return text.includes(needle);
  };
  if (hasText()) return Promise.resolve({ __aveWaitProbe: true, found: true });
  return new Promise((resolve) => {
    let settled = false;
    let observer;
    const finish = (found) => {
      if (settled) return;
      settled = true;
      try { if (observer) observer.disconnect(); } catch {}
      clearTimeout(timer);
      resolve({ __aveWaitProbe: true, found });
    };
    const timer = setTimeout(() => finish(hasText()), timeout);
    const target = document.body || document.documentElement;
    if (!target || typeof MutationObserver !== "function") return;
    observer = new MutationObserver(() => {
      if (hasText()) finish(true);
    });
    observer.observe(target, { childList: true, subtree: true, characterData: true });
  });
}`;

export function waitForTextMutationParameters(executionContextId: number, query: string, maxMs: number): Record<string, unknown> {
  return { executionContextId, functionDeclaration: WAIT_FOR_TEXT_MUTATION, arguments: [{ value: query }, { value: maxMs }], returnByValue: true, awaitPromise: true };
}

/** Resolves the innermost element under viewport coordinates across open shadow roots. */
export const SHADOW_HIT_TEST = `function(x, y) {
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
    return { __aveHitProbe: true, tag: "", role: "", id: "", name: "", inShadow: false };
  }
  let el = document.elementFromPoint(x, y);
  let inShadow = false;
  let depth = 0;
  while (el && el.shadowRoot && depth < 16) {
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    inShadow = true;
    el = inner;
    depth += 1;
  }
  if (!el) return { __aveHitProbe: true, tag: "", role: "", id: "", name: "", inShadow: false };
  const label = (typeof el.getAttribute === "function" && (el.getAttribute("aria-label") || el.getAttribute("title")))
    || (typeof el.innerText === "string" ? el.innerText : el.textContent) || "";
  const role = typeof el.getAttribute === "function" ? (el.getAttribute("role") || "") : "";
  return {
    __aveHitProbe: true,
    tag: String(el.tagName || "").toLowerCase(),
    role: String(role),
    id: String(el.id || ""),
    name: String(label).replace(/\\s+/g, " ").trim().slice(0, 80),
    inShadow,
  };
}`;

export function shadowHitTestParameters(executionContextId: number, x: number, y: number): Record<string, unknown> {
  return { executionContextId, functionDeclaration: SHADOW_HIT_TEST, arguments: [{ value: x }, { value: y }], returnByValue: true };
}

const SOM_OVERLAY_ROOT_ID = "__ave_som_overlay__";

/** Draws numbered ref markers inside a pointer-events-none overlay using textContent only (no innerHTML). */
const RENDER_SOM_OVERLAY = `function(itemsJson) {
  const existing = document.getElementById("${SOM_OVERLAY_ROOT_ID}");
  if (existing) existing.remove();
  let items;
  try { items = JSON.parse(itemsJson); } catch { return 0; }
  if (!Array.isArray(items) || items.length === 0) return 0;
  const host = document.body || document.documentElement;
  if (!host) return 0;
  const root = document.createElement("div");
  root.id = "${SOM_OVERLAY_ROOT_ID}";
  root.setAttribute("aria-hidden", "true");
  root.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;margin:0;padding:0;overflow:hidden;";
  let count = 0;
  for (let i = 0; i < items.length && count < 80; i++) {
    const item = items[i];
    if (!item || typeof item.ref !== "string") continue;
    const x = Number(item.x), y = Number(item.y), w = Number(item.width), h = Number(item.height);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
    const box = document.createElement("div");
    box.style.cssText = "position:fixed;box-sizing:border-box;border:2px solid #ef4444;background:rgba(239,68,68,0.08);pointer-events:none;";
    box.style.left = x + "px";
    box.style.top = y + "px";
    box.style.width = w + "px";
    box.style.height = h + "px";
    const badge = document.createElement("span");
    badge.style.cssText = "position:absolute;top:-16px;left:-2px;padding:0 4px;border-radius:3px;background:#ef4444;color:#fff;font:600 11px/15px ui-monospace,monospace;white-space:nowrap;";
    badge.textContent = item.ref;
    box.appendChild(badge);
    root.appendChild(box);
    count++;
  }
  if (count === 0) return 0;
  host.appendChild(root);
  return count;
}`;

/** Removes any transient ref marker overlay rendered by the host. */
const CLEAR_SOM_OVERLAY = `function() {
  const existing = document.getElementById("${SOM_OVERLAY_ROOT_ID}");
  if (existing) existing.remove();
  return true;
}`;

export function renderSomOverlayParameters(executionContextId: number, itemsJson: string): Record<string, unknown> {
  return { executionContextId, functionDeclaration: RENDER_SOM_OVERLAY, arguments: [{ value: itemsJson }], returnByValue: true };
}

export function clearSomOverlayParameters(executionContextId: number): Record<string, unknown> {
  return { executionContextId, functionDeclaration: CLEAR_SOM_OVERLAY, arguments: [], returnByValue: true };
}
