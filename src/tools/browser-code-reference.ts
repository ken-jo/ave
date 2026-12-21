import { BROWSER_CODE_SIGNATURES } from "../shared/browser-code-signatures.js";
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
    "Browser work: browser_execute is the only tool that acts on pages. Write a short async script that calls the browser.* API;",
    "each call is checked and approved exactly like a single page action. The browser_execute description lists every method's",
    "signature; use browser_search only for a method's constraints or result details beyond that list.",
    "Read by cost: browser.snapshot({ interactive: true, delta: true }) for refs, browser.readText() for prose, exact-origin",
    "browser.eval()/browser.fetch() for structured data, and browser.screenshot() only for visual checks.",
    "Do several dependent steps in one script (fill a form, then submit; open a page, then read it), and prefer browser.select() for",
    "<select> elements, browser.pressKey() for shortcuts, and browser.wait({ text }) instead of polling loops or fixed sleeps.",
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
    "header has tabId, url and title. body is text: snapshot lines carry refs like [ref=e12]; eval and fetch bodies are text to parse, as in JSON.parse(r.body) after checking r.ok.",
    "A failed call resolves with ok false and the reason in body; a refused call stops the script.",
    "The script has no DOM, window, timers or fetch of its own: run page JavaScript with browser.eval.",
    BROWSER_CODE_PAGE_LOAD_GUARANTEE,
    "Methods:",
    ...Object.values(BROWSER_CODE_SIGNATURES).map(({ signature }) => signature.replace(/^browser\./u, "")),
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
  "  for (const amount of page.amounts) total += +amount.replace(/,/g, '');",
  "  url = page.next;",
  "}",
  "return total;",
].join("\n");

/** The page actions whose settle waits for a page load they start, and the content bound that wait uses. */
export const PAGE_LOAD_ACTIONS = "click, type, pressKey, select, hover, drag, scroll or eval";
// The content bound plus the 500 ms DOM settle that follows it (settleNewDocument in browser-actions.ts).
export const CONTENT_WAIT = `${(TOOL_TIMEOUT_POLICY.browserContentSettleMs + 500) / 1000} s`;

/**
 * What a script may rely on after an action that loads a page. Written once and quoted wherever the model reads about waiting, so the
 * description never suggests a fixed sleep after a click.
 */
export const BROWSER_CODE_PAGE_LOAD_GUARANTEE =
  `Page loads: navigate and tabNew, and any ${PAGE_LOAD_ACTIONS} call that starts a page load, return after that page has committed, `
  + `waiting up to about ${CONTENT_WAIT} for its content, so read it in the next call with no browser.wait. A navigation the page starts later `
  + "(a timer or a script redirect after the call returns) is not waited for: use browser.wait({ text }) for that and for content that appears later. "
  + "Use timeMs alone only for a real time delay.";
