import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { CdpSession } from "../browser-action-guard.js";
import {
  DOM_SNAPSHOT_SCRIPT,
  DOM_STYLE_BITS,
  captureDomSnapshot,
  domSnapshotToAXNodes,
  type IsolatedDomSnapshot,
} from "../browser-dom-snapshot.js";

describe("isolated DOM snapshot engine", () => {
  it("bounds discarded elements without flattening subtree text or scanning later siblings", () => {
    const style = vi.fn(() => ({}));
    const element = { tagName: "DIV", nodeType: 1, childNodes: [], get innerText(): string { throw new Error("flattened"); } };
    const body = { nodeType: 1, tagName: "BODY", children: Array.from({ length: 2000 }, () => Object.create(element)) };
    const shot = runInNewContext(`(${DOM_SNAPSHOT_SCRIPT})(5)`, { document: { body }, getComputedStyle: style });
    expect(shot.truncated).toBe(true);
    expect(style.mock.calls.length).toBeLessThanOrEqual(20);
  });

  it("packs 32-bit style bitmasks in one pass with WeakMap caching, open shadow roots, and no frame traversal", () => {
    class FakeEl {
      nodeType = 1;
      children: FakeEl[] = [];
      shadowRoot?: { children: FakeEl[] };
      contentDocument?: { body?: FakeEl };
      disabled = false;
      readOnly = false;
      required = false;
      checked = false;
      selected = false;
      value?: string;
      options?: Array<{ value: string; label?: string; textContent?: string; disabled?: boolean }>;
      private attrs: Record<string, string>;
      constructor(
        public tagName: string,
        public textContent: string,
        attrs: Record<string, string> = {},
        public style: Record<string, string> = {},
        public rect = { left: 10, top: 10, right: 100, bottom: 40, width: 90, height: 30 },
      ) {
        this.attrs = attrs;
      }
      hasAttribute(name: string) { return name in this.attrs; }
      getAttribute(name: string) { return this.attrs[name] ?? null; }
      getBoundingClientRect() { return this.rect; }
      get innerText() { return this.textContent; }
    }

    const hiddenDiv = new FakeEl("DIV", "Secret", {}, { display: "none" });
    const shadowButton = new FakeEl("BUTTON", "Shadow Action", {}, { cursor: "pointer" });
    const hostDiv = new FakeEl("DIV", "", { role: "region" });
    hostDiv.shadowRoot = { children: [shadowButton] };

    const iframeInnerBtn = new FakeEl("BUTTON", "Embedded Button");
    const sameOriginIframe = new FakeEl("IFRAME", "");
    sameOriginIframe.contentDocument = { body: Object.assign(new FakeEl("BODY", ""), { children: [iframeInnerBtn] }) };

    const crossOriginIframe = new FakeEl("IFRAME", "");
    Object.defineProperty(crossOriginIframe, "contentDocument", {
      get() { throw new DOMException("Blocked cross-origin access", "SecurityError"); },
    });

    const selectEl = new FakeEl("SELECT", "");
    selectEl.options = [
      { value: "kr", label: "Korea", disabled: false },
      { value: "us", textContent: "United States", disabled: true },
    ];
    const widgetDiv = new FakeEl("DIV", "Menu", {}, { cursor: "pointer", overflowY: "auto" });
    Object.assign(widgetDiv, { scrollHeight: 400, clientHeight: 100 });

    const body = new FakeEl("BODY", "");
    body.children = [hiddenDiv, hostDiv, sameOriginIframe, crossOriginIframe, selectEl, widgetDiv];

    const getComputedStyle = vi.fn((el: FakeEl) => el.style);
    const snapshot = runInNewContext(`(${DOM_SNAPSHOT_SCRIPT})(800)`, {
      document: {
        body,
        documentElement: body,
        activeElement: widgetDiv,
        hasFocus: () => true,
      },
      innerWidth: 1024,
      innerHeight: 768,
      getComputedStyle,
    }) as IsolatedDomSnapshot;

    expect(snapshot.__aveDomSnapshot).toBe(true);
    expect(snapshot.hasFocus).toBe(true);
    expect(snapshot.shadowRootsVisited).toBe(1);
    expect(snapshot.sameOriginFramesVisited).toBe(0);
    expect(snapshot.nodes.some((n) => n.name === "Secret")).toBe(false);
    expect(snapshot.nodes.find((n) => n.name === "Shadow Action")).toMatchObject({ inShadow: true, role: "button" });
    expect(snapshot.nodes.find((n) => n.name === "Embedded Button")).toBeUndefined();
    expect(snapshot.nodes.find((n) => n.tag === "select")?.options).toEqual([
      { value: "kr", label: "Korea", disabled: false },
      { value: "us", label: "United States", disabled: true },
    ]);
    const customWidget = snapshot.nodes.find((n) => n.name === "Menu");
    expect(customWidget).toBeDefined();
    if (!customWidget) throw new Error("Missing customWidget");
    expect((customWidget.bits & DOM_STYLE_BITS.CURSOR_POINTER) !== 0).toBe(true);
    expect((customWidget.bits & DOM_STYLE_BITS.INTERACTIVE) !== 0).toBe(true);
    expect((customWidget.bits & DOM_STYLE_BITS.FOCUSED) !== 0).toBe(true);
    expect((customWidget.bits & DOM_STYLE_BITS.SCROLLABLE) !== 0).toBe(true);
    expect(getComputedStyle).toHaveBeenCalledTimes(8);

    const axNodes = domSnapshotToAXNodes(snapshot, "Isolated Title");
    expect(axNodes[0]).toMatchObject({ nodeId: "dom-root", role: { value: "RootWebArea" }, name: { value: "Isolated Title" } });
    expect(axNodes.every((node) => node.backendDOMNodeId === undefined)).toBe(true);
  });

  it("captures via isolated world CDP session and validates the structured probe signature", async () => {
    const sample: IsolatedDomSnapshot = {
      __aveDomSnapshot: true,
      hasFocus: true,
      shadowRootsVisited: 0,
      sameOriginFramesVisited: 0,
      truncated: false,
      nodes: [{ id: 1, parentId: null, tag: "button", role: "button", name: "Go", bits: DOM_STYLE_BITS.INTERACTIVE, depth: 0, inShadow: false }],
    };
    const calls: string[] = [];
    const cdp: CdpSession = {
      onEvent: () => () => {},
      send: async (method) => {
        calls.push(method);
        if (method === "Page.createIsolatedWorld") return { executionContextId: 19 };
        if (method === "Runtime.callFunctionOn") return { result: { value: sample } };
        return {};
      },
    };
    await expect(captureDomSnapshot(cdp, "main")).resolves.toEqual(sample);
    expect(calls).toEqual(["Page.createIsolatedWorld", "Runtime.callFunctionOn"]);

    const legacyCdp: CdpSession = {
      onEvent: () => () => {},
      send: async (method) => method === "Page.createIsolatedWorld" ? { executionContextId: 19 } : { result: { value: true } },
    };
    await expect(captureDomSnapshot(legacyCdp, "main")).resolves.toBeUndefined();
  });
});
