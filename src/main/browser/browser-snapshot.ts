// Refs persist for the same DOM node within a control interval. The fingerprint allows re-render recovery while
// detecting stale or repurposed nodes.

import { BROWSER_OUTPUT_MAX_CHARS, BROWSER_PAGE_STRING_MAX_CHARS, browserOrigin } from "../../shared/browser-tools.js";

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

// The protocol also includes computed name sources, related node lists and
// other nested records. Retain only the scalar data used by the outline.
export function projectSnapshotNode(raw: AXNode, remainingEdges: number): { node: AXNode; chars: number; truncated: boolean } {
  let chars = raw.nodeId.length + (raw.parentId?.length ?? 0);
  const scalar = (field: AXValue | undefined): AXValue => {
    const value = field?.value;
    if (typeof value === "string") chars += value.length;
    return typeof value === "string" || typeof value === "boolean" || typeof value === "number" ? { value } : {};
  };
  const properties: AXProperty[] = [];
  const seen = new Set<string>();
  const propertyLimit = 64;
  for (let i = 0; i < Math.min(propertyLimit, raw.properties?.length ?? 0); i++) {
    const prop = raw.properties?.[i];
    if (!prop || !SHOWN_PROPERTIES.has(prop.name) || seen.has(prop.name)) continue;
    seen.add(prop.name);
    const value = scalar(prop.value);
    if (value.value !== undefined) properties.push({ name: prop.name, value });
  }
  const childIds = raw.childIds?.slice(0, remainingEdges) ?? [];
  for (const id of childIds) chars += id.length;
  const node: AXNode = {
    nodeId: raw.nodeId, role: scalar(raw.role), name: scalar(raw.name), value: scalar(raw.value),
    ...(raw.parentId !== undefined ? { parentId: raw.parentId } : {}),
    ...(raw.backendDOMNodeId !== undefined ? { backendDOMNodeId: raw.backendDOMNodeId } : {}),
    ...(raw.ignored ? { ignored: true } : {}),
    childIds, properties,
  };
  return { node, chars, truncated: (raw.childIds?.length ?? 0) > remainingEdges || (raw.properties?.length ?? 0) > propertyLimit };
}

// Snapshot character ceiling, shared with the result fence.
export const SNAPSHOT_MAX_NODES = 2_000;
export const SNAPSHOT_MAX_CHARS = BROWSER_OUTPUT_MAX_CHARS;

export interface RefTarget {
  readonly ref: string;
  readonly tabId: string;
  // The page (URL without fragment) the ref was minted on.
  readonly pageUrl: string;
  readonly loaderId?: string;
  readonly documentId?: number;
  readonly handbackGeneration?: number;
  readonly frameId?: string;
  readonly frameLoaderId?: string;
  backendNodeId: number;
  readonly role: string;
  readonly name: string;
  readonly nth: number;
  siblingCount: number;
}

export interface BrowserSelectOption { readonly value: string; readonly label: string; readonly disabled: boolean }

export interface SameOriginFrameSnapshot {
  readonly frameId: string;
  readonly loaderId: string;
  readonly url: string;
  readonly nodes: readonly AXNode[];
  readonly nativeSelectOptions?: ReadonlyMap<number, readonly BrowserSelectOption[]>;
}

interface TabRefState {
  pageUrl: string;
  loaderId?: string;
  documentId?: number;
  handbackGeneration?: number;
  readonly byNode: Map<string, string>;
  // The last snapshot's lines per conversation and mode, for `delta`.
  readonly lastLines: Map<string, readonly string[]>;
}

function nodeKey(backendNodeId: number, frameId?: string): string {
  return `${frameId ?? ""}\0${backendNodeId}`;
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

const UNWRAPPABLE_CONTAINERS: ReadonlySet<string> = new Set([
  ...TRANSPARENT_ROLES,
  "region",
  "section",
  "paragraph",
]);

const LABEL_CARRYING_ROLES: ReadonlySet<string> = new Set([
  "heading",
  "link",
  "button",
  "listitem",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "checkbox",
  "radio",
  "switch",
]);

function hasVisibleProperties(node: AXNode): boolean {
  for (const property of node.properties ?? []) {
    if (!SHOWN_PROPERTIES.has(property.name)) continue;
    const value = property.value?.value;
    if (value !== false && value !== undefined && value !== null && value !== "false") return true;
  }
  return false;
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

  private refFor(
    state: TabRefState,
    tabId: string,
    node: AXNode,
    role: string,
    name: string,
    nth: number,
    framePrefix?: string,
    frameId?: string,
    frameLoaderId?: string,
  ): RefTarget | undefined {
    const backendNodeId = node.backendDOMNodeId;
    if (backendNodeId === undefined) return undefined;
    const key = nodeKey(backendNodeId, frameId);
    const existing = state.byNode.get(key);
    if (existing) {
      const target = this.refs.get(existing);
      if (target && target.role === role && target.name === name && target.nth === nth
        && target.frameId === frameId && target.frameLoaderId === frameLoaderId) {
        return target;
      }
    }
    const ref = framePrefix ? `${framePrefix}e${this.nextRef++}` : `e${this.nextRef++}`;
    state.byNode.set(key, ref);
    const created: RefTarget = {
      ref, tabId, pageUrl: state.pageUrl, loaderId: state.loaderId, documentId: state.documentId,
      handbackGeneration: state.handbackGeneration,
      ...(frameId !== undefined ? { frameId, frameLoaderId } : {}),
      backendNodeId, role, name, nth, siblingCount: 1,
    };
    this.refs.set(ref, created);
    return created;
  }

  // Render a snapshot of `nodes` (one tab, one page). `interactive` keeps only the elements a person acts on, as a flat list. `delta` returns only the
  // lines added or removed since this conversation's previous snapshot of the tab in the same mode.
  render(
    tabId: string,
    pageUrl: string,
    nodes: readonly AXNode[],
    options: {
      interactive?: boolean;
      delta?: boolean;
      maxChars?: number;
      collectionTruncated?: boolean;
      conversationId?: string;
      iframeOrigins?: readonly string[];
      sameOriginFrames?: readonly SameOriginFrameSnapshot[];
      loaderId?: string;
      documentId?: number;
      handbackGeneration?: number;
      nativeSelectOptions?: ReadonlyMap<number, readonly BrowserSelectOption[]>;
    } = {},
  ): { text: string; truncated: boolean; refCount: number; delta: boolean } {
    const state = this.tabState(tabId, pageKey(pageUrl), options.loaderId, options.documentId, options.handbackGeneration);
    const lines: string[] = [];
    const maxChars = Math.min(SNAPSHOT_MAX_CHARS, options.maxChars ?? SNAPSHOT_MAX_CHARS);
    let remainingChars = maxChars;
    let remainingNodes = SNAPSHOT_MAX_NODES;
    let truncated = false;
    let collectionTruncated = options.collectionTruncated;
    const append = (line: string) => {
      if (line.length + 1 > remainingChars) { truncated = true; return; }
      remainingChars -= line.length + 1;
      lines.push(line);
    };
    const seenRefs = new Set<string>();
    const interactive = options.interactive === true;

    const renderTree = (
      treeNodes: readonly AXNode[],
      startDepth: number,
      frame?: { readonly prefix: string; readonly frameId: string; readonly loaderId: string; readonly selectOptions?: ReadonlyMap<number, readonly BrowserSelectOption[]> },
    ): void => {
      if (treeNodes.length > remainingNodes) {
        treeNodes = treeNodes.slice(0, remainingNodes);
        collectionTruncated = true;
      }
      remainingNodes -= treeNodes.length;
      const byId = new Map(treeNodes.map((node) => [node.nodeId, node]));
      const root = treeNodes.find((node) => node.parentId === undefined || !byId.has(node.parentId));
      const createdTargets: RefTarget[] = [];
      const roleNameCounts = new Map<string, number>();
      const selectOptions = frame ? frame.selectOptions : options.nativeSelectOptions;

      const visit = (node: AXNode, depth: number, visited: Set<string>, parentRole: string, parentName: string): void => {
        if (truncated || visited.has(node.nodeId)) return;
        visited.add(node.nodeId);
        const role = text(node.role);
        if (role.toLowerCase() === "iframe" || (role === "RootWebArea" && node !== root)) return;
        const name = text(node.name);
        const value = text(node.value);
        const acts = INTERACTIVE_ROLES.has(role);
        // AST Pass 1: promote pure structural wrappers that carry no name, value, properties, or interactive role.
        const pureWrapper = !acts && name === "" && value === "" && !hasVisibleProperties(node)
          && UNWRAPPABLE_CONTAINERS.has(role) && (node.childIds?.length ?? 0) > 0;
        // AST Pass 2: collapse redundant leaf StaticText repeating its labelled interactive/heading parent's exact text.
        const redundantLeafText = role === "StaticText" && !acts && !hasVisibleProperties(node)
          && LABEL_CARRYING_ROLES.has(parentRole) && name !== "" && name === parentName
          && (node.childIds?.length ?? 0) === 0;
        // InlineTextBox only repeats its StaticText parent's text, line by line.
        const shown = !node.ignored && role !== "" && role !== "InlineTextBox" && !pureWrapper && !redundantLeafText
          && !(TRANSPARENT_ROLES.has(role) && name === "")
          && !(role === "StaticText" && name === "");
        let childDepth = depth;
        let nextParentRole = parentRole;
        let nextParentName = parentName;
        if (shown) {
          nextParentRole = role;
          nextParentName = name;
          if (!interactive || acts) {
            let ref: string | undefined;
            if (acts) {
              const key = `${role}\0${name}`;
              const nth = roleNameCounts.get(key) ?? 0;
              roleNameCounts.set(key, nth + 1);
              const target = this.refFor(state, tabId, node, role, name, nth, frame?.prefix, frame?.frameId, frame?.loaderId);
              if (target) {
                ref = target.ref;
                seenRefs.add(ref);
                createdTargets.push(target);
              }
            }
            append(formatLine(interactive ? 0 : depth, role, name, node, ref, node.backendDOMNodeId === undefined ? undefined : selectOptions?.get(node.backendDOMNodeId)));
            childDepth = interactive ? depth : depth + 1;
          }
        }
        for (const childId of node.childIds ?? []) {
          if (truncated || visited.size >= byId.size) break;
          const child = byId.get(childId);
          if (child) visit(child, childDepth, visited, nextParentRole, nextParentName);
        }
      };

      if (root) visit(root, startDepth, new Set(), "", "");
      for (const target of createdTargets) {
        target.siblingCount = roleNameCounts.get(`${target.role}\0${target.name}`) ?? 1;
      }
    };

    renderTree(nodes, 0);
    for (const [index, frame] of (options.sameOriginFrames ?? []).entries()) {
      if (truncated) break;
      const prefix = `f${index + 1}`;
      if (!interactive) append(`- iframe ${quote(browserOrigin(frame.url) ?? frame.url)} [frame=${prefix}]`);
      renderTree(frame.nodes, interactive ? 0 : 1, {
        prefix,
        frameId: frame.frameId,
        loaderId: frame.loaderId,
        selectOptions: frame.nativeSelectOptions,
      });
    }
    for (const origin of options.iframeOrigins ?? []) {
      if (truncated) break;
      append(`- iframe ${quote(origin)} [contents omitted; no refs]`);
    }

    const baselineKey = `${interactive ? "interactive" : "full"}:${options.conversationId ?? ""}`;
    const previous = state.lastLines.get(baselineKey);
    state.lastLines.set(baselineKey, lines);
    let body = lines;
    let isDelta = false;
    if (options.delta === true && previous !== undefined) {
      isDelta = true;
      body = computeDeltaLines(previous, lines);
    }
    // AST Pass 3: cap rendered lines cleanly at character budget.
    const capped = capLines(body, maxChars);
    const omitted = truncated || collectionTruncated;
    const notice = truncated ? `[truncated: more lines over the ${maxChars}-character limit]`
      : "[truncated: snapshot collection limit reached]";
    return { text: omitted && !capped.truncated ? [capped.text, notice].filter(Boolean).join("\n") : capped.text, truncated: Boolean(omitted || capped.truncated), refCount: seenRefs.size, delta: isDelta };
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
      state.byNode.delete(nodeKey(target.backendNodeId, target.frameId));
      state.byNode.set(nodeKey(backendNodeId, target.frameId), ref);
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

// Find the single node with this role and name, or exact nth twin when duplicate count stayed identical.
export function findByFingerprint(
  nodes: readonly AXNode[],
  role: string,
  name: string,
  nth?: number,
  siblingCount?: number,
): number | undefined {
  const matches = nodes.filter((node) =>
    !node.ignored && node.backendDOMNodeId !== undefined && text(node.role) === role && text(node.name) === name);
  if (matches.length === 1) return matches[0]?.backendDOMNodeId;
  if (siblingCount !== undefined && nth !== undefined && matches.length === siblingCount && nth >= 0 && nth < matches.length) {
    return matches[nth]?.backendDOMNodeId;
  }
  return undefined;
}

/** Summarizes same-role or same-name candidates to aid recovery when a stale ref cannot self-heal. */
export function otherMatchesInfo(nodes: readonly AXNode[], role: string, name: string): string | undefined {
  const candidates = nodes.filter((node) => !node.ignored && node.backendDOMNodeId !== undefined && text(node.role) === role);
  if (candidates.length === 0) return undefined;
  const sameName = candidates.filter((node) => text(node.name) === name);
  if (sameName.length > 1) {
    return `found ${sameName.length} matching ${role} elements${name ? ` named ${quote(name.slice(0, 60))}` : ""}; pick an updated ref from a fresh browser.snapshot()`.slice(0, 200);
  }
  const examples = candidates
    .map((node) => text(node.name))
    .filter((candidateName, idx, arr) => candidateName.length > 0 && arr.indexOf(candidateName) === idx)
    .slice(0, 3)
    .map((candidateName) => quote(candidateName.slice(0, 40)));
  if (examples.length === 0) return `found ${candidates.length} ${role} element(s) on the page`;
  return `found ${candidates.length} ${role} element(s): ${examples.join(", ")}`.slice(0, 200);
}

type DiffOp =
  | { readonly kind: "same"; readonly line: string; readonly oldIdx: number; readonly newIdx: number }
  | { readonly kind: "del"; readonly line: string; readonly oldIdx: number; readonly newIdx: number }
  | { readonly kind: "add"; readonly line: string; readonly oldIdx: number; readonly newIdx: number };

function multisetFallbackDelta(previous: readonly string[], lines: readonly string[]): string[] {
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
  const body = [...removed, ...added];
  return body.length > 0 ? body : ["(no changes since the previous snapshot)"];
}

function computeDeltaLines(previous: readonly string[], lines: readonly string[]): string[] {
  const m = previous.length;
  const n = lines.length;
  if (m * n > 400_000) return multisetFallbackDelta(previous, lines);
  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i * cols + j] = previous[i] === lines[j]
        ? (dp[(i + 1) * cols + (j + 1)] ?? 0) + 1
        : Math.max(dp[(i + 1) * cols + j] ?? 0, dp[i * cols + (j + 1)] ?? 0);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (previous[i] === lines[j]) {
      ops.push({ kind: "same", line: lines[j] ?? "", oldIdx: i, newIdx: j });
      i += 1;
      j += 1;
    } else if ((dp[(i + 1) * cols + j] ?? 0) >= (dp[i * cols + (j + 1)] ?? 0)) {
      ops.push({ kind: "del", line: previous[i] ?? "", oldIdx: i, newIdx: j });
      i += 1;
    } else {
      ops.push({ kind: "add", line: lines[j] ?? "", oldIdx: i, newIdx: j });
      j += 1;
    }
  }
  while (i < m) { ops.push({ kind: "del", line: previous[i] ?? "", oldIdx: i, newIdx: j }); i += 1; }
  while (j < n) { ops.push({ kind: "add", line: lines[j] ?? "", oldIdx: i, newIdx: j }); j += 1; }

  const changeIndices: number[] = [];
  for (let k = 0; k < ops.length; k += 1) {
    if (ops[k]?.kind !== "same") changeIndices.push(k);
  }
  if (changeIndices.length === 0) return ["(no changes since the previous snapshot)"];

  // Group nearby changes into hunks separated by more than 2 unchanged lines.
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const prev = hunks[hunks.length - 1];
    if (prev && idx - prev.end <= 3) prev.end = idx;
    else hunks.push({ start: idx, end: idx });
  }
  if (hunks.length === 1) {
    const hunk = hunks[0];
    if (!hunk) return ["(no changes since the previous snapshot)"];
    const singleChanges: string[] = [];
    for (let k = hunk.start; k <= hunk.end; k += 1) {
      const op = ops[k];
      if (!op) continue;
      if (op.kind === "del") singleChanges.push(`- ${op.line.trimStart()}`);
      else if (op.kind === "add") singleChanges.push(`+ ${op.line.trimStart()}`);
    }
    return singleChanges;
  }

  const unified: string[] = [];
  for (const hunk of hunks) {
    const ctxStart = Math.max(0, hunk.start - 1);
    const ctxEnd = Math.min(ops.length - 1, hunk.end + 1);
    const firstOp = ops[ctxStart];
    if (!firstOp) continue;
    let oldCount = 0;
    let newCount = 0;
    const hunkLines: string[] = [];
    for (let k = ctxStart; k <= ctxEnd; k += 1) {
      const op = ops[k];
      if (!op) continue;
      if (op.kind === "same") {
        oldCount += 1;
        newCount += 1;
        hunkLines.push(`  ${op.line.trimStart()}`);
      } else if (op.kind === "del") {
        oldCount += 1;
        hunkLines.push(`- ${op.line.trimStart()}`);
      } else {
        newCount += 1;
        hunkLines.push(`+ ${op.line.trimStart()}`);
      }
    }
    unified.push(`@@ -${firstOp.oldIdx + 1},${oldCount} +${firstOp.newIdx + 1},${newCount} @@`, ...hunkLines);
  }
  return unified;
}

// Role and name of one node, for checking a ref still points at what it named.
export function roleAndName(node: AXNode | undefined): { role: string; name: string } | undefined {
  return node ? { role: text(node.role), name: text(node.name) } : undefined;
}

export const browserRefs = new BrowserRefTable();
