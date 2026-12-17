import { BROWSER_ACTION_WORLD } from "./browser-select-script.js";
import type { CdpSession } from "./browser-action-guard.js";
import type { AXNode } from "./browser-snapshot.js";

/** 32-bit style and state flags packed during the single-pass isolated DOM walk. */
export const DOM_STYLE_BITS = {
  DISPLAY_NONE: 1 << 0,
  VISIBILITY_HIDDEN: 1 << 1,
  OPACITY_ZERO: 1 << 2,
  POINTER_NONE: 1 << 3,
  CURSOR_POINTER: 1 << 4,
  SCROLLABLE: 1 << 5,
  INTERACTIVE: 1 << 6,
  DISABLED: 1 << 7,
  READONLY: 1 << 8,
  REQUIRED: 1 << 9,
  CHECKED: 1 << 10,
  EXPANDED: 1 << 11,
  SELECTED: 1 << 12,
  FOCUSED: 1 << 13,
  IN_VIEWPORT: 1 << 14,
  FIXED_OR_STICKY: 1 << 15,
} as const;

interface DomSnapshotNode {
  readonly id: number;
  readonly parentId: number | null;
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly bits: number;
  readonly depth: number;
  readonly inShadow: boolean;
  readonly options?: readonly { readonly value: string; readonly label: string; readonly disabled: boolean }[];
}

export interface IsolatedDomSnapshot {
  readonly __aveDomSnapshot: true;
  readonly hasFocus: boolean;
  readonly shadowRootsVisited: number;
  readonly sameOriginFramesVisited: number;
  readonly truncated: boolean;
  readonly nodes: readonly DomSnapshotNode[];
}

/**
 * Host-fixed isolated-world DOM snapshot collector.
 * Performs one depth-first DOM pass (piercing open shadow roots and same-origin iframes)
 * with WeakMap style caching and 32-bit style/state bitmasks; never interpolates page data.
 */
export const DOM_SNAPSHOT_SCRIPT = `function(maxNodes) {
  const cap = typeof maxNodes === "number" && Number.isFinite(maxNodes) && maxNodes > 0 ? Math.min(Math.floor(maxNodes), 2000) : 800;
  const root = document.body || document.documentElement;
  if (!root) {
    return { __aveDomSnapshot: true, hasFocus: typeof document.hasFocus === "function" ? Boolean(document.hasFocus()) : false, shadowRootsVisited: 0, sameOriginFramesVisited: 0, truncated: false, nodes: [] };
  }
  const styleCache = new WeakMap();
  const readBits = (el) => {
    if (styleCache.has(el)) return styleCache.get(el);
    let bits = 0;
    try {
      const st = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
      if (st) {
        if (st.display === "none") bits |= 1 << 0;
        if (st.visibility === "hidden" || st.visibility === "collapse") bits |= 1 << 1;
        if (st.opacity === "0") bits |= 1 << 2;
        if (st.pointerEvents === "none") bits |= 1 << 3;
        if (st.cursor === "pointer") bits |= 1 << 4;
        if (st.position === "fixed" || st.position === "sticky") bits |= 1 << 15;
        if ((st.overflowY === "auto" || st.overflowY === "scroll" || st.overflowX === "auto" || st.overflowX === "scroll") && ((el.scrollHeight || 0) > (el.clientHeight || 0) || (el.scrollWidth || 0) > (el.clientWidth || 0))) bits |= 1 << 5;
      }
      if (typeof el.getBoundingClientRect === "function") {
        const r = el.getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0 && r.bottom >= 0 && r.right >= 0 && r.top <= (innerHeight || 0) && r.left <= (innerWidth || 0)) bits |= 1 << 14;
      }
    } catch {}
    if (el.disabled === true || (typeof el.getAttribute === "function" && el.getAttribute("aria-disabled") === "true")) bits |= 1 << 7;
    if (el.readOnly === true || (typeof el.getAttribute === "function" && el.getAttribute("aria-readonly") === "true")) bits |= 1 << 8;
    if (el.required === true || (typeof el.getAttribute === "function" && el.getAttribute("aria-required") === "true")) bits |= 1 << 9;
    if (el.checked === true || (typeof el.getAttribute === "function" && el.getAttribute("aria-checked") === "true")) bits |= 1 << 10;
    if (typeof el.getAttribute === "function" && el.getAttribute("aria-expanded") === "true") bits |= 1 << 11;
    if (el.selected === true || (typeof el.getAttribute === "function" && el.getAttribute("aria-selected") === "true")) bits |= 1 << 12;
    if (document.activeElement === el) bits |= 1 << 13;
    const tag = String(el.tagName || "").toLowerCase();
    const roleAttr = typeof el.getAttribute === "function" ? (el.getAttribute("role") || "").trim().toLowerCase() : "";
    const interactiveTag = tag === "button" || tag === "a" || tag === "input" || tag === "select" || tag === "textarea" || tag === "summary";
    const interactiveRole = roleAttr === "button" || roleAttr === "link" || roleAttr === "textbox" || roleAttr === "searchbox" || roleAttr === "checkbox" || roleAttr === "radio" || roleAttr === "combobox" || roleAttr === "menuitem" || roleAttr === "tab" || roleAttr === "switch";
    if (interactiveTag || interactiveRole || (bits & (1 << 4)) !== 0 || (typeof el.getAttribute === "function" && el.hasAttribute("tabindex") && el.getAttribute("tabindex") !== "-1")) bits |= 1 << 6;
    styleCache.set(el, bits);
    return bits;
  };
  const roleOf = (el, bits) => {
    const attr = typeof el.getAttribute === "function" ? (el.getAttribute("role") || "").trim() : "";
    if (attr) return attr;
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "a") return typeof el.getAttribute === "function" && el.hasAttribute("href") ? "link" : "generic";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const t = (typeof el.type === "string" ? el.type : "").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "submit" || t === "button" || t === "reset") return "button";
      if (t === "search") return "searchbox";
      return "textbox";
    }
    if (/^h[1-6]$/.test(tag)) return "heading";
    if ((bits & (1 << 4)) !== 0) return "button";
    return "generic";
  };
  const clean = (s) => String(s || "").slice(0, 512).replace(/\\s+/g, " ").trim().slice(0, 200);
  const nameOf = (el, sensitive) => {
    if (typeof el.getAttribute === "function") {
      const aria = el.getAttribute("aria-label");
      if (aria && clean(aria)) return clean(aria);
      const ph = el.getAttribute("placeholder");
      if (ph && clean(ph)) return clean(ph);
      const alt = el.getAttribute("alt");
      if (alt && clean(alt)) return clean(alt);
      const title = el.getAttribute("title");
      if (title && clean(title)) return clean(title);
    }
    // Do not ask the engine to flatten or lay out the entire subtree.
    if (sensitive) return "";
    if (!el.childNodes) return clean(el.textContent);
    let text = "";
    for (let i = 0; i < 16 && i < el.childNodes.length && text.length < 200; i++) {
      const child = el.childNodes[i];
      if (child.nodeType === 3) text += child.substringData(0, 200);
    }
    return clean(text);
  };
  const nodes = [];
  let nextId = 1;
  let shadowRootsVisited = 0;
  let sameOriginFramesVisited = 0;
  let truncated = false;
  let remaining = cap * 4;
  const childrenOf = (children, parent, depth, shadow, nesting) => {
    for (let i = 0; i < children.length; i++) {
      if (nodes.length >= cap || remaining <= 0) { truncated = true; break; }
      walk(children[i], parent, depth, shadow, nesting + 1);
    }
  };
  const walk = (el, parentId, depth, inShadow, nesting) => {
    if (--remaining < 0 || nesting > 128) { truncated = true; return; }
    if (!el || el.nodeType !== 1) return;
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return;
    const bits = readBits(el);
    if ((bits & ((1 << 0) | (1 << 1))) !== 0) return;
    const id = nextId++;
    const role = roleOf(el, bits);
    const type = String(el.type || el.getAttribute?.("type") || "").trim().toLowerCase();
    const tokens = String(el.getAttribute?.("autocomplete") || el.autocomplete || "").toLowerCase().split(/\\s+/);
    const sensitive = type === "password" || tokens.some(t => t.endsWith("password") || t.startsWith("cc-") || t === "one-time-code");
    const name = nameOf(el, sensitive);
    const value = !sensitive && tag !== "select" ? el.value : undefined;
    const entry = {
      id,
      parentId,
      tag,
      role,
      name,
      bits,
      depth,
      inShadow,
      ...(typeof value === "string" && value.length > 0 ? { value: clean(value) } : {}),
      ...(!sensitive && tag === "select" && el.options ? {
        options: Array.prototype.slice.call(el.options, 0, 50).map((o) => ({ value: clean(o.value), label: clean(o.label || o.textContent), disabled: Boolean(o.disabled) })),
      } : {}),
    };
    const keep = role !== "generic" || name.length > 0 || (bits & (1 << 6)) !== 0;
    if (keep) nodes.push(entry);
    if (sensitive) return;
    const nextParent = keep ? id : parentId;
    const nextDepth = keep ? depth + 1 : depth;
    if (el.shadowRoot && el.shadowRoot.children) {
      shadowRootsVisited += 1;
      childrenOf(el.shadowRoot.children, nextParent, nextDepth, true, nesting);
    }
    if (tag === "iframe") {
      try {
        const frameDoc = el.contentDocument;
        if (frameDoc && frameDoc.body) {
          sameOriginFramesVisited += 1;
          childrenOf(frameDoc.body.children, nextParent, nextDepth, inShadow, nesting);
        }
      } catch {}
      return;
    }
    if (el.children) {
      childrenOf(el.children, nextParent, nextDepth, inShadow, nesting);
    }
  };
  walk(root, null, 0, false, 0);
  return {
    __aveDomSnapshot: true,
    hasFocus: typeof document.hasFocus === "function" ? Boolean(document.hasFocus()) : false,
    shadowRootsVisited,
    sameOriginFramesVisited,
    truncated,
    nodes,
  };
}`;

function domSnapshotParameters(executionContextId: number, maxNodes: number): Record<string, unknown> {
  return { executionContextId, functionDeclaration: DOM_SNAPSHOT_SCRIPT, arguments: [{ value: maxNodes }], returnByValue: true };
}

function isIsolatedDomSnapshot(value: unknown): value is IsolatedDomSnapshot {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (value as Record<string, unknown>).__aveDomSnapshot === true
    && Array.isArray((value as Record<string, unknown>).nodes);
}

/** Captures a fallback DOM snapshot inside the host-fixed isolated action world. */
export async function captureDomSnapshot(
  cdp: CdpSession,
  frameId: string,
  maxNodes = 800,
): Promise<IsolatedDomSnapshot | undefined> {
  const ctx = await cdp.send("Page.createIsolatedWorld", {
    frameId,
    worldName: BROWSER_ACTION_WORLD,
  }) as { executionContextId?: number };
  if (typeof ctx.executionContextId !== "number" || !Number.isInteger(ctx.executionContextId)) {
    return undefined;
  }
  const result = await cdp.send("Runtime.callFunctionOn", domSnapshotParameters(ctx.executionContextId, maxNodes)) as {
    result?: { value?: unknown };
    exceptionDetails?: unknown;
  };
  if (result.exceptionDetails || !isIsolatedDomSnapshot(result.result?.value)) return undefined;
  return result.result.value;
}

/** Adapts isolated DOM snapshot nodes into read-only AXNode items without minting synthetic backendNodeIds. */
export function domSnapshotToAXNodes(snapshot: IsolatedDomSnapshot, pageTitle = ""): AXNode[] {
  const childrenByParent = new Map<number, string[]>();
  const keptIds = new Set<number>(snapshot.nodes.map((node) => node.id));
  for (const node of snapshot.nodes) {
    if (node.parentId !== null && keptIds.has(node.parentId)) {
      const list = childrenByParent.get(node.parentId) ?? [];
      list.push(`dom-${node.id}`);
      childrenByParent.set(node.parentId, list);
    }
  }
  const rootChildren: string[] = [];
  for (const node of snapshot.nodes) {
    if (node.parentId === null || !keptIds.has(node.parentId)) rootChildren.push(`dom-${node.id}`);
  }
  const axNodes: AXNode[] = [{
    nodeId: "dom-root",
    role: { value: "RootWebArea" },
    name: { value: pageTitle },
    properties: snapshot.hasFocus ? [{ name: "focused", value: { value: true } }] : [],
    childIds: rootChildren,
  }];
  for (const node of snapshot.nodes) {
    const parentNodeId = node.parentId !== null && keptIds.has(node.parentId) ? `dom-${node.parentId}` : "dom-root";
    const properties: { name: string; value: { value: unknown } }[] = [];
    if ((node.bits & DOM_STYLE_BITS.DISABLED) !== 0) properties.push({ name: "disabled", value: { value: true } });
    if ((node.bits & DOM_STYLE_BITS.READONLY) !== 0) properties.push({ name: "readonly", value: { value: true } });
    if ((node.bits & DOM_STYLE_BITS.REQUIRED) !== 0) properties.push({ name: "required", value: { value: true } });
    if ((node.bits & DOM_STYLE_BITS.CHECKED) !== 0) properties.push({ name: "checked", value: { value: true } });
    if ((node.bits & DOM_STYLE_BITS.EXPANDED) !== 0) properties.push({ name: "expanded", value: { value: true } });
    if ((node.bits & DOM_STYLE_BITS.SELECTED) !== 0) properties.push({ name: "selected", value: { value: true } });
    axNodes.push({
      nodeId: `dom-${node.id}`,
      parentId: parentNodeId,
      role: { value: node.role === "generic" ? "StaticText" : node.role },
      name: { value: node.name },
      ...(node.value !== undefined ? { value: { value: node.value } } : {}),
      properties,
      childIds: childrenByParent.get(node.id) ?? [],
    });
  }
  return axNodes;
}
