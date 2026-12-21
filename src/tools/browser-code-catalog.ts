import { BROWSER_CODE_METHODS, type BrowserCodeMethod, type BrowserToolName } from "../shared/browser-tools.js";
import { BROWSER_CODE_SIGNATURES } from "../shared/browser-code-signatures.js";
import { CODE_SANDBOX_LIMITS } from "../main/browser/browser-code-sandbox-protocol.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { BROWSER_READ_RESULT_TOKENS } from "../shared/tool-result-trim.js";

/** The per-script limits browser_execute enforces, from their single sources. */
export function browserCodeLimits(): { readonly calls: number; readonly seconds: number; readonly resultTokens: number } {
  return {
    calls: CODE_SANDBOX_LIMITS.maxBrowserCalls,
    seconds: Math.round(TOOL_TIMEOUT_POLICY.browserCodeMaxMs / 1000),
    resultTokens: BROWSER_READ_RESULT_TOKENS,
  };
}

/** System-prompt guidance for browser work: page actions are browser.* calls inside browser_execute scripts. */
export function browserWorkflowGuidance(): string {
  const { calls, seconds, resultTokens } = browserCodeLimits();
  return [
    "Browser work: browser_execute is the only tool that acts on pages. Write a short async script that calls the browser.* API;",
    "each call is checked and approved exactly like a single page action. The browser_execute description lists every method's",
    "signature; use browser_search only for a method's constraints or result details beyond that list.",
    "Read by cost: browser.snapshot({ interactive: true, delta: true }) for refs, browser.readText() for prose, exact-origin",
    "browser.eval()/browser.fetch() for structured data, and browser.screenshot() only for visual checks.",
    "Do several dependent steps in one script (fill a form, then submit; open a page, then read it), and prefer browser.select() for",
    "<select> elements, browser.pressKey() for shortcuts, and browser.wait({ text }) instead of polling loops or fixed sleeps.",
    BROWSER_CODE_COMPUTE_IN_SCRIPT,
    `Return a short summary or the specific values you need, not whole pages: a script result is cut at about ${resultTokens} tokens.`,
    `A script can make at most ${calls} browser calls and run for ${seconds} seconds. A refused call or a page dialog stops the whole script;`,
    "read the page again before continuing.",
  ].join(" ");
}

/**
 * The compact method reference the browser_execute description carries, so a script for a common task needs no
 * browser_search round first. Every line is fixed text (no runtime values), so the tool definition stays in the cached
 * prompt prefix. browser_search keeps the per-method constraints and result details.
 */
export function browserCodeMethodReference(): string {
  return [
    "Calls: every browser.* method takes one options object (no positional arguments) and resolves to { ok, isError, header, body, raw, hasImage }.",
    "browser.tabs() returns header.tabs, and snapshot headers include tabId, url and title.",
    "body is text. Snapshot lines carry refs like [ref=e12]. A fetch body is the response text.",
    BROWSER_CODE_EVAL_BODY,
    "A failed call resolves with ok false and the reason in body; a refused call stops the script.",
    BROWSER_CODE_COMPUTE_IN_SCRIPT,
    "The script has no DOM, window, timers or fetch of its own: run page JavaScript with browser.eval.",
    BROWSER_CODE_PAGE_LOAD_GUARANTEE,
    "Methods:",
    ...CATALOG.map((item) => BROWSER_CODE_SIGNATURES[item.method].signature.replace(/^browser\./u, "")),
    "Example:",
    BROWSER_CODE_SIGNATURES.tabNew.call,
    "const tabId = opened.header.tabId;",
    BROWSER_CODE_SIGNATURES.snapshot.call,
    "const ref = /textbox \"Search\"[^\\n]*\\[ref=(e\\d+)\\]/.exec(snap.body)?.[1];",
    "await browser.type({ tabId, ref, text: 'query', submit: true });",
    BROWSER_CODE_SIGNATURES.readText.call,
    "return page.body.slice(0, 500);",
    "Example, values across pages:",
    BROWSER_CODE_MULTI_PAGE_EXAMPLE,
  ].join("\n");
}

/** How a script reads browser.eval: the body is the JSON of the expression's value, so it is parsed once. */
export const BROWSER_CODE_EVAL_BODY =
  "An eval body is the JSON of the expression's value: return an object or array from the expression (no JSON.stringify there) "
  + "and use JSON.parse(r.body) once if r.ok && !r.header?.truncated.";

/** Where the arithmetic of a browser task belongs: in the script, not in the reply or another tool. */
export const BROWSER_CODE_COMPUTE_IN_SCRIPT =
  "Read every page you need in one script (loop over the pages or links) and do sums, counts and comparisons there in plain "
  + "JavaScript, not in your reply or with another tool; return only the result.";

/**
 * A multi-page read that totals a column inside the script. It follows the first example (tabId is set) and runs as
 * written against the script runtime; a test runs it with eval bodies shaped as browser_execute returns them.
 */
export const BROWSER_CODE_MULTI_PAGE_EXAMPLE = [
  "let url = 'https://example.com/list?page=1', total = 0;",
  "while (url) {",
  "  const nav = await browser.navigate({ tabId, url });",
  "  if (!nav.ok) throw new Error(nav.body);",
  "  if (nav.header?.truncated) throw new Error('Navigation result truncated');",
  "  const r = await browser.eval({ tabId, expression: \"({ amounts: [...document.querySelectorAll('td.amount')].map(td => td.innerText), next: document.querySelector('a[rel=next]')?.href ?? null })\" });",
  "  if (!r.ok) throw new Error(r.body);",
  "  if (r.header?.truncated) throw new Error('Eval result truncated');",
  "  const page = JSON.parse(r.body);",
  "  for (const amount of page.amounts) total += Number(amount.replace(/,/g, ''));",
  "  url = page.next;",
  "}",
  "return total;",
].join("\n");

/** The page actions whose settle waits for a page load they start, and the content bound that wait uses. */
const PAGE_LOAD_ACTIONS = "click, type, pressKey, select, hover, drag, scroll or eval";
// The content bound plus the 500 ms DOM settle that follows it (settleNewDocument in browser-actions.ts).
const CONTENT_WAIT = `${(TOOL_TIMEOUT_POLICY.browserContentSettleMs + 500) / 1000} s`;

/**
 * What a script may rely on after an action that loads a page. Written once and quoted wherever the model reads about waiting, so the
 * description never suggests a fixed sleep after a click.
 */
export const BROWSER_CODE_PAGE_LOAD_GUARANTEE =
  `Page loads: navigate and tabNew, and any ${PAGE_LOAD_ACTIONS} call that starts a page load, return after that page has committed, `
  + `waiting up to about ${CONTENT_WAIT} for its content, so read it in the next call with no browser.wait. A navigation the page starts later `
  + "(a timer or a script redirect after the call returns) is not waited for: use browser.wait({ text }) for that and for content that appears later. "
  + "Use timeMs alone only for a real time delay.";

interface BrowserCodeMethodSpec {
  readonly method: BrowserCodeMethod;
  readonly tool: BrowserToolName;
  readonly category: "read" | "network" | "write";
  readonly summary: string;
  readonly notes: string;
  /** A statement after the method's call in its example, when the call alone does not show how to use the result. */
  readonly usage?: string;
}

const CATALOG: readonly BrowserCodeMethodSpec[] = [
  {
    method: "tabs",
    tool: BROWSER_CODE_METHODS.tabs,
    category: "read",
    summary: "List live tabs in the current window, or select/focus a tab.",
    notes: "Reads tab handles (e.g. 'tab-1'), titles, and active state. Selecting a user-owned tab obeys surface policy.",
  },
  {
    method: "tabNew",
    tool: BROWSER_CODE_METHODS.tabNew,
    category: "network",
    summary: "Open an http(s) URL in a new background agent tab (main chat) or empty browser pane.",
    notes: "Requires session site consent for new HTTP(S) origins. Side/rail chats use browser.navigate on an existing tab.",
    usage: "const tabId = opened.header.tabId;",
  },
  {
    method: "tabClose",
    tool: BROWSER_CODE_METHODS.tabClose,
    category: "write",
    summary: "Close an agent-created tab within ownership scope, or release control of a borrowed user tab.",
    notes: "User-owned tabs are released rather than force-closed.",
  },
  {
    method: "navigate",
    tool: BROWSER_CODE_METHODS.navigate,
    category: "network",
    summary: "Load an http(s) URL in a tab and wait for main-document readiness.",
    notes: "Checks site consent before loading and stops on cross-origin redirects for explicit navigation.",
  },
  {
    method: "snapshot",
    tool: BROWSER_CODE_METHODS.snapshot,
    category: "read",
    summary: "Capture an accessibility outline with element refs (e.g. e12, f1e2) for interaction.",
    notes: "Runs as 'read' on agent tabs; follows user-surface rules on user-owned tabs. Use interactive=true and delta=true to stay compact.",
    usage: "const ref = /textbox \"Search\"[^\\n]*\\[ref=(e\\d+)\\]/.exec(snap.body)?.[1];",
  },
  {
    method: "readText",
    tool: BROWSER_CODE_METHODS.readText,
    category: "read",
    summary: "Extract visible readable body text from the main document of a tab.",
    notes: "Prefer over snapshot when you only need prose or article text without interactive refs.",
    usage: "print(page.body.slice(0, 500));",
  },
  {
    method: "screenshot",
    tool: BROWSER_CODE_METHODS.screenshot,
    category: "read",
    summary: "Capture a screenshot (or annotated ref overlay) of a tab or specific ref/clip.",
    notes: "Captures run one at a time in request order within browser_execute and share its 60-call budget. Only the last capture returns an image to the model. If a timed-out readback stays pending for another second, the script ends and queued captures are discarded.",
  },
  {
    method: "wait",
    tool: BROWSER_CODE_METHODS.wait,
    category: "read",
    summary: "Wait for text to appear, a time interval (1..30000 ms), or an active page download.",
    notes: `At least one of text, timeMs, or download is required. Uses MutationObserver when waiting for text. timeMs alone is a fixed sleep: navigate, tabNew and any ${PAGE_LOAD_ACTIONS} call that starts a page load already wait for it, so do not add one after them.`,
  },
  {
    method: "click",
    tool: BROWSER_CODE_METHODS.click,
    category: "write",
    summary: "Click a ref (including same-origin child frame f1e* refs) or guarded viewport CSS coordinates.",
    notes: `Returns after a page load it starts has committed, waiting up to about ${CONTENT_WAIT} for content, so read the new page next with no browser.wait. Enforces pageScope, unchangedSinceApproval, hit-test occlusion checks, sensitive-input and irreversible-submit guards. With clickCount 2 the first press uses the same checks as a single click. Both presses go to the same point, so a page that changes between the two presses may receive the second press on a different element.`,
  },
  {
    method: "type",
    tool: BROWSER_CODE_METHODS.type,
    category: "write",
    summary: "Replace text in a ref-targeted field, syncing controlled framework inputs and masks.",
    notes: "Refuses password, payment card, and OTP fields. Rejects ambiguous non-fillable controls.",
  },
  {
    method: "hover",
    tool: BROWSER_CODE_METHODS.hover,
    category: "write",
    summary: "Move pointer over a ref-targeted element.",
    notes: "Supports elements in main document, open Shadow DOM, and same-origin child frames.",
  },
  {
    method: "drag",
    tool: BROWSER_CODE_METHODS.drag,
    category: "write",
    summary: "Drag from sourceRef to targetRef within the page.",
    notes: "Enforces withGuardedAction and irreversible-submit checks on both endpoints.",
  },
  {
    method: "select",
    tool: BROWSER_CODE_METHODS.select,
    category: "write",
    summary: "Select an enabled option by its exact value in a native single select.",
    notes: "Use the exact option value listed by browser.snapshot(). Visible labels are not matched.",
  },
  {
    method: "scroll",
    tool: BROWSER_CODE_METHODS.scroll,
    category: "write",
    summary: "Scroll a ref-targeted container or element by pixels in a direction.",
    notes: "pixels must be an integer between 1 and 2000.",
  },
  {
    method: "upload",
    tool: BROWSER_CODE_METHODS.upload,
    category: "write",
    summary: "Open the native file picker for a main-document <input type='file'> ref.",
    notes: "Always requires interactive user file selection; child-frame uploads are rejected.",
  },
  {
    method: "pressKey",
    tool: BROWSER_CODE_METHODS.pressKey,
    category: "write",
    summary: "Dispatch a named keyboard key (with optional modifiers) to a ref or focused element.",
    notes: "Prefer over raw clicks when submitting or navigating keyboard widgets.",
  },
  {
    method: "eval",
    tool: BROWSER_CODE_METHODS.eval,
    category: "write",
    summary: "Evaluate a JavaScript expression or function inside the non-popup page context.",
    notes: "Requires exact-origin this-site grant (any-site excluded, popups excluded, headless denied). Exfiltration and secret signals require human review. Page JS can reach any network and non-HttpOnly storage. It can also click, submit forms and trigger other page actions without the dedicated tools' manual-submit guard.",
    usage: "if (!title.ok) throw new Error(title.body); if (title.header?.truncated) throw new Error('Eval result truncated'); print(JSON.parse(title.body));",
  },
  {
    method: "fetch",
    tool: BROWSER_CODE_METHODS.fetch,
    category: "network",
    summary: "Issue a read-only same-origin GET/HEAD request using the tab session context.",
    notes: "Exact-origin this-site grant only; GET/HEAD only; manual same-origin redirects and private-network blocks; credential headers stripped.",
  },
];

function formatDetail(spec: BrowserCodeMethodSpec): string {
  return [
    `### browser.${spec.method} (${spec.tool})`,
    `- Category: ${spec.category}`,
    `- Summary: ${spec.summary}`,
    `- Signature: \`${BROWSER_CODE_SIGNATURES[spec.method].signature}: Promise<BrowserCallResult>\``,
    `- Constraints: ${spec.notes}`,
    `- Example: \`${[BROWSER_CODE_SIGNATURES[spec.method].call, spec.usage].filter(Boolean).join(" ")}\``,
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
    const haystack = `${item.method} ${item.tool} ${item.category} ${item.summary} ${BROWSER_CODE_SIGNATURES[item.method].signature} ${item.notes}`.toLowerCase();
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
