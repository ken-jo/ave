// Refs persist for the same DOM node within a control interval. The fingerprint allows re-render recovery while
// detecting stale or repurposed nodes.

import { BROWSER_OUTPUT_MAX_CHARS, BROWSER_PAGE_STRING_MAX_CHARS } from "../../shared/browser-tools.js";

interface AXValue {
  readonly type?: string;
  readonly value?: unknown;
}

interface AXProperty {
  readonly name: string;
  readonly value: AXValue;
}

// The fields of a CDP `Accessibility.AXNode` this module reads.
export interface AXNode {
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly role?: AXValue;
  readonly name?: AXValue;
  readonly value?: AXValue;
  readonly description?: AXValue;
  readonly properties?: readonly AXProperty[];
  readonly childIds?: readonly string[];
  readonly parentId?: string;
  readonly backendDOMNodeId?: number;
}

// Roles a person acts on: they get refs, and they are what `interactive` keeps.
const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "switch",
  "slider",
  "spinbutton",
  "treeitem",
]);

// Wrapper roles that add nothing to the outline when they carry no name.
const TRANSPARENT_ROLES: ReadonlySet<string> = new Set([
  "generic",
  "none",
  "presentation",
  "group",
  "LineBreak",
]);

// Properties worth showing next to a role.
const SHOWN_PROPERTIES: ReadonlySet<string> = new Set([
  "level",
  "checked",
  "pressed",
  "expanded",
  "selected",
  "disabled",
  "required",
  "readonly",
  "invalid",
]);

// Snapshot character ceiling, shared with the result fence.
export const SNAPSHOT_MAX_CHARS = BROWSER_OUTPUT_MAX_CHARS;

export interface RefTarget {
  readonly ref: string;
  readonly tabId: string;
  // The page (URL without fragment) the ref was minted on.
  readonly pageUrl: string;
  readonly loaderId?: string;
  readonly documentId?: number;
  readonly handbackGeneration?: number;
  backendNodeId: number;
  readonly role: string;
  readonly name: string;
}

export interface BrowserSelectOption { readonly value: string; readonly label: string; readonly disabled: boolean }

interface TabRefState {
  pageUrl: string;
  loaderId?: string;
  documentId?: number;
  handbackGeneration?: number;
  readonly byNode: Map<number, string>;
  // The last snapshot's lines per conversation and mode, for `delta`.
  readonly lastLines: Map<string, readonly string[]>;
}

export function pageKey(url: string): string {
  const hash = url.indexOf("#");
  return hash < 0 ? url : url.slice(0, hash);
}

function text(value: AXValue | undefined): string {
  const raw = value?.value;
  if (typeof raw === "string") return raw.replace(/\s+/g, " ").trim();
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return "";
}

function quote(value: string): string {
  return JSON.stringify(value.length > BROWSER_PAGE_STRING_MAX_CHARS ? `${value.slice(0, BROWSER_PAGE_STRING_MAX_CHARS - 1)}…` : value);
}

// The refs of every tab: minted here, resolved by the action tools. One instance per process (see {@link browserRefs}); tests make their own.
export class BrowserRefTable {
  private nextRef = 1;
  private readonly refs = new Map<string, RefTarget>();
  private readonly tabs = new Map<string, TabRefState>();

  private tabState(tabId: string, pageUrl: string, loaderId?: string, documentId?: number, handbackGeneration?: number): TabRefState {
    let state = this.tabs.get(tabId);
    if (!state || state.pageUrl !== pageUrl || state.loaderId !== loaderId || state.documentId !== documentId || state.handbackGeneration !== handbackGeneration) {
      // Retain old ref entries so lookup can report them as stale.
      state = { pageUrl, loaderId, documentId, handbackGeneration, byNode: new Map(), lastLines: new Map() };
      this.tabs.set(tabId, state);
    }
    return state;
  }

  private refFor(state: TabRefState, tabId: string, node: AXNode, role: string, name: string): string | undefined {
    const backendNodeId = node.backendDOMNodeId;
    if (backendNodeId === undefined) return undefined;
    const existing = state.byNode.get(backendNodeId);
    if (existing) {
      const target = this.refs.get(existing);
      if (target && target.role === role && target.name === name) return existing;
    }
    const ref = `e${this.nextRef++}`;
    state.byNode.set(backendNodeId, ref);
    this.refs.set(ref, { ref, tabId, pageUrl: state.pageUrl, loaderId: state.loaderId, documentId: state.documentId,
      handbackGeneration: state.handbackGeneration, backendNodeId, role, name });
    return ref;
  }

  // Render a snapshot of `nodes` (one tab, one page). `interactive` keeps only the elements a person acts on, as a flat list. `delta` returns only the
  // lines added or removed since this conversation's previous snapshot of the tab in the same mode.
  render(
    tabId: string,
    pageUrl: string,
    nodes: readonly AXNode[],
    options: { interactive?: boolean; delta?: boolean; maxChars?: number; conversationId?: string; iframeOrigins?: readonly string[]; loaderId?: string; documentId?: number; handbackGeneration?: number; nativeSelectOptions?: ReadonlyMap<number, readonly BrowserSelectOption[]> } = {},
  ): { text: string; truncated: boolean; refCount: number; delta: boolean } {
    const state = this.tabState(tabId, pageKey(pageUrl), options.loaderId, options.documentId, options.handbackGeneration);
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const root = nodes.find((node) => node.parentId === undefined || !byId.has(node.parentId));
    const lines: string[] = [];
    const seenRefs = new Set<string>();
    const interactive = options.interactive === true;
    const visit = (node: AXNode, depth: number, visited: Set<string>): void => {
      if (visited.has(node.nodeId)) return;
      visited.add(node.nodeId);
      const role = text(node.role);
      if (role.toLowerCase() === "iframe" || (role === "RootWebArea" && node !== root)) return;
      const name = text(node.name);
      // InlineTextBox only repeats its StaticText parent's text, line by line.
      const shown = !node.ignored && role !== "" && role !== "InlineTextBox" && !(TRANSPARENT_ROLES.has(role) && name === "")
        && !(role === "StaticText" && name === "");
      let childDepth = depth;
      if (shown) {
        const acts = INTERACTIVE_ROLES.has(role);
        if (!interactive || acts) {
          const ref = acts ? this.refFor(state, tabId, node, role, name) : undefined;
          if (ref) seenRefs.add(ref);
          lines.push(formatLine(interactive ? 0 : depth, role, name, node, ref, node.backendDOMNodeId === undefined ? undefined : options.nativeSelectOptions?.get(node.backendDOMNodeId)));
          childDepth = interactive ? depth : depth + 1;
        }
      }
      for (const childId of node.childIds ?? []) {
        const child = byId.get(childId);
        if (child) visit(child, childDepth, visited);
      }
    };
    if (root) visit(root, 0, new Set());
    for (const origin of options.iframeOrigins ?? []) lines.push(`- iframe ${quote(origin)} [contents omitted; no refs]`);

    const baselineKey = `${interactive ? "interactive" : "full"}:${options.conversationId ?? ""}`;
    const previous = state.lastLines.get(baselineKey);
    state.lastLines.set(baselineKey, lines);
    let body = lines;
    let isDelta = false;
    if (options.delta === true && previous !== undefined) {
      isDelta = true;
      const countLines = (entries: readonly string[]): Map<string, number> => {
        const counts = new Map<string, number>();
        for (const entry of entries) counts.set(entry, (counts.get(entry) ?? 0) + 1);
        return counts;
      };
      const beforeCounts = countLines(previous);
      const afterCounts = countLines(lines);
      const removedRemaining = new Map<string, number>();
      for (const [line, before] of beforeCounts) {
        const diff = before - (afterCounts.get(line) ?? 0);
        if (diff > 0) removedRemaining.set(line, diff);
      }
      const addedRemaining = new Map<string, number>();
      for (const [line, after] of afterCounts) {
        const diff = after - (beforeCounts.get(line) ?? 0);
        if (diff > 0) addedRemaining.set(line, diff);
      }
      const removed: string[] = [];
      for (const line of previous) {
        const left = removedRemaining.get(line) ?? 0;
        if (left > 0) { removedRemaining.set(line, left - 1); removed.push(`- ${line.trimStart()}`); }
      }
      const added: string[] = [];
      for (const line of lines) {
        const left = addedRemaining.get(line) ?? 0;
        if (left > 0) { addedRemaining.set(line, left - 1); added.push(`+ ${line.trimStart()}`); }
      }
      body = [...removed, ...added];
      if (body.length === 0) body = ["(no changes since the previous snapshot)"];
    }
    const capped = capLines(body, options.maxChars ?? SNAPSHOT_MAX_CHARS);
    return { text: capped.text, truncated: capped.truncated, refCount: seenRefs.size, delta: isDelta };
  }

  get(ref: string): RefTarget | undefined {
    return this.refs.get(ref);
  }

  /** Lists live refs currently bound to `tabId` and the matching document. */
  listForTab(tabId: string, pageUrl: string, documentId?: number): readonly RefTarget[] {
    const key = pageKey(pageUrl);
    const entries: RefTarget[] = [];
    for (const target of this.refs.values()) {
      if (target.tabId !== tabId || target.pageUrl !== key) continue;
      if (documentId !== undefined && target.documentId !== undefined && target.documentId !== documentId) continue;
      entries.push(target);
    }
    return entries;
  }

  // The page re-rendered the ref's element as a new node: point the ref at it.
  rebind(ref: string, backendNodeId: number): void {
    const target = this.refs.get(ref);
    if (!target) return;
    const state = this.tabs.get(target.tabId);
    if (state && state.pageUrl === target.pageUrl && state.handbackGeneration === target.handbackGeneration) {
      state.byNode.delete(target.backendNodeId);
      state.byNode.set(backendNodeId, ref);
    }
    target.backendNodeId = backendNodeId;
  }

  // Forget a closed tab's refs.
  dropTab(tabId: string): void {
    this.tabs.delete(tabId);
    for (const [ref, target] of this.refs) if (target.tabId === tabId) this.refs.delete(ref);
  }
}

function formatLine(depth: number, role: string, name: string, node: AXNode, ref: string | undefined, options?: readonly BrowserSelectOption[]): string {
  const parts = [`${"  ".repeat(depth)}- ${role}`];
  if (name) parts.push(quote(name));
  for (const property of node.properties ?? []) {
    if (!SHOWN_PROPERTIES.has(property.name)) continue;
    const value = property.value?.value;
    if (value === false || value === undefined || value === null || value === "false") continue;
    parts.push(value === true || value === "true" ? `[${property.name}]` : `[${property.name}=${String(value)}]`);
  }
  if (ref) parts.push(`[ref=${ref}]`);
  // Keep machine values valid JSON without letting page strings forge the surrounding trust fence.
  if (options) parts.push(`options=${JSON.stringify(options).replace(/</g, "\\u003c")}`);
  const value = text(node.value);
  return value && value !== name ? `${parts.join(" ")}: ${quote(value)}` : parts.join(" ");
}

// Cut at a line boundary under `maxChars`, saying how much was left out.
function capLines(lines: readonly string[], maxChars: number): { text: string; truncated: boolean } {
  const kept: string[] = [];
  let used = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (used + line.length + 1 > maxChars) {
      kept.push(`[truncated: ${lines.length - index} more lines over the ${maxChars}-character limit; use interactive:true or delta:true]`);
      return { text: kept.join("\n"), truncated: true };
    }
    kept.push(line);
    used += line.length + 1;
  }
  return { text: kept.join("\n"), truncated: false };
}

// Find the single node with this role and name (the re-render fingerprint), else undefined.
export function findByFingerprint(nodes: readonly AXNode[], role: string, name: string): number | undefined {
  const matches = nodes.filter((node) =>
    !node.ignored && node.backendDOMNodeId !== undefined && text(node.role) === role && text(node.name) === name);
  return matches.length === 1 ? matches[0]!.backendDOMNodeId : undefined;
}

// Role and name of one node, for checking a ref still points at what it named.
export function roleAndName(node: AXNode | undefined): { role: string; name: string } | undefined {
  return node ? { role: text(node.role), name: text(node.name) } : undefined;
}

export const browserRefs = new BrowserRefTable();
