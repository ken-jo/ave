import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  BrowserActionError,
  DialogOpenError,
  collectSameOriginChildFrames,
  mainDocumentContainsNode,
  sameOriginFrameContainsNode,
  withGuardedAction,
  type ActionTarget,
  type CdpSession,
  type FrameTree,
} from "../browser-action-guard.js";
import {
  BROWSER_ACTION_WORLD,
  PAGE_HAS_FOCUS,
  READ_EDITABLE_TEXT,
  SHADOW_HIT_TEST,
  WAIT_FOR_DOM_SETTLE,
  pageHasFocusParameters,
  readEditableTextParameters,
  shadowHitTestParameters,
  waitForDomSettleParameters,
} from "../browser-action-scripts.js";
import { BrowserDocumentChangedError } from "../browser-tab-registry.js";

function fakeGuardTarget(overrides: Partial<ActionTarget> = {}): { target: ActionTarget; calls: Array<{ method: string; params?: Record<string, unknown> }>; events: EventEmitter } {
  const events = new EventEmitter();
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const cdp: CdpSession = {
    onEvent: (listener) => {
      events.on("message", listener);
      return () => events.removeListener("message", listener);
    },
    send: async (method, params) => {
      calls.push({ method, ...(params ? { params } : {}) });
      switch (method) {
        case "Page.getFrameTree":
          return { frameTree: { frame: { id: "main", loaderId: "loader-1", url: "https://app.example/page" }, childFrames: [] } };
        case "Page.createIsolatedWorld":
          return { executionContextId: 31 };
        case "DOM.resolveNode":
          return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
        case "Page.getLayoutMetrics":
          return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } };
        case "DOM.getNodeForLocation":
          return { frameId: "main", backendNodeId: 11 };
        case "DOM.describeNode":
          return { node: { nodeName: "DIV", backendNodeId: 11 } };
        case "DOM.getDocument":
          return {
            root: {
              nodeName: "#document",
              children: [
                { nodeName: "DIV", backendNodeId: 10, shadowRoots: [{ nodeName: "#shadow-root", children: [{ nodeName: "DIV", backendNodeId: 11 }] }] },
                { nodeName: "IFRAME", backendNodeId: 20, children: [{ nodeName: "BUTTON", backendNodeId: 21 }] },
              ],
            },
          };
        case "Runtime.callFunctionOn":
          return { result: { value: { ok: true } } };
        default:
          return {};
      }
    },
  };
  const target: ActionTarget = {
    tabId: "tab-1",
    url: () => "https://app.example/page",
    title: () => "Page",
    cdp,
    injectInput: (run) => run(),
    press: (run) => run(),
    pointerInput: (run) => run(),
    wheelInput: (run) => run(),
    releaseFocus: () => {},
    focusPage: async () => {},
    signal: new AbortController().signal,
    ...overrides,
  };
  return { target, calls, events };
}

describe("browser-action-guard", () => {
  it("keeps mainDocumentContainsNode confined to main document and open shadow roots", () => {
    const root = {
      nodeName: "#document",
      children: [
        {
          nodeName: "MAIN",
          backendNodeId: 10,
          shadowRoots: [{ nodeName: "#shadow-root", children: [{ nodeName: "BUTTON", backendNodeId: 11 }] }],
        },
        {
          nodeName: "IFRAME",
          backendNodeId: 20,
          children: [{ nodeName: "BUTTON", backendNodeId: 21 }],
          shadowRoots: [{ nodeName: "#shadow-root", children: [{ nodeName: "BUTTON", backendNodeId: 22 }] }],
        },
      ],
    };
    expect(mainDocumentContainsNode(root, 10)).toBe(true);
    expect(mainDocumentContainsNode(root, 11)).toBe(true);
    expect(mainDocumentContainsNode(root, 20)).toBe(false);
    expect(mainDocumentContainsNode(root, 21)).toBe(false);
    expect(mainDocumentContainsNode(root, 22)).toBe(false);
  });

  it("permits host-fixed world probes and zero-arg node probes inside withGuardedAction while rejecting unapproved scripts", async () => {
    const { target, calls } = fakeGuardTarget();
    await withGuardedAction(target, async (guarded) => {
      guarded.expectNode(11);
      await guarded.cdp.send("Page.createIsolatedWorld", { frameId: guarded.initialFrameId, worldName: BROWSER_ACTION_WORLD });
      await guarded.cdp.send("Runtime.callFunctionOn", pageHasFocusParameters(31));
      await guarded.cdp.send("Runtime.callFunctionOn", shadowHitTestParameters(31, 12, 34));
      await guarded.cdp.send("Runtime.callFunctionOn", waitForDomSettleParameters(31, 200));
      await guarded.cdp.send("DOM.resolveNode", { backendNodeId: 11, executionContextId: 31 });
      await guarded.cdp.send("Runtime.callFunctionOn", readEditableTextParameters("obj-11"));
    });
    expect(calls.filter((c) => c.method === "Runtime.callFunctionOn")).toHaveLength(4);

    for (const [label, params] of [
      ["arbitrary world function", { executionContextId: 31, functionDeclaration: "function() { return document.cookie; }", arguments: [], returnByValue: true }],
      ["wrong executionContextId", { executionContextId: 99, functionDeclaration: PAGE_HAS_FOCUS, arguments: [], returnByValue: true }],
      ["extra argument on zero-arg world probe", { executionContextId: 31, functionDeclaration: PAGE_HAS_FOCUS, arguments: [{ value: "x" }], returnByValue: true }],
      ["missing awaitPromise on settle", { executionContextId: 31, functionDeclaration: WAIT_FOR_DOM_SETTLE, arguments: [{ value: 100 }], returnByValue: true }],
      ["non-number arg on shadow hit test", { executionContextId: 31, functionDeclaration: SHADOW_HIT_TEST, arguments: [{ value: "10" }, { value: 20 }], returnByValue: true }],
      ["non-zero args on READ_EDITABLE_TEXT", { objectId: "obj-11", functionDeclaration: READ_EDITABLE_TEXT, arguments: [{ value: "extra" }], returnByValue: true }],
    ] as const) {
      const { target: badTarget, calls: badCalls } = fakeGuardTarget();
      await expect(withGuardedAction(badTarget, async (guarded) => {
        guarded.expectNode(11);
        await guarded.cdp.send("Page.createIsolatedWorld", { frameId: guarded.initialFrameId, worldName: BROWSER_ACTION_WORLD });
        await guarded.cdp.send("DOM.resolveNode", { backendNodeId: 11, executionContextId: 31 });
        await guarded.cdp.send("Runtime.callFunctionOn", params);
      }), label).rejects.toMatchObject({ code: "wrong-input-target" });
      expect(badCalls.some((c) => c.method === "Runtime.callFunctionOn"), label).toBe(false);
    }
  });

  it("unwinds cleanly on completed post-input navigation and rejects invalid DialogOpenError codes cleanly", async () => {
    const controller = new AbortController();
    let url = "https://app.example/start";
    const { target } = fakeGuardTarget({
      url: () => url,
      signal: controller.signal,
      navigationOutcome: () => true,
    });
    await expect(withGuardedAction(target, async (guarded) => {
      guarded.expectNode(11);
      await guarded.cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 10, y: 10, id: 1 }] });
      await guarded.finishWithInput(async () => {
        await guarded.cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        url = "https://app.example/next";
        controller.abort(new BrowserDocumentChangedError());
        throw new BrowserActionError("document-changed", "navigated", true);
      });
    })).resolves.toBeUndefined();

    const dialogErr = new DialogOpenError("beforeunload", "Leave page?");
    expect(dialogErr.code).toBe("dialog-open");
    expect(dialogErr.effectCommitted).toBe(true);
  });

  it("collects only contiguous same-origin child frames, checks their open shadow DOM, and keeps uploads main-document only", async () => {
    const tree: FrameTree = {
      frame: { id: "main", loaderId: "loader-main", url: "https://app.example/page" },
      childFrames: [
        {
          frame: { id: "child-same", loaderId: "loader-same", url: "https://app.example/embed", securityOrigin: "https://app.example" },
          childFrames: [
            { frame: { id: "grandchild-same", loaderId: "loader-gc", url: "https://app.example/deep", securityOrigin: "https://app.example" } },
            { frame: { id: "grandchild-blank", loaderId: "loader-blank", url: "about:blank" } },
            {
              frame: { id: "grandchild-sandbox-opaque", loaderId: "loader-sb", url: "https://app.example/sandboxed", securityOrigin: "null" },
              childFrames: [{ frame: { id: "nested-inside-opaque", loaderId: "loader-nested", url: "https://app.example/nested" } }],
            },
          ],
        },
        {
          frame: { id: "child-cross", loaderId: "loader-cross", url: "https://other.example/ad" },
          childFrames: [
            { frame: { id: "sandwich-same", loaderId: "loader-sandwich", url: "https://app.example/sneaky" } },
          ],
        },
      ],
    };

    const collected = collectSameOriginChildFrames(tree, "https://app.example:443");
    expect([...collected.entries()]).toEqual([
      ["child-same", "loader-same"],
      ["grandchild-same", "loader-gc"],
    ]);
    expect(collected.has("sandwich-same")).toBe(false);

    const domRoot = {
      nodeName: "#document",
      children: [
        {
          nodeName: "IFRAME",
          frameId: "child-same",
          contentDocument: {
            nodeName: "#document",
            documentURL: "https://app.example/embed",
            children: [
              {
                nodeName: "DIV",
                backendNodeId: 100,
                shadowRoots: [{ nodeName: "#shadow-root", children: [{ nodeName: "BUTTON", backendNodeId: 101 }] }],
              },
            ],
          },
        },
        {
          nodeName: "IFRAME",
          frameId: "child-cross",
          contentDocument: {
            nodeName: "#document",
            documentURL: "https://other.example/ad",
            children: [{ nodeName: "BUTTON", backendNodeId: 201 }],
          },
        },
      ],
    };

    const allowedIds = new Set(collected.keys());
    expect(sameOriginFrameContainsNode(domRoot, "child-same", 101, allowedIds)).toBe(true);
    expect(sameOriginFrameContainsNode(domRoot, "child-cross", 201, allowedIds)).toBe(false);

    let childLoader = "loader-same";
    const base = fakeGuardTarget();
    const childTarget: ActionTarget = {
      ...base.target,
      cdp: {
        onEvent: base.target.cdp.onEvent,
        send: async (method, params) => {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: { id: "main", loaderId: "loader-1", url: "https://app.example/page" },
                childFrames: [{ frame: { id: "child-same", loaderId: childLoader, url: "https://app.example/embed", securityOrigin: "https://app.example" } }],
              },
            };
          }
          if (method === "DOM.getDocument") return { root: domRoot };
          if (method === "DOM.getNodeForLocation") return { frameId: "child-same", backendNodeId: 101 };
          if (method === "DOM.describeNode") {
            return {
              node: params?.backendNodeId === 101
                ? { nodeName: "BUTTON", backendNodeId: 101 }
                : { nodeName: "INPUT", backendNodeId: 102, attributes: ["type", "file"] },
            };
          }
          return base.target.cdp.send(method, params);
        },
      },
    };

    await expect(withGuardedAction(childTarget, async (guarded) => {
      guarded.expectNode(101, "child-same");
      await guarded.cdp.send("Page.createIsolatedWorld", { frameId: "child-same", worldName: BROWSER_ACTION_WORLD });
      await guarded.cdp.send("DOM.resolveNode", { backendNodeId: 101, executionContextId: 31 });
      await guarded.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10, button: "right", buttons: 2, clickCount: 1 });
    })).resolves.toBeUndefined();

    // Child-frame file upload remains forbidden even in same-origin child frames.
    await expect(withGuardedAction(childTarget, async (guarded) => {
      guarded.expectNode(102, "child-same");
      await guarded.cdp.send("DOM.setFileInputFiles", { backendNodeId: 102, files: ["/tmp/a.txt"] });
    })).rejects.toMatchObject({ code: "wrong-input-target" });

    // Mutating child frame loaderId between expectNode and effect invalidates the lease.
    await expect(withGuardedAction(childTarget, async (guarded) => {
      guarded.expectNode(101, "child-same");
      childLoader = "loader-same-reloaded";
      await guarded.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10, button: "left", buttons: 1, clickCount: 1 });
    })).rejects.toMatchObject({ code: "document-changed" });
  });
});
