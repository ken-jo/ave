import { describe, expect, it } from "vitest";
import {
  BrowserCodeHostRefusalAbort,
  BrowserCodeSandboxError,
  runBrowserCodeInSandbox,
  validateSafeRegex,
  type BrowserCodeDispatcher,
} from "../browser-code-sandbox.js";
import { CODE_SANDBOX_LIMITS as BROWSER_CODE_LIMITS } from "../browser-code-sandbox-protocol.js";
import { TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import { browserCodeArgumentError } from "../../../shared/browser-code-signatures.js";

function fakeDispatch(
  handler?: (method: string, args: Record<string, unknown>) => Promise<
    { ok: true; result: { ok: boolean; isError: boolean; header: Record<string, unknown> | null; body: string; raw: string; hasImage: boolean } }
    | { ok: false; error: string; hostRefused?: true }
  >,
): BrowserCodeDispatcher {
  return async (method, args) => {
    if (handler) return handler(method, args);
    return {
      ok: true,
      result: { ok: true, isError: false, header: { tabId: "tab-1", method }, body: JSON.stringify(args), raw: "", hasImage: false },
    };
  };
}

describe("browser-code-sandbox AST interpreter", () => {
  it("names null as null in the argument error, not as an object", () => {
    // The interpreter reads a null argument as no options; the shared message must still name it if it is ever passed.
    expect(browserCodeArgumentError("readText", null)).toContain("browser.readText takes one options object, got null.");
  });

  it("names the exact signature and a correct call when a browser method gets no options object", async () => {
    const dispatched: string[] = [];
    const dispatch = fakeDispatch(async (method) => {
      dispatched.push(method);
      return { ok: true, result: { ok: true, isError: false, header: null, body: "", raw: "", hasImage: false } };
    });
    for (const [code, received] of [
      ['await browser.tabNew("https://secret.example/path?token=abc");', "string"],
      ["await browser.tabNew([1]);", "array"],
      ["await browser.readText(7);", "number"],
    ] as const) {
      const failure = await runBrowserCodeInSandbox(code, dispatch).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(BrowserCodeSandboxError);
      expect((failure as BrowserCodeSandboxError).code).toBe("sandbox-invalid-args");
      const message = (failure as Error).message;
      const method = code.includes("tabNew") ? "tabNew" : "readText";
      expect(message).toContain(`browser.${method} takes one options object, got ${received}.`);
      // The signature and a call that works, so the next script is right without a lookup.
      expect(message).toContain(method === "tabNew" ? "Signature: browser.tabNew({ url: string })" : "Signature: browser.readText({ tabId?: string })");
      expect(message).toContain(method === "tabNew" ? "Example: const opened = await browser.tabNew({ url: 'https://example.com' });" : "Example: const page = await browser.readText({ tabId });");
      // The received value can be page or user data: the message never repeats it.
      expect(message).not.toContain("secret.example");
    }
    expect(dispatched).toEqual([]);
  });

  it("supports top-level await, async arrow entrypoints, destructuring, loops, regexes, and browser SDK dispatch", async () => {
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const dispatch = fakeDispatch(async (method, args) => {
      calls.push({ method, args });
      if (method === "snapshot") {
        return {
          ok: true,
          result: {
            ok: true,
            isError: false,
            header: { tabId: "tab-1" },
            body: '- button "Continue" [ref=e2]\n- textbox "Email" [ref=e5]',
            raw: "",
            hasImage: false,
          },
        };
      }
      return {
        ok: true,
        result: { ok: true, isError: false, header: { tabId: "tab-1", done: method }, body: "ok", raw: "", hasImage: false },
      };
    });

    const script = `
      const { header } = await browser.tabs({ scope: "conversation" });
      const snap = await browser.snapshot({ tabId: header.tabId, interactive: true });
      const match = /button "Continue"[^\\n]*\\[ref=(e\\d+)\\]/.exec(snap.body);
      const emailMatch = snap.body.match(/textbox "Email"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]/);
      const refs = [match?.[1], emailMatch?.[1]].filter(Boolean);
      for (const ref of refs) {
        await browser.click({ tabId: header.tabId, ref });
      }
      print("clicked", refs.length);
      return { tabId: header.tabId, refs };
    `;
    const topLevel = await runBrowserCodeInSandbox(script, dispatch);
    expect(topLevel.value).toEqual({ tabId: "tab-1", refs: ["e2", "e5"] });
    expect(topLevel.logs).toEqual(["clicked 2"]);
    expect(calls.map((c) => c.method)).toEqual(["tabs", "snapshot", "click", "click"]);

    calls.length = 0;
    const arrowEntry = await runBrowserCodeInSandbox(`async () => { const t = await browser.tabs({}); return t.header.tabId; }`, dispatch);
    expect(arrowEntry.value).toBe("tab-1");
    expect(calls).toHaveLength(1);
  });

  it("calls Number like JavaScript and keeps its helpers, so a script can add page values", async () => {
    // A measured multi-page script failed with "non-callable" on Number(m[1]); Number was a namespace only.
    const dispatch = fakeDispatch();
    const run = async (code: string) => (await runBrowserCodeInSandbox(code, dispatch)).value;
    expect(await run("return Number('12') + Number(' 3 ');")).toBe(15);
    expect(await run("return Number();")).toBe(0);
    expect(await run("return Number.isNaN(Number('abc'));")).toBe(true);
    expect(await run("return Number(true) + Number(null);")).toBe(1);
    expect(await run("return Number([7]);")).toBe(7);
    expect(await run("return ['1', '2', '3'].map(Number).reduce((sum, v) => sum + v, 0);")).toBe(6);
    expect(await run("return [Number.parseFloat('1.5'), Number.parseInt('42', 10), Number.isFinite(3), Number.isNaN(Number('x')), Number.isInteger(2)];"))
      .toEqual([1.5, 42, true, true, true]);
    expect(await run("const { parseInt, ...rest } = Number; return [parseInt('12', 10), rest.parseFloat('3.5')];"))
      .toEqual([12, 3.5]);
    await expect(runBrowserCodeInSandbox("return Number.constructor;", dispatch)).rejects.toBeInstanceOf(BrowserCodeSandboxError);
    expect(await run("return Number.missing === undefined;")).toBe(true);
  });

  it("enumerates only the public Number helpers through every object operation", async () => {
    const keys = ["isFinite", "isNaN", "isInteger", "parseInt", "parseFloat"];
    const { value } = await runBrowserCodeInSandbox(`
      const names = [];
      for (const key in Number) names.push(key);
      return [
        Object.keys(Number), Object.entries(Number).map(pair => pair[0]), names,
        Object.keys({ ...Number }), Object.keys(Object.assign({}, Number)),
        Object.values(Number).map(fn => typeof fn),
        Object.hasOwn(Number, 'isNaN'), 'parseInt' in Number,
        Object.hasOwn(Number, '__ns'), '__sandboxFn' in Number, Object.keys(String)
      ];
    `, fakeDispatch());
    expect(value).toEqual([keys, keys, keys, keys, keys, keys.map(() => "function"), true, true, false, false, []]);
  });

  it("blocks prototype-chain access statically and dynamically across dot, bracket, and JSON payloads", async () => {
    const dispatch = fakeDispatch();
    const probes = [
      `const x = {}; return x.__proto__;`,
      `const x = {}; return x.constructor;`,
      `const k = "con" + "structor"; const x = {}; return x[k];`,
      `const k = "__pro" + "to__"; const x = {}; x[k] = { polluted: true };`,
      `const { constructor: c } = {}; return c;`,
      `const obj = JSON.parse('{"__proto__":{"polluted":true},"ok":1}'); return obj;`,
    ];
    for (const code of probes.slice(0, 5)) {
      await expect(runBrowserCodeInSandbox(code, dispatch)).rejects.toThrow(BrowserCodeSandboxError);
    }
    const parsed = await runBrowserCodeInSandbox(probes[5] ?? "", dispatch);
    expect(parsed.value).toEqual({ ok: 1 });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it("blocks host globals and disallowed syntax cleanly", async () => {
    const dispatch = fakeDispatch();
    for (const code of [
      `return process.env;`,
      `return globalThis;`,
      `return require("node:fs");`,
      `return import("node:fs");`,
      `class Hack {}`,
      `return new Proxy({}, {});`,
    ]) {
      await expect(runBrowserCodeInSandbox(code, dispatch)).rejects.toThrow(BrowserCodeSandboxError);
    }
  });

  it("rejects catastrophic ReDoS patterns while accepting normal ref-matching regexes and exposing index/groups", async () => {
    expect(() => validateSafeRegex('(a+)+$')).toThrow(BrowserCodeSandboxError);
    expect(() => validateSafeRegex('([a-z]+)*')).toThrow(BrowserCodeSandboxError);
    expect(() => validateSafeRegex('(a|aa)+')).toThrow(BrowserCodeSandboxError);
    expect(() => validateSafeRegex('((a|a))+')).toThrow(BrowserCodeSandboxError);
    expect(() => validateSafeRegex('(x(a|aa))+')).toThrow(BrowserCodeSandboxError);
    expect(() => validateSafeRegex('a{1,2000}')).toThrow(BrowserCodeSandboxError);
    expect(validateSafeRegex('button "Continue"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]', "i")).toBeInstanceOf(RegExp);

    const matched = await runBrowserCodeInSandbox(`
      const m = "prefix [ref=f1e2]".match(/\\[ref=(?<ref>(?:f\\d+)?e\\d+)\\]/);
      return { index: m?.index, ref: m?.groups?.ref };
    `, fakeDispatch());
    expect(matched.value).toEqual({ index: 7, ref: "f1e2" });
  });

  it("allows 60 browser calls per run and refuses the 61st under the shipped limits", async () => {
    expect(BROWSER_CODE_LIMITS.maxBrowserCalls).toBe(60);
    expect(TOOL_TIMEOUT_POLICY.browserCodeMaxMs).toBe(120_000);
    let dispatched = 0;
    const dispatch = fakeDispatch(async () => {
      dispatched += 1;
      return { ok: true, result: { ok: true, isError: false, header: null, body: "", raw: "", hasImage: false } };
    });
    await expect(runBrowserCodeInSandbox(`for (let i = 0; i < 60; i++) await browser.tabs({}); return "ok";`, dispatch))
      .resolves.toMatchObject({ value: "ok" });
    expect(dispatched).toBe(60);
    dispatched = 0;
    await expect(runBrowserCodeInSandbox(`for (let i = 0; i < 61; i++) await browser.tabs({});`, dispatch))
      .rejects.toMatchObject({ code: "sandbox-limit", message: expect.stringContaining("Exceeded 60 browser calls") });
    expect(dispatched).toBe(60);
  });

  it("enforces deterministic step, call-depth, browser-call, print, and collection caps", async () => {
    const dispatch = fakeDispatch();
    await expect(runBrowserCodeInSandbox(`while (true) {}`, dispatch, { maxSteps: 50 })).rejects.toMatchObject({ code: "sandbox-limit" });
    await expect(runBrowserCodeInSandbox(`function f(n) { return f(n + 1); } return f(0);`, dispatch, { maxCallDepth: 5 })).rejects.toMatchObject({ code: "sandbox-limit" });
    await expect(runBrowserCodeInSandbox(`await browser.tabs({}); await browser.tabs({}); await browser.tabs({});`, dispatch, { maxBrowserCalls: 2 })).rejects.toMatchObject({ code: "sandbox-limit" });
    await expect(runBrowserCodeInSandbox(`return "x".repeat(50);`, dispatch, { maxCollectionSize: 10 })).rejects.toMatchObject({ code: "sandbox-limit" });
    await expect(runBrowserCodeInSandbox(`print("1"); print("2");`, dispatch, { maxPrints: 1 })).rejects.toMatchObject({ code: "sandbox-limit" });
  });

  it("propagates BrowserCodeHostRefusalAbort un-catchably across try/catch, finally, and Promise.allSettled", async () => {
    const calls: string[] = [];
    const dispatch = fakeDispatch(async (method) => {
      calls.push(method);
      return { ok: false, error: "Policy refused navigation", hostRefused: true };
    });

    const caughtAttempt = runBrowserCodeInSandbox(`
      try {
        await browser.navigate({ url: "https://blocked.example" });
      } catch (e) {
        await browser.click({ ref: "e1" });
        return "swallowed";
      } finally {
        await browser.hover({ ref: "e2" });
      }
      return "continued";
    `, dispatch);
    await expect(caughtAttempt).rejects.toBeInstanceOf(BrowserCodeHostRefusalAbort);
    expect(calls).toEqual(["navigate"]);

    const settledAttempt = runBrowserCodeInSandbox(`
      const res = await Promise.allSettled([browser.click({ ref: "e1" })]);
      return res;
    `, dispatch);
    await expect(settledAttempt).rejects.toBeInstanceOf(BrowserCodeHostRefusalAbort);
    expect(calls).toEqual(["navigate", "click"]);
  });

  it("preserves BrowserCallError name/message and safely stringifies null-prototype records", async () => {
    const dispatch = fakeDispatch(async () => ({ ok: false, error: "Screenshot limit hit" }));
    const caughtCall = await runBrowserCodeInSandbox(`
      let caught = null;
      try {
        await browser.screenshot({});
      } catch (e) {
        caught = { name: e.name, message: e.message, asStr: String(e), asTpl: \`\${e}\` };
      }
      const rec = { a: 1 };
      return {
        caught,
        plainStr: String(rec),
        plainTpl: \`\${rec}\`,
        concatStr: "obj=" + rec,
        thrownCustom: (() => { try { throw { message: "custom" }; } catch (err) { return err.message + "|" + String(err); } })(),
      };
    `, dispatch);
    expect(caughtCall.value).toEqual({
      caught: {
        name: "BrowserCallError",
        message: "Screenshot limit hit",
        asStr: "BrowserCallError: Screenshot limit hit",
        asTpl: "BrowserCallError: Screenshot limit hit",
      },
      plainStr: "[object Object]",
      plainTpl: "[object Object]",
      concatStr: "obj=[object Object]",
      thrownCustom: "custom|custom",
    });

    const settled = await runBrowserCodeInSandbox(`
      const res = await Promise.allSettled([browser.screenshot({}), Promise.resolve("ok")]);
      return { firstStatus: res[0].status, firstMsg: res[0].reason.message, second: res[1] };
    `, dispatch);
    expect(settled.value).toEqual({
      firstStatus: "rejected",
      firstMsg: "Screenshot limit hit",
      second: { status: "fulfilled", value: "ok" },
    });

    const raceRefusal = runBrowserCodeInSandbox(`
      const pClick = browser.click({ ref: "e1" });
      const slowerResolve = Promise.resolve(1).then((n) => n + 1).then(() => "fast");
      return await Promise.race([slowerResolve, pClick]);
    `, fakeDispatch(async () => ({ ok: false, error: "Policy denied", hostRefused: true })));
    await expect(raceRefusal).rejects.toBeInstanceOf(BrowserCodeHostRefusalAbort);
  });
});
