import type { BrowserCodeMethod } from "./browser-tools.js";

/**
 * The exact call shape of each browser.* method a browser_execute script can call, and one call that works. The
 * browser_execute description, browser_search and the script's own argument errors all quote these, so the model
 * reads one shape wherever it looks. Every method takes one options object; there are no positional forms.
 */
export const BROWSER_CODE_SIGNATURES: Readonly<Record<BrowserCodeMethod, { readonly signature: string; readonly call: string }>> = Object.freeze({
  tabs: {
    signature: "browser.tabs({ select?: string, scope?: 'window' | 'conversation', includeDirectChildren?: boolean })",
    call: "const listed = await browser.tabs({ scope: 'conversation' });",
  },
  tabNew: {
    signature: "browser.tabNew({ url: string })",
    call: "const opened = await browser.tabNew({ url: 'https://example.com' });",
  },
  tabClose: {
    signature: "browser.tabClose({ tabId: string })",
    call: "await browser.tabClose({ tabId });",
  },
  navigate: {
    signature: "browser.navigate({ tabId?: string, url: string })",
    call: "await browser.navigate({ tabId, url: 'https://example.com/docs' });",
  },
  snapshot: {
    signature: "browser.snapshot({ tabId?: string, interactive?: boolean, delta?: boolean, maxChars?: number })",
    call: "const snap = await browser.snapshot({ tabId, interactive: true });",
  },
  readText: {
    signature: "browser.readText({ tabId?: string })",
    call: "const page = await browser.readText({ tabId });",
  },
  screenshot: {
    signature: "browser.screenshot({ tabId?: string, fullPage?: boolean, annotate?: boolean, ref?: string, clip?: { x: number, y: number, width: number, height: number }, format?: 'jpeg' | 'png', quality?: number })",
    call: "await browser.screenshot({ tabId, annotate: true });",
  },
  wait: {
    signature: "browser.wait({ tabId?: string, text?: string, timeMs?: number, download?: boolean })",
    call: "await browser.wait({ tabId, text: 'Order confirmed', timeMs: 5000 });",
  },
  click: {
    signature: "browser.click({ tabId?: string, ref?: string, x?: number, y?: number, button?: 'left' | 'right' | 'middle', clickCount?: 1 | 2, modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift' | 'Primary')[] })",
    call: "await browser.click({ tabId, ref: 'e4' });",
  },
  type: {
    signature: "browser.type({ tabId?: string, ref: string, text: string, submit?: boolean })",
    call: "await browser.type({ tabId, ref: 'e2', text: 'query', submit: true });",
  },
  hover: {
    signature: "browser.hover({ tabId?: string, ref: string })",
    call: "await browser.hover({ tabId, ref: 'e5' });",
  },
  drag: {
    signature: "browser.drag({ tabId?: string, sourceRef: string, targetRef: string })",
    call: "await browser.drag({ tabId, sourceRef: 'e3', targetRef: 'e7' });",
  },
  select: {
    signature: "browser.select({ tabId?: string, ref: string, value: string })",
    call: "await browser.select({ tabId, ref: 'e8', value: 'US' });",
  },
  scroll: {
    signature: "browser.scroll({ tabId?: string, ref: string, direction: 'up' | 'down' | 'left' | 'right', pixels: number })",
    call: "await browser.scroll({ tabId, ref: 'e1', direction: 'down', pixels: 400 });",
  },
  upload: {
    signature: "browser.upload({ tabId?: string, ref: string })",
    call: "await browser.upload({ tabId, ref: 'e9' });",
  },
  pressKey: {
    signature: "browser.pressKey({ tabId?: string, ref?: string, key: 'Enter' | 'Tab' | 'Escape' | 'Backspace' | 'Delete' | 'Space' | 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End' | 'PageUp' | 'PageDown', modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift' | 'Primary')[] })",
    call: "await browser.pressKey({ tabId, key: 'Enter' });",
  },
  eval: {
    signature: "browser.eval({ tabId?: string, expression: string, args?: unknown[] })",
    call: "const title = await browser.eval({ tabId, expression: 'document.title' });",
  },
  fetch: {
    signature: "browser.fetch({ tabId?: string, url: string, method?: 'GET' | 'HEAD', headers?: Record<string, string> })",
    call: "const api = await browser.fetch({ tabId, url: 'https://example.com/api/summary' });",
  },
});

/**
 * The script-side error for a browser.* call whose argument is not one plain options object. Names the received type,
 * never the value, which can be page or user data.
 */
export function browserCodeArgumentError(method: BrowserCodeMethod, received: unknown): string {
  const kind = received === null ? "null"
    : Array.isArray(received) ? "array"
    : typeof received === "object" ? "non-plain object"
    : typeof received;
  const { signature, call } = BROWSER_CODE_SIGNATURES[method];
  return `browser.${method} takes one options object, got ${kind}. Signature: ${signature}. Example: ${call}`;
}
