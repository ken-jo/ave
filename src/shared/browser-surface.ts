/** Main owns tab authority; renderer-issued ids are unique per window and omit UI placement. */
import { hasOnlyKeys, isRecord } from "./is-record.js";
import { isValidSessionId } from "./session-id.js";
import type { BrowserNativeSurfaceChanged, BrowserNativeSurfaceRequest, BrowserNativeSurfaceResult } from "./browser-native-surface.js";

type WorkspaceSurfaceKind = "browser" | "terminal";

/** Active surface is a default-selection hint, never authority; explicit tab ids win. */
export interface ActiveWorkspaceSurface {
  readonly kind: WorkspaceSurfaceKind;
  readonly tabId: string;
}

export interface PaneChatSurface extends ActiveWorkspaceSurface {
  readonly browserSlotEmpty?: boolean;
}

/** Accept only live guests in the expected partition and sender window; requestId proves agent-created tab provenance. */
export interface BrowserTabBindRequest {
  readonly tabId: string;
  readonly webContentsId: number;
  readonly requestId?: string;
  /** A hidden guest cannot take native focus; this display hint grants no control authority. */
  readonly parked?: boolean;
}

export type BrowserTabBindResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: "bad-request" | "unauthorized-frame" | "guest-not-live" | "guest-not-browser" | "guest-not-hosted";
    };

/** The user stopped agent control or navigated, including before the tab's first bind. */
export interface BrowserTabStopRequest {
  readonly tabId: string;
}

/** Complete operations from observed bind, activation, or destruction rather than renderer claims. */
export type BrowserTabOpRequest =
  /**
   * `sessionId` names the conversation the tab is opened for (a sub-agent's
   * parent), so a window with several chats opens it beside that one.
   * `ownerSessionId` identifies the actual caller independently of that display host.
   */
  /** `inTabId` loads the page into that existing, still empty renderer tab (a pane chat's own page) instead of a new one. */
  | { readonly requestId: string; readonly op: "new"; readonly url: string; readonly active: boolean; readonly sessionId?: string; readonly ownerSessionId?: string; readonly inTabId?: string }
  | { readonly requestId: string; readonly op: "select"; readonly tabId: string }
  /** A conversation's select of its own page: show it, but only where the chat holding the tab is `sessionId` itself, so a
   * background conversation never changes what the user is looking at. */
  | { readonly requestId: string; readonly op: "show"; readonly tabId: string; readonly sessionId: string }
  | { readonly requestId: string; readonly op: "close"; readonly tabId: string }
  | { readonly requestId: string; readonly op: "wake" | "sleep"; readonly tabId: string }
  /** Focus this existing renderer slot without selecting or moving another surface. */
  | { readonly requestId: string; readonly op: "focus"; readonly tabId: string }
  | { readonly requestId: string; readonly op: "capture-focus"; readonly tabId: string }
  /** Restore the prior keyboard focus; scoped receipts require a renderer acknowledgement. */
  | { readonly requestId: string; readonly op: "restore-focus"; readonly tabId: string; readonly receiptId?: string; readonly preserveFocus?: boolean };

export function parseBrowserTabOpRequest(value: unknown): BrowserTabOpRequest | null {
  if (!isRecord(value)) return null;
  const record = value as { requestId?: unknown; op?: unknown; url?: unknown; active?: unknown; tabId?: unknown };
  if (typeof record.requestId !== "string" || record.requestId.length === 0) return null;
  if (record.op === "new") {
    if (!hasOnlyKeys(value, ["requestId", "op", "url", "active", "sessionId", "ownerSessionId", "inTabId"])) return null;
    if (typeof record.url !== "string" || typeof record.active !== "boolean") return null;
    const sessionId = (value as { sessionId?: unknown }).sessionId;
    if (sessionId !== undefined && (typeof sessionId !== "string" || sessionId.length === 0)) return null;
    const ownerSessionId = (value as { ownerSessionId?: unknown }).ownerSessionId;
    if (ownerSessionId !== undefined && (typeof ownerSessionId !== "string" || ownerSessionId.length === 0)) return null;
    const inTabId = (value as { inTabId?: unknown }).inTabId;
    if (inTabId !== undefined && (typeof inTabId !== "string" || inTabId.length === 0)) return null;
    return {
      requestId: record.requestId,
      op: "new",
      url: record.url,
      active: record.active,
      ...(typeof sessionId === "string" ? { sessionId } : {}),
      ...(typeof ownerSessionId === "string" ? { ownerSessionId } : {}),
      ...(typeof inTabId === "string" ? { inTabId } : {}),
    };
  }
  if (record.op === "restore-focus") {
    const receiptId = (value as { receiptId?: unknown }).receiptId;
    const preserveFocus = (value as { preserveFocus?: unknown }).preserveFocus;
    if (preserveFocus !== undefined && (typeof preserveFocus !== "boolean" || receiptId === undefined)) return null;
    if (typeof record.tabId !== "string" || record.tabId.length === 0 || !hasOnlyKeys(value, ["requestId", "op", "tabId", "receiptId", "preserveFocus"]) || (receiptId !== undefined && (typeof receiptId !== "string" || receiptId.length === 0))) return null;
    return { requestId: record.requestId, op: "restore-focus", tabId: record.tabId, ...(typeof receiptId === "string" ? { receiptId } : {}), ...(typeof preserveFocus === "boolean" ? { preserveFocus } : {}) };
  }
  if (record.op === "show") {
    const sessionId = (value as { sessionId?: unknown }).sessionId;
    if (typeof record.tabId !== "string" || record.tabId.length === 0 || typeof sessionId !== "string" || sessionId.length === 0
      || !hasOnlyKeys(value, ["requestId", "op", "tabId", "sessionId"])) return null;
    return { requestId: record.requestId, op: "show", tabId: record.tabId, sessionId };
  }
  if ((record.op === "select" || record.op === "close" || record.op === "wake" || record.op === "sleep" || record.op === "focus" || record.op === "capture-focus") && typeof record.tabId === "string") {
    if (record.tabId.length === 0 || !hasOnlyKeys(value, ["requestId", "op", "tabId"])) return null;
    return { requestId: record.requestId, op: record.op, tabId: record.tabId };
  }
  return null;
}

/** Human pause blocks future mutation until trusted chrome explicitly resumes. */
export type BrowserControlMode = "human" | "agent-active" | "human-paused";

/** Actual caller identity, captured by main from the running session. */
export interface BrowserSessionActor {
  readonly sessionId: string;
  readonly directParentSessionId?: string;
}

/** Durable tab facts. Creator identity and a pane's own chat are distinct roles. */
export interface SessionTabBindingMetadata {
  readonly owner?: BrowserSessionActor;
  readonly paneSessionId?: string;
}

interface SessionTabBinding {
  readonly sessionId: string;
  /** Renderer slot ids. A direct child's tab also appears under its existing parent identity. */
  readonly browserTabIds: readonly string[];
  readonly terminalTabIds: readonly string[];
}

/** Window-scoped full snapshot; subscribe before querying and compare revisions. */
export interface SessionTabBindingsState {
  readonly revision: number;
  readonly bindings: readonly SessionTabBinding[];
  readonly nativeBrowserTabIds: readonly string[];
  /** The durable creator of each open tab that has one (renderer slot id), restored with the layout, so it is known before the
   * tab's page binds. A tab the user opened has none. */
  readonly creators?: readonly { readonly tabId: string; readonly owner: BrowserSessionActor }[];
}

export function parseSessionTabBindingsState(value: unknown): SessionTabBindingsState | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ["revision", "bindings", "nativeBrowserTabIds", "creators"])
    || !Number.isSafeInteger(value.revision) || (value.revision as number) < 0 || !Array.isArray(value.bindings)
    || !Array.isArray(value.nativeBrowserTabIds) || !value.nativeBrowserTabIds.every(id => typeof id === "string" && id.length > 0)
    || new Set(value.nativeBrowserTabIds).size !== value.nativeBrowserTabIds.length) return null;
  const sessions = new Set<string>();
  const bindings: SessionTabBinding[] = [];
  for (const item of value.bindings) {
    if (!isRecord(item) || !hasOnlyKeys(item, ["sessionId", "browserTabIds", "terminalTabIds"])
      || typeof item.sessionId !== "string" || item.sessionId.length === 0 || sessions.has(item.sessionId)) return null;
    const ids = (value: unknown): value is string[] => Array.isArray(value)
      && value.every((id) => typeof id === "string" && id.length > 0) && new Set(value).size === value.length;
    if (!ids(item.browserTabIds) || !ids(item.terminalTabIds)) return null;
    sessions.add(item.sessionId);
    bindings.push({ sessionId: item.sessionId, browserTabIds: [...item.browserTabIds], terminalTabIds: [...item.terminalTabIds] });
  }
  const creators: Array<{ tabId: string; owner: BrowserSessionActor }> = [];
  if (value.creators !== undefined) {
    if (!Array.isArray(value.creators)) return null;
    for (const item of value.creators) {
      if (!isRecord(item) || !hasOnlyKeys(item, ["tabId", "owner"]) || typeof item.tabId !== "string" || item.tabId.length === 0
        || creators.some((each) => each.tabId === item.tabId)) return null;
      const owner = parseBrowserSessionActor(item.owner);
      if (!owner) return null;
      creators.push({ tabId: item.tabId, owner });
    }
  }
  return {
    revision: value.revision as number, bindings, nativeBrowserTabIds: [...value.nativeBrowserTabIds] as string[],
    ...(value.creators === undefined ? {} : { creators }),
  };
}

export interface BrowserControlLease {
  readonly id: string;
  readonly actor: BrowserSessionActor;
  /** Owned follows the durable creator; a borrowed release never destroys the human resource. */
  readonly lifetime: "owned" | "borrowed";
}

export interface BrowserTabControlView {
  readonly tabId: string;
  /** Embedded chrome slot id; native popup windows have no renderer slot. */
  readonly rendererTabId: string | null;
  readonly url: string;
  readonly title: string;
  readonly mode: BrowserControlMode;
  /** Durable creator, preserved across pause and release; null for a user resource. */
  readonly owner: BrowserSessionActor | null;
  readonly lease: BrowserControlLease | null;
  /** Security epoch for pause, resume, navigation and document changes; lease acquisition keeps it stable. */
  readonly generation: number;
  readonly kind: "embedded" | "popup";
  readonly openerTabId: string | null;
}

/** Subscribe before fetching state and discard stale revisions; snapshots are authoritative only within their window. */
export interface BrowserTabControlState {
  readonly revision: number;
  readonly tabs: readonly BrowserTabControlView[];
}

/** Trusted window chrome only; page content never receives this API. */
export interface BrowserTabsApi {
  nativeSurface(request: BrowserNativeSurfaceRequest): Promise<BrowserNativeSurfaceResult>;
  onNativeSurfaceChanged(handler: (state: BrowserNativeSurfaceChanged) => void): () => void;
  bindTab(request: BrowserTabBindRequest): Promise<BrowserTabBindResult>;
  completeFocus(requestId: string, restored: boolean): Promise<{ ok: boolean }>;
  /** Report that a `new` op naming `inTabId` could not be loaded into that page, so main answers the agent at once. */
  refuseTabOp(requestId: string): Promise<{ ok: boolean }>;
  getState(): Promise<BrowserTabControlState>;
  getSessionBindings(): Promise<SessionTabBindingsState>;
  onSessionBindingsChanged(handler: (state: SessionTabBindingsState) => void): () => void;
  /** Embedded chrome operations take renderer slot ids, never tool handles. Stop also clears origin provenance. */
  stop(tabId: string): Promise<{ ok: true } | { ok: false; error: string }>;
  pause(tabId: string): Promise<{ ok: true } | { ok: false; error: string }>;
  resume(tabId: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Future requests only; main independently observes bind, active guest or destruction for completion. */
  onTabOp(handler: (request: BrowserTabOpRequest) => void): () => void;
  /** Future full snapshots only; use getState after subscribing for initial state. */
  onControl(handler: (state: BrowserTabControlState) => void): () => void;
}

export function parseBrowserSessionActor(value: unknown): BrowserSessionActor | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ["sessionId", "directParentSessionId"])) return null;
  // Session ids in the minted grammar, as every consumer of an actor (the sidebar query in main among them) requires: an
  // actor that names no session is refused here, at the producer, not later as a whole query.
  if (!isValidSessionId(value.sessionId)) return null;
  if (value.directParentSessionId !== undefined
    && (!isValidSessionId(value.directParentSessionId) || value.directParentSessionId === value.sessionId)) return null;
  return { sessionId: value.sessionId, ...(value.directParentSessionId === undefined ? {} : { directParentSessionId: value.directParentSessionId }) };
}

/** Reject malformed or mixed-version state rather than guessing control authority. */
export function parseBrowserTabControlState(value: unknown): BrowserTabControlState | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ["revision", "tabs"])
    || !Number.isSafeInteger(value.revision) || (value.revision as number) < 0 || !Array.isArray(value.tabs)) return null;
  const tabs: BrowserTabControlView[] = [];
  const handles = new Set<string>();
  const rendererIds = new Set<string>();
  for (const item of value.tabs) {
    if (!isRecord(item) || !hasOnlyKeys(item, ["tabId", "rendererTabId", "url", "title", "mode", "owner", "lease", "generation", "kind", "openerTabId"])) return null;
    if (typeof item.tabId !== "string" || item.tabId.length === 0 || handles.has(item.tabId)
      || typeof item.url !== "string" || typeof item.title !== "string"
      || !Number.isSafeInteger(item.generation) || (item.generation as number) < 0
      || (item.mode !== "human" && item.mode !== "agent-active" && item.mode !== "human-paused")
      || (item.kind !== "embedded" && item.kind !== "popup")
      || (item.openerTabId !== null && (typeof item.openerTabId !== "string" || item.openerTabId.length === 0))) return null;
    if (item.kind === "embedded") {
      if (typeof item.rendererTabId !== "string" || item.rendererTabId.length === 0 || rendererIds.has(item.rendererTabId)
        || item.openerTabId !== null) return null;
      rendererIds.add(item.rendererTabId);
    } else if (item.rendererTabId !== null || item.openerTabId === null || item.openerTabId === item.tabId) return null;
    const owner = item.owner === null ? null : parseBrowserSessionActor(item.owner);
    if (item.owner !== null && owner === null) return null;
    let lease: BrowserControlLease | null = null;
    if (item.lease !== null) {
      if (!isRecord(item.lease) || !hasOnlyKeys(item.lease, ["id", "actor", "lifetime"])
        || typeof item.lease.id !== "string" || item.lease.id.length === 0
        || (item.lease.lifetime !== "owned" && item.lease.lifetime !== "borrowed")) return null;
      const actor = parseBrowserSessionActor(item.lease.actor);
      if (actor === null || (item.lease.lifetime === "owned") !== (owner !== null)
        || item.mode === "human"
        || (owner !== null && owner.sessionId !== actor.sessionId)) return null;
      lease = { id: item.lease.id, actor, lifetime: item.lease.lifetime };
    }
    handles.add(item.tabId);
    tabs.push({
      tabId: item.tabId, rendererTabId: item.rendererTabId as string | null, url: item.url, title: item.title,
      mode: item.mode, owner, lease, generation: item.generation as number, kind: item.kind,
      openerTabId: item.openerTabId as string | null,
    });
  }
  return { revision: value.revision as number, tabs };
}
