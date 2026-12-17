import type { BrowserChallenge } from "./browser-challenge.js";
import { isRecord } from "./is-record.js";

/** Share registration and risk-classification names so renamed tools cannot escape their rules. */
export const BROWSER_TOOL = {
  tabs: "browser_tabs",
  snapshot: "browser_snapshot",
  readText: "browser_read_text",
  screenshot: "browser_screenshot",
  wait: "browser_wait",
  navigate: "browser_navigate",
  click: "browser_click",
  type: "browser_type",
  hover: "browser_hover",
  drag: "browser_drag",
  select: "browser_select",
  scroll: "browser_scroll",
  upload: "browser_upload",
  pressKey: "browser_press_key",
  batch: "browser_batch",
  eval: "browser_eval",
  fetch: "browser_fetch",
  search: "browser_search",
  execute: "browser_execute",
  tabNew: "browser_tab_new",
  tabClose: "browser_tab_close",
} as const;

export const BROWSER_MODIFIER_KEYS = ["Alt", "Control", "Meta", "Shift", "Primary"] as const;
export type BrowserModifierKey = (typeof BROWSER_MODIFIER_KEYS)[number];

export const BROWSER_MOUSE_BUTTONS = ["left", "right", "middle"] as const;
export type BrowserMouseButton = (typeof BROWSER_MOUSE_BUTTONS)[number];

export interface BrowserClickOptions {
  readonly modifiers?: readonly BrowserModifierKey[];
  readonly button?: BrowserMouseButton;
  readonly clickCount?: 1 | 2;
}

export const BROWSER_BATCH_ACTIONS = ["click", "type", "press_key", "select", "hover", "scroll", "wait"] as const;
export type BrowserBatchAction = (typeof BROWSER_BATCH_ACTIONS)[number];

export type BrowserToolName = (typeof BROWSER_TOOL)[keyof typeof BROWSER_TOOL];

export const BROWSER_CODE_METHODS = Object.freeze({
  tabs: BROWSER_TOOL.tabs,
  tabNew: BROWSER_TOOL.tabNew,
  tabClose: BROWSER_TOOL.tabClose,
  navigate: BROWSER_TOOL.navigate,
  snapshot: BROWSER_TOOL.snapshot,
  readText: BROWSER_TOOL.readText,
  screenshot: BROWSER_TOOL.screenshot,
  wait: BROWSER_TOOL.wait,
  click: BROWSER_TOOL.click,
  type: BROWSER_TOOL.type,
  hover: BROWSER_TOOL.hover,
  drag: BROWSER_TOOL.drag,
  select: BROWSER_TOOL.select,
  scroll: BROWSER_TOOL.scroll,
  upload: BROWSER_TOOL.upload,
  pressKey: BROWSER_TOOL.pressKey,
  eval: BROWSER_TOOL.eval,
  fetch: BROWSER_TOOL.fetch,
} as const);

export type BrowserCodeMethod = keyof typeof BROWSER_CODE_METHODS;

/** Opens every browser tool result. The host writes the line after the notice as one JSON header; page text follows it. */
export const BROWSER_CONTENT_FENCE_OPEN = '<browser-content trust="untrusted-web-data">';

/** The host-written JSON header of a browser tool result (its `tabId`, `url`, `title`), or null for text the host did not
 * frame that way. Page strings inside it are already neutralized; a person's view still treats them as page text. */
export function browserToolResultHeader(output: string): Record<string, unknown> | null {
  if (!output.startsWith(`${BROWSER_CONTENT_FENCE_OPEN}\n`)) return null;
  const header = output.split("\n", 3)[2];
  if (header === undefined || !header.startsWith("{")) return null;
  let value: unknown;
  try { value = JSON.parse(header); } catch { return null; }
  return isRecord(value) ? value : null;
}

export const BROWSER_EVAL_MAX_EXPRESSION_CHARS = 32_768;
export const BROWSER_PAGE_STRING_MAX_CHARS = 200;
export const BROWSER_OUTPUT_MAX_CHARS = 50_000;

export interface BrowserPageReadiness {
  readonly url: string;
  readonly challenge?: BrowserChallenge;
}

export interface BrowserPageSnapshot {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly refCount: number;
  readonly delta: boolean;
  readonly challenge?: BrowserChallenge;
}

export type BrowserPageText = Pick<BrowserPageSnapshot, "url" | "title" | "text" | "truncated" | "challenge">;

const BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set(Object.values(BROWSER_TOOL));

const BROWSER_URL_TOOL_NAMES: ReadonlySet<string> = new Set([BROWSER_TOOL.navigate, BROWSER_TOOL.tabNew]);

/** Safe read-only request headers permitted on browser_fetch (all method-override, credential, and transport headers are excluded). */
export const BROWSER_FETCH_ALLOWED_REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "cache-control",
  "if-modified-since",
  "if-none-match",
  "pragma",
  "range",
] as const;

const BROWSER_FETCH_ALLOWED_HEADER_SET: ReadonlySet<string> = new Set(BROWSER_FETCH_ALLOWED_REQUEST_HEADERS);

export function isAllowedBrowserFetchRequestHeader(name: string): boolean {
  return BROWSER_FETCH_ALLOWED_HEADER_SET.has(name.toLowerCase());
}

export function isBrowserToolName(name: string): name is BrowserToolName {
  return BROWSER_TOOL_NAMES.has(name);
}

export function isBrowserUrlToolName(name: string): boolean {
  return BROWSER_URL_TOOL_NAMES.has(name);
}

/** `scheme://host:port` of an http(s) URL, or null for anything else. */
export function browserOrigin(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return null;
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return `${parsed.protocol}//${parsed.hostname.toLowerCase()}:${port}`;
}

/** The empty guest that a host-created tab binds before guarded navigation. */
export function isBrowserBlankBootstrap(url: string, agentRequestId: string | undefined): boolean {
  return url === "about:blank" && typeof agentRequestId === "string" && agentRequestId.trim().length > 0;
}
