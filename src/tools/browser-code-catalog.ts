import { BROWSER_CODE_METHODS, type BrowserCodeMethod, type BrowserToolName } from "../shared/browser-tools.js";
import { BROWSER_CODE_LIMITS } from "../main/browser/browser-code-sandbox-protocol.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { BROWSER_READ_RESULT_TOKENS } from "../shared/tool-result-trim.js";

/** The per-script limits browser_execute enforces, from their single sources. */
export function browserCodeLimits(): { readonly calls: number; readonly seconds: number; readonly resultTokens: number } {
  return {
    calls: BROWSER_CODE_LIMITS.maxBrowserCalls,
    seconds: Math.round(TOOL_TIMEOUT_POLICY.browserCodeMaxMs / 1000),
    resultTokens: BROWSER_READ_RESULT_TOKENS,
  };
}

/** System-prompt guidance for browser work: page actions are browser.* calls inside browser_execute scripts. */
export function browserWorkflowGuidance(): string {
  const { calls, seconds, resultTokens } = browserCodeLimits();
  return [
    "Browser work: browser_execute is the only tool that acts on pages. Write a short async script that calls the browser.* API",
    "(tabs, tabNew, navigate, snapshot, readText, screenshot, wait, click, type, pressKey, select, hover, scroll, eval, fetch, ...);",
    "each call is checked and approved exactly like a single page action. Use browser_search when unsure of a method's arguments.",
    "Read by cost: browser.snapshot({ interactive: true, delta: true }) for refs, browser.readText() for prose, exact-origin",
    "browser.eval()/browser.fetch() for structured data, and browser.screenshot() only for visual checks.",
    "Do several dependent steps in one script (fill a form, then submit; open a page, then read it), and prefer browser.select() for",
    "<select> elements, browser.pressKey() for shortcuts, and browser.wait() instead of polling loops.",
    `Return a short summary or the specific values you need, not whole pages: a script result is cut at about ${resultTokens} tokens.`,
    `A script can make at most ${calls} browser calls and run for ${seconds} seconds. A refused call or a page dialog stops the whole script;`,
    "read the page again before continuing.",
  ].join(" ");
}

interface BrowserCodeMethodSpec {
  readonly method: BrowserCodeMethod;
  readonly tool: BrowserToolName;
  readonly category: "read" | "network" | "write";
  readonly summary: string;
  readonly signature: string;
  readonly notes: string;
  readonly example: string;
}

const CATALOG: readonly BrowserCodeMethodSpec[] = [
  {
    method: "tabs",
    tool: BROWSER_CODE_METHODS.tabs,
    category: "read",
    summary: "List live tabs in the current window, or select/focus a tab.",
    signature: "browser.tabs({ select?: string, scope?: 'window' | 'conversation', includeDirectChildren?: boolean }): Promise<BrowserCallResult>",
    notes: "Reads tab handles (e.g. 'tab-1'), titles, and active state. Selecting a user-owned tab obeys surface policy.",
    example: "const listed = await browser.tabs({ scope: 'conversation' });",
  },
  {
    method: "tabNew",
    tool: BROWSER_CODE_METHODS.tabNew,
    category: "network",
    summary: "Open an http(s) URL in a new background agent tab (main chat) or empty browser pane.",
    signature: "browser.tabNew({ url: string }): Promise<BrowserCallResult>",
    notes: "Requires session site consent for new HTTP(S) origins. Side/rail chats use browser.navigate on an existing tab.",
    example: "const opened = await browser.tabNew({ url: 'https://example.com' }); const tabId = opened.header.tabId;",
  },
  {
    method: "tabClose",
    tool: BROWSER_CODE_METHODS.tabClose,
    category: "write",
    summary: "Close an agent-created tab within ownership scope, or release control of a borrowed user tab.",
    signature: "browser.tabClose({ tabId: string }): Promise<BrowserCallResult>",
    notes: "User-owned tabs are released rather than force-closed.",
    example: "await browser.tabClose({ tabId });",
  },
  {
    method: "navigate",
    tool: BROWSER_CODE_METHODS.navigate,
    category: "network",
    summary: "Load an http(s) URL in a tab and wait for main-document readiness.",
    signature: "browser.navigate({ tabId?: string, url: string }): Promise<BrowserCallResult>",
    notes: "Checks site consent before loading and stops on cross-origin redirects for explicit navigation.",
    example: "await browser.navigate({ tabId, url: 'https://example.com/docs' });",
  },
  {
    method: "snapshot",
    tool: BROWSER_CODE_METHODS.snapshot,
    category: "read",
    summary: "Capture an accessibility outline with element refs (e.g. e12, f1e2) for interaction.",
    signature: "browser.snapshot({ tabId?: string, interactive?: boolean, delta?: boolean, maxChars?: number }): Promise<BrowserCallResult>",
    notes: "Runs as 'read' on agent tabs; follows user-surface rules on user-owned tabs. Use interactive=true and delta=true to stay compact.",
    example: "const snap = await browser.snapshot({ tabId, interactive: true }); const ref = /textbox \"Search\"[^\\n]*\\[ref=(e\\d+)\\]/.exec(snap.body)?.[1];",
  },
  {
    method: "readText",
    tool: BROWSER_CODE_METHODS.readText,
    category: "read",
    summary: "Extract visible readable body text from the main document of a tab.",
    signature: "browser.readText({ tabId?: string }): Promise<BrowserCallResult>",
    notes: "Prefer over snapshot when you only need prose or article text without interactive refs.",
    example: "const page = await browser.readText({ tabId }); print(page.body.slice(0, 500));",
  },
  {
    method: "screenshot",
    tool: BROWSER_CODE_METHODS.screenshot,
    category: "read",
    summary: "Capture a screenshot (or annotated ref overlay) of a tab or specific ref/clip.",
    signature: "browser.screenshot({ tabId?: string, fullPage?: boolean, annotate?: boolean, ref?: string, clip?: { x: number, y: number, width: number, height: number }, format?: 'jpeg' | 'png', quality?: number }): Promise<BrowserCallResult>",
    notes: "Captures run one at a time in request order within browser_execute and share its 60-call budget. Only the last capture returns an image to the model. If a timed-out readback stays pending for another second, the script ends and queued captures are discarded.",
    example: "await browser.screenshot({ tabId, annotate: true });",
  },
  {
    method: "wait",
    tool: BROWSER_CODE_METHODS.wait,
    category: "read",
    summary: "Wait for text to appear, a time interval (1..30000 ms), or an active page download.",
    signature: "browser.wait({ tabId?: string, text?: string, timeMs?: number, download?: boolean }): Promise<BrowserCallResult>",
    notes: "At least one of text, timeMs, or download is required. Uses MutationObserver when waiting for text.",
    example: "await browser.wait({ tabId, text: 'Order confirmed', timeMs: 5000 });",
  },
  {
    method: "click",
    tool: BROWSER_CODE_METHODS.click,
    category: "write",
    summary: "Click a ref (including same-origin child frame f1e* refs) or guarded viewport CSS coordinates.",
    signature: "browser.click({ tabId?: string, ref?: string, x?: number, y?: number, button?: 'left' | 'right' | 'middle', clickCount?: 1 | 2, modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift' | 'Primary')[] }): Promise<BrowserCallResult>",
    notes: "Enforces pageScope, unchangedSinceApproval, hit-test occlusion checks, sensitive-input and irreversible-submit guards. With clickCount 2 the first press uses the same checks as a single click. Both presses go to the same point, so a page that changes between the two presses may receive the second press on a different element.",
    example: "await browser.click({ tabId, ref: 'e4' });",
  },
  {
    method: "type",
    tool: BROWSER_CODE_METHODS.type,
    category: "write",
    summary: "Replace text in a ref-targeted field, syncing controlled framework inputs and masks.",
    signature: "browser.type({ tabId?: string, ref: string, text: string, submit?: boolean }): Promise<BrowserCallResult>",
    notes: "Refuses password, payment card, and OTP fields. Rejects ambiguous non-fillable controls.",
    example: "await browser.type({ tabId, ref: 'e2', text: 'query', submit: true });",
  },
  {
    method: "hover",
    tool: BROWSER_CODE_METHODS.hover,
    category: "write",
    summary: "Move pointer over a ref-targeted element.",
    signature: "browser.hover({ tabId?: string, ref: string }): Promise<BrowserCallResult>",
    notes: "Supports elements in main document, open Shadow DOM, and same-origin child frames.",
    example: "await browser.hover({ tabId, ref: 'e5' });",
  },
  {
    method: "drag",
    tool: BROWSER_CODE_METHODS.drag,
    category: "write",
    summary: "Drag from sourceRef to targetRef within the page.",
    signature: "browser.drag({ tabId?: string, sourceRef: string, targetRef: string }): Promise<BrowserCallResult>",
    notes: "Enforces withGuardedAction and irreversible-submit checks on both endpoints.",
    example: "await browser.drag({ tabId, sourceRef: 'e3', targetRef: 'e7' });",
  },
  {
    method: "select",
    tool: BROWSER_CODE_METHODS.select,
    category: "write",
    summary: "Select an enabled option by its exact value in a native single select.",
    signature: "browser.select({ tabId?: string, ref: string, value: string }): Promise<BrowserCallResult>",
    notes: "Use the exact option value listed by browser.snapshot(). Visible labels are not matched.",
    example: "await browser.select({ tabId, ref: 'e8', value: 'US' });",
  },
  {
    method: "scroll",
    tool: BROWSER_CODE_METHODS.scroll,
    category: "write",
    summary: "Scroll a ref-targeted container or element by pixels in a direction.",
    signature: "browser.scroll({ tabId?: string, ref: string, direction: 'up' | 'down' | 'left' | 'right', pixels: number }): Promise<BrowserCallResult>",
    notes: "pixels must be an integer between 1 and 2000.",
    example: "await browser.scroll({ tabId, ref: 'e1', direction: 'down', pixels: 400 });",
  },
  {
    method: "upload",
    tool: BROWSER_CODE_METHODS.upload,
    category: "write",
    summary: "Open the native file picker for a main-document <input type='file'> ref.",
    signature: "browser.upload({ tabId?: string, ref: string }): Promise<BrowserCallResult>",
    notes: "Always requires interactive user file selection; child-frame uploads are rejected.",
    example: "await browser.upload({ tabId, ref: 'e9' });",
  },
  {
    method: "pressKey",
    tool: BROWSER_CODE_METHODS.pressKey,
    category: "write",
    summary: "Dispatch a named keyboard key (with optional modifiers) to a ref or focused element.",
    signature: "browser.pressKey({ tabId?: string, ref?: string, key: 'Enter' | 'Tab' | 'Escape' | 'Backspace' | 'Delete' | 'Space' | 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End' | 'PageUp' | 'PageDown', modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift' | 'Primary')[] }): Promise<BrowserCallResult>",
    notes: "Prefer over raw clicks when submitting or navigating keyboard widgets.",
    example: "await browser.pressKey({ tabId, key: 'Escape' });",
  },
  {
    method: "eval",
    tool: BROWSER_CODE_METHODS.eval,
    category: "write",
    summary: "Evaluate a JavaScript expression or function inside the non-popup page context.",
    signature: "browser.eval({ tabId?: string, expression: string, args?: unknown[] }): Promise<BrowserCallResult>",
    notes: "Requires exact-origin this-site grant (any-site excluded, popups excluded, headless denied). Exfiltration and secret signals require human review. Page JS can reach any network and non-HttpOnly storage. It can also click, submit forms and trigger other page actions without the dedicated tools' manual-submit guard.",
    example: "const title = await browser.eval({ tabId, expression: 'document.title' });",
  },
  {
    method: "fetch",
    tool: BROWSER_CODE_METHODS.fetch,
    category: "network",
    summary: "Issue a read-only same-origin GET/HEAD request using the tab session context.",
    signature: "browser.fetch({ tabId?: string, url: string, method?: 'GET' | 'HEAD', headers?: Record<string, string> }): Promise<BrowserCallResult>",
    notes: "Exact-origin this-site grant only; GET/HEAD only; manual same-origin redirects and private-network blocks; credential headers stripped.",
    example: "const api = await browser.fetch({ tabId, url: 'https://example.com/api/summary' });",
  },
];

function formatDetail(spec: BrowserCodeMethodSpec): string {
  return [
    `### browser.${spec.method} (${spec.tool})`,
    `- Category: ${spec.category}`,
    `- Summary: ${spec.summary}`,
    `- Signature: \`${spec.signature}\``,
    `- Constraints: ${spec.notes}`,
    `- Example: \`${spec.example}\``,
  ].join("\n");
}

function formatOverview(): string {
  const rows = CATALOG.map((item) => `- \`browser.${item.method}\` (${item.tool}, ${item.category}): ${item.summary}`);
  return [
    "# Browser Code SDK Reference",
    "",
    "Run scripts in `browser_execute` using top-level `await` (or `async () => { ... }`) against `browser.<method>(args)`.",
    "Every `browser.*` call passes the same standalone approval, site-consent, hook, and action guards.",
    `Limits per script: ${browserCodeLimits().calls} browser calls and ${browserCodeLimits().seconds} seconds. The script result is cut at about ${browserCodeLimits().resultTokens} tokens, so return a summary or the values you need.`,
    "If any host approval or policy check refuses a call, execution aborts immediately without entering `catch`.",
    "",
    "## Return Shape (`BrowserCallResult`)",
    "`{ ok: boolean, isError: boolean, header: object | null, body: string, raw: string, hasImage: boolean }`",
    "",
    "## Sandbox Utilities",
    "`print(...args)`, `console.log`, `JSON`, `Math`, `Object`, `Array`, `Number`, `String`, `Boolean`, `Promise.all`, `RegExp`, `URL`, `URLSearchParams`, `Set`, `Map`, `Date`.",
    "Prototype properties (`__proto__`, `constructor`, `prototype`), host globals, and nested-quantifier regexes are blocked.",
    "",
    "## Available Methods (18)",
    ...rows,
    "",
    "## Quick Example",
    "```js",
    "const { header } = await browser.tabNew({ url: 'https://example.com' });",
    "const snap = await browser.snapshot({ tabId: header.tabId, interactive: true });",
    "const ref = /button \"Continue\"[^\\n]*\\[ref=(e\\d+)\\]/.exec(snap.body)?.[1];",
    "if (ref) await browser.click({ tabId: header.tabId, ref });",
    "const text = await browser.readText({ tabId: header.tabId });",
    "return { tabId: header.tabId, text: text.body };",
    "```",
  ].join("\n");
}

export function searchBrowserCodeCatalog(input: { query?: string; method?: string }): {
  readonly matchCount: number;
  readonly text: string;
} {
  const methodInput = input.method?.trim();
  if (methodInput) {
    const normalized = methodInput.toLowerCase();
    const match = CATALOG.find((item) => item.method.toLowerCase() === normalized || item.tool.toLowerCase() === normalized);
    if (!match) {
      return {
        matchCount: 0,
        text: `Unknown browser SDK method ${JSON.stringify(methodInput)}.\nValid methods: ${CATALOG.map((item) => item.method).join(", ")}.`,
      };
    }
    return { matchCount: 1, text: formatDetail(match) };
  }

  const queryInput = input.query?.trim().toLowerCase();
  if (!queryInput) {
    return { matchCount: CATALOG.length, text: formatOverview() };
  }

  const tokens = queryInput.split(/\s+/u).filter(Boolean);
  const matches = CATALOG.filter((item) => {
    const haystack = `${item.method} ${item.tool} ${item.category} ${item.summary} ${item.signature} ${item.notes}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
  if (matches.length === 0) {
    return {
      matchCount: 0,
      text: `No browser SDK methods matched ${JSON.stringify(input.query)}.\n\n${formatOverview()}`,
    };
  }
  return {
    matchCount: matches.length,
    text: matches.map(formatDetail).join("\n\n"),
  };
}
