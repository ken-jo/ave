import { describe, expect, it } from "vitest";
import { runBrowserCodeInSandbox } from "../../main/browser/browser-code-sandbox.js";
import { BROWSER_CODE_MULTI_PAGE_EXAMPLE, browserCodeMethodReference } from "../browser-code-reference.js";

describe("paging example in the browser method reference", () => {
  const code = `const tabId = 'tab-1';\n${BROWSER_CODE_MULTI_PAGE_EXAMPLE}`;

  it("totals the values across both pages", async () => {
    expect(browserCodeMethodReference()).toContain(BROWSER_CODE_MULTI_PAGE_EXAMPLE);
    const urls: string[] = [];
    const next = "https://example.com/list?page=2";
    const { value } = await runBrowserCodeInSandbox(code, async (method, args) => {
      if (method === "navigate") urls.push(String(args.url));
      const page = urls.length === 1 ? { amounts: ["1,200", "30"], next } : { amounts: ["5"], next: null };
      const body = method === "eval" ? JSON.stringify(page) : "";
      return { ok: true, result: { ok: true, isError: false, header: {}, body, raw: "", hasImage: false } };
    });
    expect(urls).toEqual(["https://example.com/list?page=1", next]);
    expect(value).toBe(1235);
  });

  it.each([
    ["navigate", false, "navigation failed"],
    ["navigate", true, "Navigation result truncated"],
    ["eval", false, "evaluation failed"],
    ["eval", true, "Eval result truncated"],
  ] as const)("stops on %s with truncated=%s before parsing", async (action, truncated, reason) => {
    const calls: string[] = [];
    const run = runBrowserCodeInSandbox(code, async method => {
      calls.push(method);
      const ok = method !== action || truncated;
      const header = { truncated: method === action && truncated };
      return { ok: true, result: { ok, isError: !ok, header, body: ok ? "{" : reason, raw: "", hasImage: false } };
    });
    await expect(run).rejects.toMatchObject({ message: `Error: ${reason}` });
    expect(calls).toEqual(action === "navigate" ? ["navigate"] : ["navigate", "eval"]);
  });
});
