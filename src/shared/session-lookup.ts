/** Partial-ID lookup spans all persisted kinds, not recency. Main and renderer share the match rule and IPC page ceiling. */
import { t } from "../i18n/runtime.js";

/**
 * Largest primary row page `ave:chat:sessions` accepts. The handler applies
 * the same row limit and time cursor to each participating store.
 */
export const SESSION_LIST_MAX_LIMIT = 100;

export type SessionKind = "main" | "routine" | "subagent";

/** The main store lists main and routine kinds only; child sessions use their own store. */
export type SessionListKindFilter = Exclude<SessionKind, "subagent"> | "all";

/** Key by the union so a new filter cannot be omitted from runtime validation. */
const SESSION_LIST_KIND_FILTER_TABLE: Readonly<Record<SessionListKindFilter, true>> = Object.freeze({
  "main": true,
  "routine": true,
  "all": true,
});

export function isSessionListKindFilter(value: unknown): value is SessionListKindFilter {
  return typeof value === "string" && Object.hasOwn(SESSION_LIST_KIND_FILTER_TABLE, value);
}

/** Main and routine use the main store; work-board and side-chat rows come from separate stores. */
export type SessionFamily = "main" | "routine" | "work-board" | "side-chat" | "subagent";

/** Key by the union so adding a family cannot leave runtime validation silently incomplete. */
const SESSION_FAMILY_TABLE: Readonly<Record<SessionFamily, true>> = Object.freeze({
  "main": true,
  "routine": true,
  "work-board": true,
  "side-chat": true,
  subagent: true,
});

export const SESSION_FAMILIES: readonly SessionFamily[] = Object.freeze(
  Object.keys(SESSION_FAMILY_TABLE) as SessionFamily[],
);

/** Narrow untrusted renderer arrays with this guard instead of casting. */
export function isSessionFamily(value: unknown): value is SessionFamily {
  return typeof value === "string" && Object.hasOwn(SESSION_FAMILY_TABLE, value);
}

/** Main stamps family once for every consumer. originSessionId is a side-chat or sub-agent parent, distinct from checkpoint/fork parentSessionId. */
export interface SessionListRow {
  id: string;
  modifiedAt: string;
  title: string;
  /** Bounded last-message summary prepared by the owning transcript store. */
  preview?: string;
  sessionKind: SessionKind;
  family: SessionFamily;
  /** Present on a work-board run row — the item it opens. */
  workBoardItemId?: number;
  /**
   * Present on a side-chat or sub-agent row — the conversation it belongs to, so the
   * sidebar can draw it under that conversation instead of beside it.
   */
  originSessionId?: string;
  /** Host-recorded pane identity; current host bindings determine whether it is still live. */
  paneTabId?: string;
  routineId?: string;
  routineTitle?: string;
  routineFiredAt?: string;
  projectRoot?: string;
  projectName?: string;
  /** Compact sequence number this session was forked from. Only on true forks. */
  branchedFromCompactNum?: number;
  /** ISO timestamp when this session was branched. Only on true forks. */
  branchedAt?: string;
  /** ISO time the user archived this conversation. Absent = not archived. */
  archivedAt?: string;
  /** ISO time the user marked it unread. Absent = read. */
  unreadSince?: string;
  running?: boolean;
  attention?: boolean;
  hasChildren?: boolean;
  /** Archived row retained as required branch context while archived rows are hidden. */
  context?: boolean;
}

/** Request all kinds at the IPC ceiling; renderer lookup remains capped while engine lookup sees all sessions. */
export const SESSION_ID_PREFIX_LOOKUP_QUERY = Object.freeze({
  kind: "all",
  limit: SESSION_LIST_MAX_LIMIT,
} as const);

/** An empty prefix must never select an arbitrary session. */
export function findSessionByIdPrefix<T extends { id: string }>(
  sessions: readonly T[],
  prefix: string,
): T | undefined {
  const requested = prefix.trim();
  if (requested.length === 0) return undefined;
  return sessions.find((session) => session.id.startsWith(requested));
}

/** Use the same displayed prefix length that users can type into /load. */
const SESSION_ID_DISPLAY_LENGTH = 8;

export function shortSessionId(sessionId: string): string {
  return sessionId.slice(0, SESSION_ID_DISPLAY_LENGTH);
}

/** The text a pinned conversation (a session-level star) is stored with: its title, or a short-id fallback. */
export function sessionStarText(sessionId: string, title: string | undefined): string {
  return title?.trim() || t("useStarred.sessionFallbackText", { sessionId: shortSessionId(sessionId) });
}

/** One primary row page, with related parents kept outside its continuation cursor. */
export interface SessionListResult {
  current: string;
  sessions: SessionListRow[];
  /** Running rows and complete ancestor context, outside the primary cursor. */
  related?: SessionListRow[];
  /** Complete main-owned sidebar projection, replaced as one response. */
  sidebar?: { rows: SessionListRow[]; hiddenRoots: Record<string, number>; hasArchived?: boolean; visibleSurfaceIds?: string[] };
}

export interface SessionSidebarQuery {
  rootLimit: number;
  rootLimits?: Record<string, number>;
  expandedParentIds: string[];
  selectedSessionId?: string;
  /** Conversations the window keeps in the list past the page, as it does the selected one: open in a pane, or waiting. */
  keptSessionIds?: string[];
  /** Terminals and pages the window keeps past the page: on screen, asking for attention or exited. */
  keptSurfaceIds?: string[];
  pinnedSessionIds?: string[];
  showArchived?: boolean;
  /** Open terminals and pages. `creator` is the agent session that made one (and that session's parent, for a sub-agent's):
   * the surface is listed under that conversation, not as a root of its own (owner decision 2026-12-11). */
  surfaces?: {
    id: string;
    projectRoot?: string;
    modifiedAt: string;
    boundSessionIds?: string[];
    creator?: { sessionId: string; directParentSessionId?: string };
    /** The conversation whose work panel holds this side tab; the surface nests under it when no creator is listed. */
    panelOwner?: string;
  }[];
  defaultProjectRoot?: string;
  projectRoots?: string[];
}

export interface SessionListQuery {
  kind?: SessionListKindFilter;
  families?: SessionFamily[];
  routineId?: string;
  projectRoot?: string;
  limit?: number;
  before?: string;
  beforeId?: string;
  after?: string;
  sidebar?: SessionSidebarQuery;
}

export type ChatSessionDeleteResult =
  | { ok: true; wasLoaded: boolean }
  | { ok: false; error?: string; canceled?: boolean };

export type ChatSessionBulkDeleteResult =
  | { ok: true; results: Array<{ sessionId: string } & ChatSessionDeleteResult> }
  | Extract<ChatSessionDeleteResult, { ok: false }>;
