import { projectRootEquals } from "../../../../shared/project-identity.js";
import type { SessionSummary } from "../../hooks/use-sessions.js";
import type { SidebarSurface } from "../../hooks/use-sidebar-items.js";

/** How many recent rows a project's list shows before its "더 보기" row (case 18). Surfaces count like conversations; pinned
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
  const entries: TreeEntry[] = [
    ...sessions.map((session): TreeEntry => ({ kind: "session", key: sessionEntryKey(session.id), session, at: sessionTime(session) })),
    ...surfaces.map((surface): TreeEntry => ({ kind: "surface", key: surfaceEntryKey(surface.tabId), surface, at: surfaceAt(surface.tabId) })),
  ];
  const pinned = (entry: TreeEntry) => entry.kind === "session" && isPinned(entry.session.id);
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => Number(pinned(b.entry)) - Number(pinned(a.entry)) || b.entry.at - a.entry.at || a.index - b.index)
    .map(({ entry }) => entry);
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

/** Group only listed parents in the same project. Missing parents and invalid cycles remain reachable roots. */
export function nestSessionEntries(entries: readonly TreeEntry[]): TreeEntry[] {
  const sessions = new Map(entries.flatMap((entry) => entry.kind === "session" ? [[entry.session.id, entry] as const] : []));
  const parentOf = new Map<string, string>();
  for (const [id, entry] of sessions) {
    const origin = entry.session.family === "subagent" ? entry.session.originSessionId : undefined;
    const parent = origin ? sessions.get(origin) : undefined;
    if (origin && parent && origin !== id && (entry.session.projectRoot === undefined && parent.session.projectRoot === undefined || projectRootEquals(entry.session.projectRoot, parent.session.projectRoot))) parentOf.set(id, origin);
  }
  for (const id of parentOf.keys()) {
    const seen = new Set([id]);
    let next = parentOf.get(id);
    while (next !== undefined) {
      if (seen.has(next)) { parentOf.delete(next); break; }
      seen.add(next);
      next = parentOf.get(next);
    }
  }
  const children = new Map<string, TreeEntry[]>();
  for (const entry of entries) {
    const parent = entry.kind === "session" ? parentOf.get(entry.session.id) : undefined;
    if (parent) children.set(parent, [...(children.get(parent) ?? []), entry]);
  }
  const nest = (entry: TreeEntry): TreeEntry => entry.kind === "session"
    ? { ...entry, children: (children.get(entry.session.id) ?? []).map(nest) }
    : entry;
  return entries.filter((entry) => entry.kind !== "session" || !parentOf.has(entry.session.id)).map(nest);
}

/** The rows under an entry: a conversation's sub-agents. A surface's side chats are the caller's to name (`below`). */
const sessionChildren = (entry: TreeEntry): readonly TreeEntry[] => entry.kind === "session" ? entry.children ?? [] : [];

/** The entry is, or holds somewhere below it, a row that `isActive` names. */
export function entryHoldsActive(
  entry: TreeEntry,
  isActive: (entry: TreeEntry) => boolean,
  below: (entry: TreeEntry) => readonly TreeEntry[] = sessionChildren,
): boolean {
  return isActive(entry) || below(entry).some((child) => entryHoldsActive(child, isActive, below));
}

/** A selected or running descendant must remain visible through every ancestor. */
export function sessionBranchExpanded(entry: Extract<TreeEntry, { kind: "session" }>, selectedId: string | undefined, isRunning: (id: string) => boolean, requested?: boolean): boolean {
  const active = (each: TreeEntry) => each.kind === "session" && (each.session.id === selectedId || isRunning(each.session.id));
  return (entry.children ?? []).some((child) => entryHoldsActive(child, active)) || (requested ?? entry.session.id === selectedId);
}
