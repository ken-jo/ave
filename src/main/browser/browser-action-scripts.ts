/** Host-fixed isolated-world script constants and parameter builders; never interpolates page or model input as code. */
export { BROWSER_ACTION_WORLD } from "./browser-select-script.js";

/** Synchronizes controlled/masked HTML inputs using the host-resolved native value setter in the isolated action world. */
export const SYNC_CONTROLLED_INPUT_VALUE = `function(expected) {
  if (!(this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) || this.disabled || this.readOnly) return false;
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
