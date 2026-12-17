/** Host-fixed isolated-world script constants and parameter builders; never interpolates page or model input as code. */
export { BROWSER_ACTION_WORLD } from "./browser-select-script.js";

/** Synchronizes controlled/masked HTML inputs using the host-resolved native value setter in the isolated action world. */
export const SYNC_CONTROLLED_INPUT_VALUE = `function(expected) {
  if (!(this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) || this.disabled || this.readOnly) return false;
  const root = typeof this.getRootNode === "function" ? this.getRootNode() : null;
  const active = root && "activeElement" in root ? root.activeElement : (typeof document === "object" && document ? document.activeElement : null);
  if (active !== this) return false;
  if (this instanceof HTMLInputElement && String(this.type || "").trim().toLowerCase() === "password") return false;
  const autocompleteAttr = typeof this.getAttribute === "function" ? this.getAttribute("autocomplete") : this.autocomplete;
  const tokens = String(autocompleteAttr || "").toLowerCase().split(/\\s+/).filter(Boolean);
  if (tokens.some((token) => token.startsWith("cc-") || token === "one-time-code" || token === "current-password" || token === "new-password")) return false;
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
}`;

export function syncControlledInputParameters(objectId: string, value: string): Record<string, unknown> {
  return { objectId, functionDeclaration: SYNC_CONTROLLED_INPUT_VALUE, arguments: [{ value }], returnByValue: true };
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
