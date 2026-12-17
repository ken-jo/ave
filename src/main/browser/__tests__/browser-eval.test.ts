import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { BROWSER_OUTPUT_MAX_CHARS } from "../../../shared/browser-tools.js";
import {
  BrowserActionError,
  type ActionTarget,
  type CdpSession,
  withGuardedAction,
} from "../browser-action-guard.js";
import {
  BROWSER_EVAL_MAX_ARGS_BYTES,
  BROWSER_EVAL_MAX_EXPRESSION_CHARS,
  evaluateBrowserExpression,
} from "../browser-eval.js";

class EvalCdp implements CdpSession {
  frameTree = {
    frame: { id: "main", loaderId: "loader-1", url: "https://a.example/page", securityOrigin: "https://a.example" },
    childFrames: [] as unknown[],
  };
  readonly events = new EventEmitter();
  readonly calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  nextEval: unknown = { result: { type: "string", value: "ok" } };
  contextsOnEnable: Array<Record<string, unknown>> | undefined;
  onSend?: (method: string, params?: Record<string, unknown>) => Promise<void> | void;

  onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.events.on("message", listener);
    return () => {
      this.events.off("message", listener);
    };
  }

  async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, ...(params ? { params } : {}) });
    if (method === "Runtime.enable") {
      const contexts = this.contextsOnEnable ?? [
        {
          id: 1,
          origin: this.frameTree.frame.securityOrigin,
          name: "",
          uniqueId: "ctx-default-1",
          auxData: { isDefault: true, frameId: this.frameTree.frame.id, type: "default" },
        },
      ];
      for (const context of contexts) {
        this.events.emit("message", "Runtime.executionContextCreated", { context });
      }
      await this.onSend?.(method, params);
      return {};
    }
    await this.onSend?.(method, params);
    if (method === "Runtime.disable") return {};
    if (method === "Page.getFrameTree") return { frameTree: this.frameTree };
    if (method === "Runtime.evaluate") {
      return typeof this.nextEval === "function" ? (this.nextEval as (p?: Record<string, unknown>) => unknown)(params) : this.nextEval;
    }
    return {};
  }
}

function makeTarget(
  cdp: EvalCdp,
  options: { url?: string; title?: string; signal?: AbortSignal; assertGrantCurrent?: () => void } = {},
): ActionTarget {
  const url = options.url ?? "https://a.example/page";
  return {
    tabId: "tab-1",
    url: () => url,
    title: () => options.title ?? "Example",
    cdp,
    injectInput: async (run) => run(),
    press: (run) => run(),
    pointerInput: async (run) => run(),
    wheelInput: async (run) => run(),
    releaseFocus: () => {},
    focusPage: async () => {},
    signal: options.signal ?? new AbortController().signal,
    ...(options.assertGrantCurrent ? { assertGrantCurrent: options.assertGrantCurrent } : {}),
  } as ActionTarget;
}

describe("evaluateBrowserExpression", () => {
  it("evaluates expressions and positional function args through Runtime.evaluate inside withGuardedAction", async () => {
    const cdp = new EvalCdp();
    cdp.nextEval = { result: { type: "object", value: { count: 2, label: "done" } } };
    const res = await evaluateBrowserExpression(
      makeTarget(cdp),
      { targetKind: "embedded", openerTabId: null },
      "(n, s) => ({ count: n, label: s })",
      [2, "done"],
      10_000,
    );
    expect(res).toEqual({
      url: "https://a.example/page",
      title: "Example",
      value: { count: 2, label: "done" },
      truncated: false,
    });
    const evalCall = cdp.calls.find((c) => c.method === "Runtime.evaluate");
    expect(evalCall?.params).toMatchObject({
      returnByValue: true,
      awaitPromise: true,
      userGesture: false,
      timeout: 10_000,
    });
    expect(String(evalCall?.params?.expression)).toContain("(n, s) => ({ count: n, label: s })");
    expect(String(evalCall?.params?.expression)).toContain(JSON.stringify('[2,"done"]'));
  });

  it("rejects popup tabs and tabs carrying an opener before dispatching CDP calls", async () => {
    for (const tab of [
      { targetKind: "popup" as const, openerTabId: null },
      { targetKind: "embedded" as const, openerTabId: "tab-0" },
    ]) {
      const cdp = new EvalCdp();
      await expect(evaluateBrowserExpression(makeTarget(cdp), tab, "document.title", undefined, 10_000))
        .rejects.toMatchObject({ code: "popup-disallowed" });
      expect(cdp.calls).toEqual([]);
    }
  });

  it("refuses oversized, empty, or unserializable inputs cleanly", async () => {
    const cdp = new EvalCdp();
    await expect(evaluateBrowserExpression(makeTarget(cdp), { targetKind: "embedded", openerTabId: null }, "   ", undefined, 10_000))
      .rejects.toMatchObject({ code: "invalid-eval-expression" });
    await expect(
      evaluateBrowserExpression(makeTarget(cdp), { targetKind: "embedded", openerTabId: null }, "x".repeat(BROWSER_EVAL_MAX_EXPRESSION_CHARS + 1), undefined, 10_000),
    ).rejects.toMatchObject({ code: "invalid-eval-expression" });
    await expect(
      evaluateBrowserExpression(makeTarget(cdp), { targetKind: "embedded", openerTabId: null }, "(x) => x", ["a".repeat(BROWSER_EVAL_MAX_ARGS_BYTES + 1)], 10_000),
    ).rejects.toMatchObject({ code: "invalid-eval-args" });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expect(
      evaluateBrowserExpression(makeTarget(cdp), { targetKind: "embedded", openerTabId: null }, "(x) => x", [cyclic], 10_000),
    ).rejects.toMatchObject({ code: "invalid-eval-args" });
  });

  it("surfaces page script exceptions as BrowserActionError", async () => {
    const cdp = new EvalCdp();
    cdp.nextEval = { exceptionDetails: { text: "Uncaught ReferenceError", exception: { description: "ReferenceError: missing is not defined" } } };
    await expect(
      evaluateBrowserExpression(makeTarget(cdp), { targetKind: "embedded", openerTabId: null }, "missing", undefined, 10_000),
    ).rejects.toMatchObject({ name: "BrowserActionError", code: "eval-exception", message: "ReferenceError: missing is not defined" });
  });

  it("refuses evaluation when withGuardedAction detects document invalidation mid-flight", async () => {
    const cdp = new EvalCdp();
    cdp.nextEval = () => {
      cdp.events.emit("message", "Page.frameNavigated", {});
      return { result: { type: "string", value: "stale" } };
    };
    await expect(
      evaluateBrowserExpression(makeTarget(cdp), { targetKind: "embedded", openerTabId: null }, "document.title", undefined, 10_000),
    ).rejects.toThrow(BrowserActionError);
  });

  it("truncates serialized return values that exceed BROWSER_OUTPUT_MAX_CHARS", async () => {
    const cdp = new EvalCdp();
    cdp.nextEval = { result: { type: "string", value: "a".repeat(BROWSER_OUTPUT_MAX_CHARS + 5_000) } };
    const res = await evaluateBrowserExpression(
      makeTarget(cdp),
      { targetKind: "embedded", openerTabId: null },
      "document.body.innerText",
      undefined,
      10_000,
    );
    expect(res.truncated).toBe(true);
    expect(typeof res.value).toBe("string");
    expect((res.value as string).length).toBeLessThanOrEqual(BROWSER_OUTPUT_MAX_CHARS);
  });

  it("refuses evaluation before Runtime.evaluate when the site grant is revoked during CDP setup", async () => {
    const cdp = new EvalCdp();
    let granted = true;
    cdp.onSend = (method) => {
      if (method === "Runtime.enable" || method === "Page.getFrameTree") {
        // Revoke after initial frame/context setup awaits, before dispatch.
        if (cdp.calls.length >= 2) granted = false;
      }
    };
    const target = makeTarget(cdp, {
      assertGrantCurrent: () => {
        if (!granted) throw new BrowserActionError("site-grant-revoked", "this-site grant was revoked");
      },
    });
    await expect(
      evaluateBrowserExpression(target, { targetKind: "embedded", openerTabId: null }, "document.title", undefined, 10_000),
    ).rejects.toMatchObject({ code: "site-grant-revoked" });
    expect(cdp.calls.some((c) => c.method === "Runtime.evaluate")).toBe(false);
  });

  it("binds Runtime.evaluate to the verified main-world document context via uniqueContextId or contextId", async () => {
    const uniqueCdp = new EvalCdp();
    uniqueCdp.contextsOnEnable = [
      {
        id: 10,
        origin: "https://a.example",
        name: "isolated",
        uniqueId: "iso-10",
        auxData: { isDefault: false, frameId: "main", type: "isolated" },
      },
      {
        id: 42,
        origin: "https://a.example",
        name: "",
        uniqueId: "doc-unique-42",
        auxData: { isDefault: true, frameId: "main", type: "default" },
      },
    ];
    await evaluateBrowserExpression(makeTarget(uniqueCdp), { targetKind: "embedded", openerTabId: null }, "1", undefined, 10_000);
    const uniqueEval = uniqueCdp.calls.find((c) => c.method === "Runtime.evaluate");
    expect(uniqueEval?.params?.uniqueContextId).toBe("doc-unique-42");

    const idOnlyCdp = new EvalCdp();
    idOnlyCdp.contextsOnEnable = [
      {
        id: 77,
        origin: "https://a.example",
        name: "",
        auxData: { isDefault: true, frameId: "main", type: "default" },
      },
    ];
    await evaluateBrowserExpression(makeTarget(idOnlyCdp), { targetKind: "embedded", openerTabId: null }, "1", undefined, 10_000);
    const idEval = idOnlyCdp.calls.find((c) => c.method === "Runtime.evaluate");
    expect(idEval?.params?.contextId).toBe(77);
  });

  it("refuses evaluation without a verified main-world document context and blocks unbound guard calls", async () => {
    for (const [label, setup] of [
      ["missing-context", (cdp: EvalCdp) => { cdp.contextsOnEnable = []; }],
      ["isolated-world-only", (cdp: EvalCdp) => {
        cdp.contextsOnEnable = [{ id: 2, origin: "https://a.example", uniqueId: "iso-2", auxData: { isDefault: false, frameId: "main", type: "isolated" } }];
      }],
      ["different-frame", (cdp: EvalCdp) => {
        cdp.contextsOnEnable = [{ id: 3, origin: "https://a.example", uniqueId: "child-3", auxData: { isDefault: true, frameId: "child-1", type: "default" } }];
      }],
      ["origin-mismatch", (cdp: EvalCdp) => {
        cdp.contextsOnEnable = [{ id: 4, origin: "https://other.example", uniqueId: "other-4", auxData: { isDefault: true, frameId: "main", type: "default" } }];
      }],
      ["destroyed-before-dispatch", (cdp: EvalCdp) => {
        cdp.onSend = (method) => {
          if (method === "Runtime.enable") {
            cdp.events.emit("message", "Runtime.executionContextDestroyed", { executionContextId: 1, executionContextUniqueId: "ctx-default-1" });
          }
        };
      }],
      ["cleared-before-dispatch", (cdp: EvalCdp) => {
        cdp.onSend = (method) => {
          if (method === "Runtime.enable") {
            cdp.events.emit("message", "Runtime.executionContextsCleared", {});
          }
        };
      }],
    ] as const) {
      const cdp = new EvalCdp();
      setup(cdp);
      await expect(
        evaluateBrowserExpression(makeTarget(cdp), { targetKind: "embedded", openerTabId: null }, "document.title", undefined, 10_000),
        label,
      ).rejects.toMatchObject({ code: "eval-context-unavailable" });
      expect(cdp.calls.some((c) => c.method === "Runtime.evaluate"), label).toBe(false);
    }

    const rawCdp = new EvalCdp();
    await expect(
      withGuardedAction(makeTarget(rawCdp), async (guarded) => {
        await guarded.cdp.send("Runtime.evaluate", { expression: "document.title", returnByValue: true });
      }),
    ).rejects.toThrow(BrowserActionError);
    expect(rawCdp.calls.some((c) => c.method === "Runtime.evaluate")).toBe(false);
  });
});
