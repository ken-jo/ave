import type { RestoredSubAgentRow } from "./use-workflow-tools.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TileSession } from "../components/chat-group-session-registry.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import type { AveApi } from "../types.js";
import { historyToEntries } from "../utils/history.js";
import { isRefusedChatHistory, type LiveChatHistory, type LiveChatHistoryReply } from "../../../shared/chat-history-types.js";
import { projectRootEquals } from "../../../shared/project-identity.js";
import { A2ATaskState } from "../../../shared/a2a.js";
import {
  SESSION_FAMILIES,
  SESSION_LIST_MAX_LIMIT,
  type SessionKind,
  type SessionListRow,
  type SessionListQuery,
  type SessionListResult,
} from "../../../shared/session-lookup.js";
import { isSessionUnreadable, SESSION_UNREADABLE } from "../../../shared/session-unreadable.js";

/**
 * One conversation the window lists. The row main assembled, under the name
 * the renderer has always called it — `shared/session-lookup.ts` is the shape,
 * so a field added on the wire arrives here without a second declaration to
 * keep in step.
 */
export type SessionSummary = SessionListRow;

export interface SessionProjectSummary {
  projectRoot?: string;
  projectName?: string;
  /** True when projectRoot/projectName reflect the ambient default directory
   *  binding rather than an explicit project selection — see
   *  `chatGetHistory`'s `projectIsDefault` field. Absent (undefined) for
   *  sources that read PERSISTED session metadata (chatSessionHistory) rather
   *  than the live in-memory context, where "no project fields at all" is
   *  already the unambiguous "no explicit project" signal. */
  isDefault?: boolean;
}

function sessionProjectFromHistory(
  history: { projectRoot?: string | null; projectName?: string | null; projectIsDefault?: boolean },
): SessionProjectSummary {
  return {
    ...(history.projectRoot ? { projectRoot: history.projectRoot } : {}),
    ...(history.projectName ? { projectName: history.projectName } : {}),
    ...(history.projectIsDefault ? { isDefault: true } : {}),
  };
}

// Sidebar IPC carries only acyclic records, lists and scalar values.
// Check every field, including nested tab ownership, without serializing the query.
function sameSidebarData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameSidebarData(v, b[i]));
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const k in left) {
    if (Object.hasOwn(left, k) && !sameSidebarData(left[k], Object.hasOwn(right, k) ? right[k] : undefined)) return false;
  }
  for (const k in right) {
    if (Object.hasOwn(right, k) && !Object.hasOwn(left, k) && right[k] !== undefined) return false;
  }
  return true;
}

type Sidebar = NonNullable<SessionListResult["sidebar"]>;

/**
 * The window's list of conversations.
 *
 * Separate from `useCurrentSession` because the two answer to different
 * owners: the LIST describes the window and is the same for every tile, while
 * which session a tile is holding is that tile's own business. Keeping them in
 * one hook meant every tile would have refetched the list, and the sidebar
 * would have had to pick one tile's copy of it to render.
 * Session hydration starts the initial query. Callers refresh after title,
 * deletion and other mutations; spawn and reconnect hints are subscribed here.
 */
export function useSessionList(api: AveApi) {
  const lastSuccess = useRef<Sidebar | undefined>(undefined);
  const [projection, setProjection] = useState<Sidebar>({ rows: [], hiddenRoots: {} });
  // False until main's first answer lands: the empty list before it is not "no conversations", and the first rows that
  // arrive are the restored list, not new ones (Motion row 7: a restored list stays still).
  const [loaded, setLoaded] = useState(false);
  // The latest read refused or threw: a reader that would otherwise say "no conversations" says the list could not be read.
  const [loadFailed, setLoadFailed] = useState(false);
  const options = useRef<NonNullable<SessionListQuery["sidebar"]>>({ rootLimit: 20, expandedParentIds: [] });
  const sequence = useRef(0);
  const lifetime = useRef(0);
  const subscribedApi = useRef(api);
  const refreshQueue = useRef<{ running: Promise<void> | null; pending: boolean }>({ running: null, pending: false });

  const refreshSessions = useCallback((reason?: "mount"): Promise<void> => {
    const queue = refreshQueue.current;
    if (queue.running) {
      // A mounting tile can share the sidebar's read. A mutation or changed
      // list options still need a fresh read after the one already in flight.
      if (reason !== "mount") queue.pending = true;
      return queue.running;
    }
    const epoch = lifetime.current;
    const request = (async () => {
      try {
        do {
          queue.pending = false;
          const issued = ++sequence.current;
          try {
            const result = await api.chatSessions({ families: [...SESSION_FAMILIES], limit: SESSION_LIST_MAX_LIMIT, sidebar: options.current });
            if (epoch === lifetime.current && issued === sequence.current && result.sidebar) {
              if (sameSidebarData(lastSuccess.current, result.sidebar)) continue;
              lastSuccess.current = result.sidebar;
              setProjection(result.sidebar);
              setLoaded(true);
              setLoadFailed(false);
            }
          } catch {
            // A later refresh can retry; until one lands, readers know this one failed.
            if (epoch === lifetime.current && issued === sequence.current) {
              lastSuccess.current = undefined;
              setLoadFailed(true);
            }
          }
        } while (queue.pending && epoch === lifetime.current);
      } finally { queue.running = null; }
    })();
    queue.running = request;
    return request;
  }, [api]);

  const configureSessions = useCallback((next: NonNullable<SessionListQuery["sidebar"]>) => {
    if (sameSidebarData(options.current, next)) return;
    options.current = next;
    void refreshSessions();
  }, [refreshSessions]);

  useEffect(() => {
    if (subscribedApi.current !== api) {
      subscribedApi.current = api;
      lastSuccess.current = undefined;
      setProjection({ rows: [], hiddenRoots: {} });
      setLoaded(false);
      setLoadFailed(false);
      void refreshSessions();
    }
    // A child streams its transcript several times a second. The first frame, tools and state changes refresh
    // immediately. One trailing read covers repeated text and reasoning hints across every child in the window.
    const streaming = new Map<string, string>();
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    const refreshNow = () => {
      clearTimeout(progressTimer);
      progressTimer = undefined;
      void refreshSessions();
    };
    const unsubscribe = api.onAgentSpawnEvent?.((event) => {
      const tail = event.entries?.at(-1);
      if (event.type === "activity" && event.taskState === A2ATaskState.WORKING && event.childSessionId
        && (tail?.kind === "reasoning" || (tail?.kind === "assistant" && tail.phase !== "status")) && tail.streaming) {
        if (streaming.get(event.spawnId) === event.childSessionId) {
          progressTimer ??= setTimeout(refreshNow, 1_000);
          return;
        }
        streaming.set(event.spawnId, event.childSessionId);
      } else {
        streaming.delete(event.spawnId);
      }
      refreshNow();
    });
    const reconnect = () => { streaming.clear(); refreshNow(); };
    window.addEventListener("online", reconnect);
    return () => {
      lifetime.current += 1;
      refreshQueue.current = { running: null, pending: false };
      clearTimeout(progressTimer);
      window.removeEventListener("online", reconnect);
      unsubscribe?.();
    };
  }, [api, refreshSessions]);

  return { sessions: projection.rows, sessionsLoaded: loaded, sessionsLoadFailed: loadFailed, hiddenRoots: projection.hiddenRoots, hasArchived: projection.hasArchived, visibleSurfaceIds: projection.visibleSurfaceIds, refreshSessions, configureSessions };
}

export interface CurrentSessionDeps {
  resetHistoryPage?: (sessionId: string, before?: string, metadata?: LiveChatHistory["historyPage"]) => void;
  cancelHistoryRead?: () => void;
  applyInitialSession?: (entries: ChatEntry[], replay?: LiveChatHistory["replay"], live?: LiveChatHistory["live"]) => void;
  applyLoadedSession?: (entries: ChatEntry[]) => void;
  onLoadedSession?: () => void;
  /**
   * Seed the sub-agent panel from rows the load handlers rebuilt on disk. The
   * panel is otherwise fed only by the live `agent_spawn` event stream, which
   * is empty after a restart. Called on EVERY path that establishes a session's
   * entries, so a restored conversation and a switched-to one behave alike.
   */
  restoreSubAgents?: (rows: readonly RestoredSubAgentRow[]) => void;
  /** Tell the window its list is stale. A fork creates a session, and the sidebar has to learn about it — but the LIST is not
   * this hook's to hold. */
  onSessionsChanged?: (reason?: "mount") => void | Promise<void>;
  /**
   * Whether this tile is the one the window's "main active" state addresses.
   * Only the primary tile resumes that conversation on mount; any other tile
   * starts on its own loop's fresh session. The state is window-scoped, so a
   * second tile resuming it would hold the SAME session id as the primary —
   * two loops flushing their own history to one file, last turn wins.
   */
  resumeWindowActiveSession?: boolean;
  /** Empty live history already verified before mounting a newly created tile. */
  initialHistory?: LiveChatHistory;
  /**
   * The project a non-primary tile's fresh conversation is created under —
   * the window's active one. The sidebar files a conversation by its
   * project, so a tile that started unscoped would show up in the plain
   * "chats" tab while the user is looking at the project's group.
   */
  freshProject?: { projectRoot?: string; projectName?: string };
  /** Main refused the `chatNew` hydration asked for (e.g. the project left the workspace). The loop stays where it was and so
   * does the tile; this says why, so the refusal is not a silently blank tile. */
  onChatNewRefused?: (error: string, retry?: () => void) => void;
  /** The opened chat's saved details were damaged: where the copy of them is. */
  onSavedDetailsCopied?: (sessionId: string, path: string) => void;
  /** A session this tile asked for is held by another chat group — one that may be folded away on a narrow canvas, so the
   * renderer's mounted tiles cannot find it. Returns whether that group was brought forward. */
  focusSessionHolder?: (chatGroupId: string) => boolean;
  /** A session this tile asked for is open on a paired computer. */
  onHeldElsewhere?: (sessionId: string, computer: string) => void;
}

/** Use the tile-bound API and block session loads during streaming; fork truncation uses renderer history indices because
 * backend history omits reasoning/tool rows. */
export function useCurrentSession(api: AveApi, deps: CurrentSessionDeps = {}) {
  const { applyInitialSession, onLoadedSession, restoreSubAgents, onSessionsChanged, focusSessionHolder, onHeldElsewhere } = deps;
  const resumeWindowActiveSession = deps.resumeWindowActiveSession ?? true;
  // Read at hydration time, not a dependency of it: the window's active project changing must not re-hydrate a tile that is
  // holding a conversation.
  const freshProjectRef = useRef(deps.freshProject);
  freshProjectRef.current = deps.freshProject;
  const onChatNewRefusedRef = useRef(deps.onChatNewRefused);
  onChatNewRefusedRef.current = deps.onChatNewRefused;
  const onSavedDetailsCopiedRef = useRef(deps.onSavedDetailsCopied);
  onSavedDetailsCopiedRef.current = deps.onSavedDetailsCopied;
  const [currentSessionId, setCurrentSessionId] = useState(deps.initialHistory?.sessionId ?? "");
  const appliedSessionIdRef = useRef(currentSessionId);
  const sessionVerifiedRef = useRef(Boolean(currentSessionId));
  const sessionChangeRef = useRef<Promise<boolean> | null>(null);
  const [sessionChangePending, setSessionChangePending] = useState(!currentSessionId);
  // A failed read can keep input locked, but must never leave a loading indicator running.
  const [openingSession, setOpeningSession] = useState(false);
  const { resetHistoryPage, cancelHistoryRead } = deps;
  const getAppliedSessionId = useCallback(() => appliedSessionIdRef.current, []);
  const applySessionId = useCallback((sessionId: string, page?: LiveChatHistory["historyPage"]) => {
    resetHistoryPage?.(sessionId, page?.before, page);
    appliedSessionIdRef.current = sessionId;
    setCurrentSessionId(sessionId);
    sessionVerifiedRef.current = Boolean(sessionId);
    if (!sessionChangeRef.current) setSessionChangePending(!sessionId);
  }, [resetHistoryPage]);
  const [currentSessionKind, setCurrentSessionKind] = useState<SessionKind>("main");
  const [currentSessionTitle, setCurrentSessionTitle] = useState<string | undefined>(undefined);
  const [currentSessionProject, setCurrentSessionProject] = useState<SessionProjectSummary>(() => deps.initialHistory ? sessionProjectFromHistory(deps.initialHistory) : {});
  const sessionReadTokenRef = useRef(0);
  const getSessionReadToken = useCallback(() => sessionReadTokenRef.current, []);
  const isSessionChangePending = useCallback((sessionId?: string) =>
    sessionChangeRef.current !== null || !sessionVerifiedRef.current
    || (sessionId !== undefined && sessionId !== appliedSessionIdRef.current),
  []);
  const invalidateSession = useCallback(() => {
    sessionVerifiedRef.current = false;
  }, []);

  // Keep a request to switch tiles from superseding the read for an already accepted session change.
  const runSessionChange = useCallback((change: (isLatest: () => boolean) => Promise<boolean>, opening = false): Promise<boolean> => {
    cancelHistoryRead?.();
    setSessionChangePending(true);
    const run = (): Promise<boolean> => {
      setOpeningSession(opening);
      ++sessionReadTokenRef.current;
      return change(() => sessionChangeRef.current === queued);
    };
    const queued = (sessionChangeRef.current ?? Promise.resolve()).then(run, run).finally(() => {
      if (sessionChangeRef.current !== queued) return;
      sessionChangeRef.current = null;
      setOpeningSession(false);
      setSessionChangePending(!sessionVerifiedRef.current);
    });
    sessionChangeRef.current = queued;
    return queued;
  }, [cancelHistoryRead]);

  /** Resolves to the session id it applied, or null when it applied none. */
  const refreshSessionId = useCallback(async (applyHistory?: (history: LiveChatHistory) => void, excludedSessionId?: string): Promise<string | null> => {
    const token = ++sessionReadTokenRef.current;
    if (!sessionChangeRef.current) setOpeningSession(false);
    let h: LiveChatHistoryReply;
    try {
      h = await api.chatGetHistory();
    } catch {
      return null;
    }
    // A refused read is not a history: apply nothing.
    if (token !== sessionReadTokenRef.current || !h || isRefusedChatHistory(h) || !h.sessionId || h.sessionId === excludedSessionId || !Array.isArray(h.messages)) return null;
    applyHistory?.(h);
    applySessionId(h.sessionId, h.historyPage);
    setCurrentSessionKind(h.sessionKind ?? "main");
    setCurrentSessionTitle(h.sessionTitle);
    setCurrentSessionProject(sessionProjectFromHistory(h));
    return h.sessionId;
  }, [api, applySessionId]);

  const reconcileHeldSession = useCallback((
    applyLoadedSession: (entries: ChatEntry[]) => void,
    beforeApply?: (sessionId: string) => void,
    excludedSessionId?: string,
  ) => refreshSessionId((history) => {
    beforeApply?.(history.sessionId);
    onLoadedSession?.();
    restoreSubAgents?.(history.restoredSubAgents ?? []);
    applyLoadedSession(historyToEntries(history.messages));
    sessionVerifiedRef.current = true;
  }, excludedSessionId), [refreshSessionId, onLoadedSession, restoreSubAgents]);

  const hasInitialHistory = useRef(deps.initialHistory !== undefined);
  const hydrateInitialSession = useCallback(async function hydrate(): Promise<void> {
    if (hasInitialHistory.current || appliedSessionIdRef.current) return;
    const token = ++sessionReadTokenRef.current;
    setOpeningSession(true);
    const refuse = (code: string) => onChatNewRefusedRef.current?.(code, () => {
      if (token === sessionReadTokenRef.current) void hydrate();
    });
    const applyFreshMain = async (
      current: LiveChatHistory,
      project?: { projectRoot?: string; projectName?: string },
    ) => {
      // A loop already on an empty main session is the fresh state — unless the conversation has to be created under a project,
      // which only chatNew records.
      const alreadyUnderProject = !project
        || projectRootEquals(sessionProjectFromHistory(current).projectRoot, project.projectRoot);
      // Only an empty loop reaches here: a held conversation was adopted above.
      if (alreadyUnderProject && (current.sessionKind ?? "main") === "main") {
        applySessionId(current.sessionId);
        setCurrentSessionKind("main");
        setCurrentSessionTitle(undefined);
        setCurrentSessionProject(sessionProjectFromHistory(current));
        restoreSubAgents?.([]);
        applyInitialSession?.([]);
        return;
      }
      const created = await api.chatNew(project);
      if (token !== sessionReadTokenRef.current) return;
      // A refused chatNew left the loop on its old session; emptying the transcript here would show a conversation the loop does
      // not hold.
      if (!created.ok) {
        onChatNewRefusedRef.current?.(created.error);
        return;
      }
      const fresh = await api.chatGetHistory();
      // A refused read names no session; leave the tile as it is rather than apply a missing one.
      if (token !== sessionReadTokenRef.current) return;
      if (isRefusedChatHistory(fresh)) { refuse(fresh.error); return; }
      if (!fresh.sessionId || !Array.isArray(fresh.messages)) { refuse("session-mismatch"); return; }
      applySessionId(fresh.sessionId);
      setCurrentSessionKind("main");
      setCurrentSessionTitle(undefined);
      setCurrentSessionProject(sessionProjectFromHistory(fresh));
      restoreSubAgents?.([]);
      applyInitialSession?.([]);
    };

    try {
      const h = await api.chatGetHistory();
      if (token !== sessionReadTokenRef.current) return;
      // The conversation goes on during the list read. Show what it holds before yielding to that read, or what arrives meanwhile
      // meets an empty tile.
      if (isRefusedChatHistory(h) || !(h.messages?.length > 0 || h.replay || h.live)) {
        const list = onSessionsChanged?.("mount");
        // The active pointer and history come from main independently of the sidebar.
        if (!resumeWindowActiveSession || isRefusedChatHistory(h)) await list;
        else void list?.catch(() => console.warn("[ave] Initial conversation list refresh failed"));
      }
      if (token !== sessionReadTokenRef.current) return;
      if (isRefusedChatHistory(h)) { refuse(h.error); return; }
      if (!h.sessionId || !Array.isArray(h.messages)) { refuse("session-mismatch"); return; }
      // A loop that already holds a conversation is the authority for what its
      // tile shows. This is a mount, not a reset: a tile folded away by chat
      // mode and brought back, or a holder brought forward for the conversation
      // it holds, must show that conversation — the window's main-active
      // pointer may name another one (it never names a routine session).
      // Nothing here touches the persisted main-active state.
      if (h.messages.length > 0 || h.replay || h.live) {
        applySessionId(h.sessionId, h.historyPage);
        setCurrentSessionKind(h.sessionKind ?? "main");
        setCurrentSessionTitle(h.sessionTitle);
        setCurrentSessionProject(sessionProjectFromHistory(h));
        restoreSubAgents?.(h.restoredSubAgents ?? []);
        let { messages, live } = h;
        if (live?.frames.length) {
          // The running step comes with its frames; its rows can be saved by now as well.
          const saved = new Set(messages.flatMap(({ messageId }) => messageId === undefined ? [] : [messageId]));
          // The message that began it is its saved row; one that is not saved yet has no echo of this page to claim.
          const frames = live.frames.filter(({ type, messageId }) => type !== "user_message" || !saved.has(messageId as string))
            .map((frame) => frame.type === "user_message" ? { ...frame, hostSubmitted: true } : frame);
          const running = new Set(frames.map(({ messageId }) => messageId));
          const begun = messages.findIndex(({ messageId }) => messageId !== undefined && running.has(messageId));
          if (begun >= 0) messages = messages.slice(0, begun);
          live = { ...live, frames };
        }
        applyInitialSession?.(historyToEntries(messages), h.replay, live);
        await onSessionsChanged?.("mount");
        return;
      }
      if (!resumeWindowActiveSession) {
        await applyFreshMain(h, freshProjectRef.current);
        return;
      }
      // A fresh chat may stand here, but not without a word: which chat was open, or that chat itself, could not be read.
      const activeState = await api.chatMainActiveState().catch(() => "unreadable" as const);
      if (token !== sessionReadTokenRef.current) return;
      if (activeState === "unreadable") {
        await applyFreshMain(h);
        onChatNewRefusedRef.current?.(SESSION_UNREADABLE);
        return;
      }
      if (!activeState || activeState.mainActiveMode === "fresh" || !activeState.mainActiveSessionId) {
        await applyFreshMain(h);
        return;
      }
      const resumed = await api.chatSessionResume(activeState.mainActiveSessionId);
      if (token !== sessionReadTokenRef.current) return;
      if (!resumed?.ok) {
        if (resumed?.heldBy !== undefined) onHeldElsewhere?.(activeState.mainActiveSessionId, resumed.heldBy);
        await applyFreshMain(h);
        if (resumed?.error && isSessionUnreadable(resumed.error)) onChatNewRefusedRef.current?.(resumed.error);
        return;
      }
      if (resumed.savedDetailsCopy) onSavedDetailsCopiedRef.current?.(activeState.mainActiveSessionId, resumed.savedDetailsCopy);
      const persisted = await api.chatSessionHistory(activeState.mainActiveSessionId);
      if (token !== sessionReadTokenRef.current) return;
      if (!persisted.ok) {
        await applyFreshMain(h);
        return;
      }
      applySessionId(activeState.mainActiveSessionId, persisted.historyPage);
      setCurrentSessionKind("main");
      setCurrentSessionTitle(persisted.sessionTitle);
      setCurrentSessionProject(sessionProjectFromHistory(persisted));
      restoreSubAgents?.(persisted.restoredSubAgents ?? []);
      applyInitialSession?.(sessionHistoryToEntries(persisted));
    } catch {
      if (token === sessionReadTokenRef.current) refuse("session-mismatch");
    } finally {
      if (token === sessionReadTokenRef.current) setOpeningSession(false);
    }
  }, [api, applyInitialSession, applySessionId, restoreSubAgents, onSessionsChanged, resumeWindowActiveSession, onHeldElsewhere]);

  useEffect(() => { void hydrateInitialSession(); }, [hydrateInitialSession]);

  const { applyLoadedSession } = deps;
  useEffect(() => {
    if (!applyLoadedSession) return;
    return api.onChatStream(event => {
      // A replay accepted on completion replaced the session itself. Load its identity and rows together.
      if (event.type !== "done" || event.replayState !== "accepted" || event.route !== "command") return;
      invalidateSession();
      void runSessionChange(async () => {
        const applied = await reconcileHeldSession(applyLoadedSession);
        if (!applied) onChatNewRefusedRef.current?.("session-mismatch");
        return applied !== null;
      });
    });
  }, [api, applyLoadedSession, invalidateSession, reconcileHeldSession, runSessionChange]);

  const handleLoadSession = useCallback(
    async (
      sessionId: string,
      applyLoadedSession: (entries: ChatEntry[]) => void,
      take = false,
    ): Promise<boolean> => runSessionChange(async () => {
      try {
        let res = await (take ? api.chatSessionResume(sessionId, { take }) : api.chatSessionResume(sessionId));
        // The tile that holds it is not in this window any more, as after the page of a paired computer loaded again.
        if (!res?.ok && res?.holderChatGroupId !== undefined) {
          if (focusSessionHolder?.(res.holderChatGroupId)) return true;
          res = await api.chatSessionResume(sessionId, { take: true });
        }
        // The host tells the tile to read itself again.
        if (res?.moved) return true;
        if (!res?.ok) {
          if (res?.heldBy !== undefined) onHeldElsewhere?.(sessionId, res.heldBy);
          if (res?.error && isSessionUnreadable(res.error)) onChatNewRefusedRef.current?.(res.error);
          if (!sessionVerifiedRef.current) {
            if (appliedSessionIdRef.current) await reconcileHeldSession(applyLoadedSession);
            else await hydrateInitialSession();
          }
          return false;
        }
        if (res.savedDetailsCopy) onSavedDetailsCopiedRef.current?.(sessionId, res.savedDetailsCopy);
        invalidateSession();
        const h = await api.chatSessionHistory(sessionId);
        if (h.ok) {
          onLoadedSession?.();
          restoreSubAgents?.(h.restoredSubAgents ?? []);
          applyLoadedSession(sessionHistoryToEntries(h));
          applySessionId(sessionId, h.historyPage);
          setCurrentSessionKind(h.sessionKind ?? "main");
          setCurrentSessionTitle(h.sessionTitle);
          setCurrentSessionProject(sessionProjectFromHistory(h));
          sessionVerifiedRef.current = true;
          return true;
        }
      } catch {
        // The host may have changed the session before its response failed.
        invalidateSession();
      }
      const applied = await reconcileHeldSession(applyLoadedSession);
      return applied === sessionId;
    }, true),
    [api, runSessionChange, invalidateSession, reconcileHeldSession, onLoadedSession, restoreSubAgents, focusSessionHolder, applySessionId, hydrateInitialSession, onHeldElsewhere],
  );

  const handleFork = useCallback(
    async (
      messageId: string,
      entryIdx: number,
      truncateToEntry: (entryIndex: number) => void,
    ): Promise<{ ok: boolean }> => {
      try {
        const res = await api.chatFork(messageId);
        if (res.ok) {
          truncateToEntry(entryIdx);
          await refreshSessionId();
          await onSessionsChanged?.();
          return { ok: true };
        }
        if (res.error && isSessionUnreadable(res.error)) onChatNewRefusedRef.current?.(res.error);
        return { ok: false };
      } catch (err) {
        console.warn("[useSessions] fork failed", err);
        return { ok: false };
      }
    },
    [api, refreshSessionId, onSessionsChanged],
  );

  return {
    currentSessionId,
    getAppliedSessionId,
    currentSessionKind,
    currentSessionTitle,
    currentSessionProject,
    refreshSessionId,
    sessionChangePending,
    openingSession,
    isSessionChangePending,
    invalidateSession,
    runSessionChange,
    reconcileHeldSession,
    getSessionReadToken,
    handleLoadSession,
    handleFork,
  };
}

export function sessionHistoryToEntries(history: Awaited<ReturnType<AveApi["chatSessionHistory"]>>): ChatEntry[] {
  const entries = historyToEntries(history.messages);
  if ((history.preambleChars ?? 0) <= 0) return entries;
  return [
    {
      kind: "session_resume",
      preambleChars: history.preambleChars ?? 0,
    },
    ...entries,
  ];
}

/** Where the user is looking: the focused tile, and whether the conversation surface is on screen at all (Settings and
 * plugin views cover it). */
export interface Attention {
  focusedChatGroupId: string;
  conversationVisible: boolean;
}

/** Mark unseen completed turns only if the tile still holds the same session; do not mark a replacement conversation. */
export function turnsEndedUnseen(
  previous: readonly TileSession[],
  current: readonly TileSession[],
  attention: Attention,
): string[] {
  // "Looking" is a property of the conversation, not the tile, and the user sees its turn end through the focused tile —
  // provided that tile is drawn. A hidden one is mounted only so its turn survives; nobody is watching it.
  const watched = attention.conversationVisible
    ? current.find((tile) =>
      tile.chatGroupId === attention.focusedChatGroupId && !tile.hidden)?.sessionId
    : undefined;
  return turnsEnded(previous, current).filter((sessionId) => sessionId !== watched);
}

/**
 * The conversations whose turn ended between two readings of the tiles,
 * whether or not anyone was looking. A tile that is gone from the reading took
 * its turn with it — that now means closed, since leaving the view keeps the
 * tile mounted and its turn running — and one that moved to another
 * conversation no longer speaks for the turn that ended.
 */
export function turnsEnded(
  previous: readonly TileSession[],
  current: readonly TileSession[],
): string[] {
  const now = new Map(current.map((tile) => [tile.chatGroupId, tile]));
  const ended: string[] = [];
  for (const was of previous) {
    if (!was.streaming || !was.sessionId) continue;
    const tile = now.get(was.chatGroupId);
    if (tile && (tile.streaming || tile.sessionId !== was.sessionId)) continue;
    if (!ended.includes(was.sessionId)) ended.push(was.sessionId);
  }
  return ended;
}

/** Read marks clear on a transition into the conversation; manually marking the visible chat unread must survive until the
 * user leaves and returns. */
export function useTurnAttention(input: {
  tiles: readonly TileSession[];
  attention: Attention;
  isUnread: (sessionId: string) => boolean;
  setUnread: (sessionId: string, unread: boolean) => void | Promise<void>;
  /** Every turn end, seen or not. The window's conversation list is read, not pushed, and a turn is what gives a fresh tile's
   * session a file and a title — without this the list learns about it only by chance. */
  onTurnsEnded?: (sessionIds: readonly string[]) => void | Promise<void>;
}): void {
  const { tiles, attention } = input;
  const { focusedChatGroupId, conversationVisible } = attention;
  const previousTiles = useRef(tiles);
  const latest = useRef(input);
  latest.current = input;

  useEffect(() => {
    const previous = previousTiles.current;
    previousTiles.current = tiles;
    const ended = turnsEnded(previous, tiles);
    if (ended.length > 0) void latest.current.onTurnsEnded?.(ended);
    for (const sessionId of turnsEndedUnseen(previous, tiles, latest.current.attention)) {
      if (!latest.current.isUnread(sessionId)) void latest.current.setUnread(sessionId, true);
    }
  }, [tiles]);

  const focusedSessionId = tiles.find((tile) => tile.chatGroupId === focusedChatGroupId)?.sessionId;
  useEffect(() => {
    if (!conversationVisible || !focusedSessionId) return;
    if (latest.current.isUnread(focusedSessionId)) void latest.current.setUnread(focusedSessionId, false);
  }, [conversationVisible, focusedChatGroupId, focusedSessionId]);
}
