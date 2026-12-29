import { projectRootEquals, projectRootKey, type ProjectIdentity } from "../../../../shared/project-identity.js";
import { SESSION_LIST_MAX_LIMIT } from "../../../../shared/session-lookup.js";
import type { SessionSummary } from "../../hooks/use-sessions.js";
import type { SidebarSurface } from "../../hooks/use-sidebar-items.js";

/** How many recent rows a project's list shows before its "더 보기" row (case 18). A surface the user opened counts like a
 * conversation; one a conversation created sits under it and takes no place (owner decision 2026-12-11), nor do sub-agents. Pinned
 * conversations have their own section above and take none of these places. A selected, running or waiting row past them still
 * shows. The list caps itself: main still projects a full page, which the window's other readers of the list (pane titles,
 * the project chats view, search) rely on. */
export const TREE_RECENT_LIMIT = 5;
/** How many rows main projects for a project's list, and how many more each "더 보기" adds. */
export const TREE_PAGE_SIZE = 20;
/** The same, inside one all-projects group, so one long group cannot push its siblings below the fold (case 05). */
export const GROUP_PAGE_SIZE = 6;

/** The headers of a project's list, in display order: pinned conversations, then one recent section, newest first. */
export type TreeBucket = "pinned" | "recent";

export type TreeEntry =
  | { kind: "session"; key: string; session: SessionSummary; at: number; children?: TreeEntry[] }
  | { kind: "surface"; key: string; surface: SidebarSurface; at: number };

export function sessionEntryKey(sessionId: string): string {
  return `session:${sessionId}`;
}

const SURFACE_KEY_PREFIX = "surface:";

function surfaceEntryKey(tabId: string): string {
  return `${SURFACE_KEY_PREFIX}${tabId}`;
}

/** The tab id of a surface row's tree key, or null for any other row. */
export function surfaceTabIdOfKey(key: string): string | null {
  return key.startsWith(SURFACE_KEY_PREFIX) ? key.slice(SURFACE_KEY_PREFIX.length) : null;
}

/** Count collapsed groups too, without scanning every row once per project. Unlisted roots belong to the default project. */
export function groupProjectRows<T>(projects: readonly ProjectIdentity[], rows: readonly T[], rootOf: (row: T) => string | undefined) {
  if (!rows.length) return () => rows;
  const named = new Map<string, T[]>();
  for (const project of projects) {
    const key = projectRootKey(project.projectRoot);
    if (key && !project.isDefault) named.set(key, []);
  }
  const unassigned: T[] = [];
  for (const row of rows) {
    const key = projectRootKey(rootOf(row));
    (named.get(key ?? "") ?? unassigned).push(row);
  }
  return (project: ProjectIdentity): readonly T[] => {
    const key = projectRootKey(project.projectRoot);
    const group = named.get(key ?? "");
    // A selected project can arrive before the open-project list includes it.
    if (!project.isDefault) return group ?? (key ? rows.filter((row) => projectRootKey(rootOf(row)) === key) : []);
    if (!group) return unassigned;
    // A named alias of the default root also appears in the default group, in input order.
    return rows.filter((row) => {
      const root = projectRootKey(rootOf(row));
      return root === key || !root || !named.has(root);
    });
  };
}

/** The rail and the tree nest the same rows. Keep only list-derived data here: bindings and recency change independently. */
export function indexTreeSessions(projects: readonly ProjectIdentity[], sessions: readonly SessionSummary[]) {
  const roots = new Map<string, string | undefined>();
  const paneChats = new Map<string, SessionSummary[]>();
  for (const session of sessions) {
    roots.set(session.id, session.projectRoot);
    if (session.family !== "side-chat" || session.paneTabId === undefined) continue;
    const chats = paneChats.get(session.paneTabId);
    if (chats) chats.push(session);
    else paneChats.set(session.paneTabId, [session]);
  }
  return { roots, paneChats, sessionsOf: groupProjectRows(projects, sessions, (session) => session.projectRoot) };
}

function sessionTime(session: SessionSummary): number {
  const at = Date.parse(session.modifiedAt);
  if (!Number.isFinite(at)) throw new Error(`session-time-invalid: ${session.id} has no readable modifiedAt`);
  return at;
}

/**
 * One list of a project's conversations and open surfaces, newest first (case 18). Pinned conversations lead, in their own
 * recency order. Ties keep the order they arrived in, conversations before surfaces.
 */
export function treeEntries({ sessions, surfaces, isPinned, surfaceAt }: {
  sessions: readonly SessionSummary[];
  surfaces: readonly SidebarSurface[];
  isPinned: (sessionId: string) => boolean;
  surfaceAt: (tabId: string) => number;
}): TreeEntry[] {
  const pinned: TreeEntry[] = [];
  const recent: TreeEntry[] = [];
  for (const session of sessions) {
    const bucket = isPinned(session.id) ? pinned : recent;
    bucket.push({ kind: "session", key: sessionEntryKey(session.id), session, at: sessionTime(session) });
  }
  for (const surface of surfaces) {
    recent.push({ kind: "surface", key: surfaceEntryKey(surface.tabId), surface, at: surfaceAt(surface.tabId) });
  }
  // Stable sort preserves arrival order within each bucket, including timestamp ties.
  const newestFirst = (a: TreeEntry, b: TreeEntry) => b.at - a.at;
  recent.sort(newestFirst);
  return pinned.length ? pinned.sort(newestFirst).concat(recent) : recent;
}

/** The entries under each header, in order. Entries must already be in `treeEntries` order, which puts pinned rows first. */
export function bucketEntries(
  entries: readonly TreeEntry[],
  isPinned: (sessionId: string) => boolean,
): Array<{ bucket: TreeBucket; entries: TreeEntry[] }> {
  const out: Array<{ bucket: TreeBucket; entries: TreeEntry[] }> = [];
  for (const entry of entries) {
    const bucket: TreeBucket = entry.kind === "session" && isPinned(entry.session.id) ? "pinned" : "recent";
    const last = out.at(-1);
    if (last?.bucket === bucket) last.entries.push(entry);
    else out.push({ bucket, entries: [entry] });
  }
  return out;
}

/** The conversation a sub-agent row nests under, if it names one. */
const subAgentOriginId = (session: SessionSummary): string | undefined => session.family === "subagent" ? session.originSessionId : undefined;

/** The listed conversation a surface goes under: the one that created it, else (a sub-agent's page whose sub-agent is not
 * listed) that creator's parent, the same fallback as sub-agent nesting, else the conversation whose work panel holds it
 * (owner decision 2026-12-11: the panel belongs to the conversation). So a sub-agent's page in its parent's panel stays under
 * the sub-agent. Main picks the same parent (`sidebarSessionRows`), so both count the surface the same way. */
function surfaceParentSessionId(surface: Pick<SidebarSurface, "creator" | "panelOwner">, listed: (sessionId: string) => boolean): string | undefined {
  const creator = surface.creator;
  if (creator && listed(creator.sessionId)) return creator.sessionId;
  if (creator?.directParentSessionId !== undefined && listed(creator.directParentSessionId)) return creator.directParentSessionId;
  return surface.panelOwner !== undefined && listed(surface.panelOwner) ? surface.panelOwner : undefined;
}

/**
 * Group only listed parents in the same project: a sub-agent under the conversation that started it, and a page or terminal
 * under the conversation that created it (owner decision 2026-12-11). Missing parents and invalid cycles remain reachable
 * roots; so does a surface whose parent chain runs back through its own pane chat (`paneSurfaceOf`).
 */
export function nestSessionEntries(
  entries: readonly TreeEntry[],
  { paneSurfaceOf }: { paneSurfaceOf?: (session: SessionSummary) => string | undefined } = {},
): TreeEntry[] {
  const sessions = new Map<string, Extract<TreeEntry, { kind: "session" }>>();
  const surfaceEntries = new Map<string, Extract<TreeEntry, { kind: "surface" }>>();
  for (const entry of entries) {
    if (entry.kind === "session") sessions.set(entry.session.id, entry);
    else surfaceEntries.set(entry.surface.tabId, entry);
  }
  const parentOf = new Map<string, string>();
  for (const [id, entry] of sessions) {
    const origin = subAgentOriginId(entry.session);
    const parent = origin ? sessions.get(origin) : undefined;
    if (origin && parent && origin !== id && (entry.session.projectRoot === undefined && parent.session.projectRoot === undefined || projectRootEquals(entry.session.projectRoot, parent.session.projectRoot))) parentOf.set(id, origin);
  }
  // Each session has at most one parent. Reaching an earlier walk ends
  // this one; revisiting a node in the same walk identifies the cycle root.
  const visitedBy = new Map<string, string>();
  for (const id of parentOf.keys()) {
    let next: string | undefined = id;
    while (next !== undefined && !visitedBy.has(next)) {
      visitedBy.set(next, id);
      next = parentOf.get(next);
    }
    if (next !== undefined && visitedBy.get(next) === id) parentOf.delete(next);
  }
  // A surface's parent, once the chain above it is known not to come back to it through a pane chat.
  const surfaceParent = new Map<string, string>();
  for (const [tabId, entry] of surfaceEntries) {
    const parent = surfaceParentSessionId(entry.surface, (id) => sessions.has(id));
    if (parent !== undefined) surfaceParent.set(tabId, parent);
  }
  const reachesSurface = (sessionId: string, target: string): boolean => {
    const seen = new Set<string>();
    for (let current: string | undefined = sessionId; current !== undefined && !seen.has(current);) {
      seen.add(current);
      const entry = sessions.get(current);
      const pane = entry ? paneSurfaceOf?.(entry.session) : undefined;
      if (pane !== undefined) {
        if (pane === target) return true;
        if (seen.has(`surface:${pane}`)) return false;
        seen.add(`surface:${pane}`);
        current = surfaceParent.get(pane);
      } else current = parentOf.get(current);
    }
    return false;
  };
  for (const [tabId, parent] of [...surfaceParent]) {
    if (reachesSurface(parent, tabId)) surfaceParent.delete(tabId);
  }
  const children = new Map<string, TreeEntry[]>();
  for (const entry of entries) {
    const parent = entry.kind === "session" ? parentOf.get(entry.session.id) : surfaceParent.get(entry.surface.tabId);
    if (!parent) continue;
    const siblings = children.get(parent);
    if (siblings) siblings.push(entry);
    else children.set(parent, [entry]);
  }
  const nest = (entry: TreeEntry): TreeEntry => entry.kind === "session"
    ? { ...entry, children: (children.get(entry.session.id) ?? []).map(nest) }
    : entry;
  return entries.filter((entry) => entry.kind === "session" ? !parentOf.has(entry.session.id) : !surfaceParent.has(entry.surface.tabId)).map(nest);
}

/** The rows under an entry: a conversation's sub-agents and the surfaces it created. A surface's side chats are the caller's
 * to name (`below`). */
const sessionChildren = (entry: TreeEntry): readonly TreeEntry[] => entry.kind === "session" ? entry.children ?? [] : [];

/** The entry is, or holds somewhere below it, a row that `isActive` names. */
export function entryHoldsActive(
  entry: TreeEntry,
  isActive: (entry: TreeEntry) => boolean,
  below: (entry: TreeEntry) => readonly TreeEntry[] = sessionChildren,
): boolean {
  return isActive(entry) || below(entry).some((child) => entryHoldsActive(child, isActive, below));
}

/** The conversation branches the person opened or closed, oldest choice first. */
export type SessionBranches = Readonly<Record<string, boolean>>;
/** How many branch choices the sidebar keeps, newest first; an older choice, a deleted conversation's included, ages out. Main
 * reads children for at most SESSION_LIST_MAX_LIMIT parents. */
export const SESSION_BRANCH_MEMORY = 50;

/** Records a choice as the newest one; past the bound the oldest choices go. */
export function rememberSessionBranch(current: SessionBranches, id: string, open: boolean): SessionBranches {
  const ids = [...Object.keys(current).filter((each) => each !== id), id].slice(-SESSION_BRANCH_MEMORY);
  return Object.fromEntries(ids.map((each) => [each, each === id ? open : current[each] === true]));
}

/** The conversation the tree treats as selected: an open sub-agent, else the current conversation while it is on screen. */
export function selectedTreeSessionId(activeSubAgentSessionId: string | undefined, conversationSurfaceVisible: boolean, currentSessionId: string | undefined): string | undefined {
  return activeSubAgentSessionId ?? (conversationSurfaceVisible ? currentSessionId : undefined);
}

/** Whether a listed conversation has rows below it, by the parent rules `nestSessionEntries` nests with and the expander's
 * `hasChildren`: a sub-agent it started, or a page or terminal it created, its sub-agent created, or its panel holds. It leaves
 * out the tree's same-project and cycle checks, so it errs toward yes; pass the rows the tree nests over (`sessionsOf`). */
export function sessionHasRowsBelow(
  id: string,
  sessions: readonly SessionSummary[],
  surfaces: readonly Pick<SidebarSurface, "creator" | "panelOwner">[],
): boolean {
  if (!sessions.some((session) => session.id === id)) return false;
  if (sessions.some((session) => session.id === id ? session.hasChildren === true : subAgentOriginId(session) === id)) return true;
  if (!surfaces.length) return false;
  const listed = new Set(sessions.map((session) => session.id));
  return surfaces.some((surface) => surfaceParentSessionId(surface, (each) => listed.has(each)) === id);
}

/** The parents main reads children for: the selection first, then open branches, newest first, within main's bound. */
export function expandedParentIds(branches: SessionBranches, selectedId: string | undefined): string[] {
  const open = Object.keys(branches).filter((id) => branches[id]).reverse();
  return [...new Set([...(selectedId ? [selectedId] : []), ...open])].slice(0, SESSION_LIST_MAX_LIMIT);
}

/** A selected or running descendant, or a page or terminal below that is shown now, must remain visible through every ancestor. */
export function sessionBranchExpanded(
  entry: Extract<TreeEntry, { kind: "session" }>,
  selectedId: string | undefined,
  isRunning: (id: string) => boolean,
  requested?: boolean,
  surfaceShown: (tabId: string) => boolean = () => false,
  below: (entry: TreeEntry) => readonly TreeEntry[] = sessionChildren,
): boolean {
  const active = (each: TreeEntry) => each.kind === "session"
    ? each.session.id === selectedId || isRunning(each.session.id)
    : surfaceShown(each.surface.tabId);
  return below(entry).some((child) => entryHoldsActive(child, active, below)) || (requested ?? entry.session.id === selectedId);
}
