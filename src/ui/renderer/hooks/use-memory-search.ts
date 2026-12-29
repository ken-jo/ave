import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { t } from "../../../i18n/runtime.js";
import type { MemorySummariesResult } from "../../../shared/memory-detail.js";
import type { SessionSearchGap } from "../../../shared/session-search.js";
import type { AveApi } from "../types.js";
import type { MemoryKind, MemoryOriginV1, MemorySourceKind } from "../../../memory/memory-manager.js";
import type { ProjectIdentity } from "../../../shared/project-identity.js";

export interface NoteResult {
  kind?: MemoryKind;
  source?: MemorySourceKind;
  origin?: MemoryOriginV1;
  content?: string;
  title: string;
  excerpt: string;
  updatedAt?: string;
  createdAt?: string;
  filename?: string;
  /** Absent on a legacy note without front matter; such a note can be deleted but not fixed by id. */
  id?: string;
  projectRoot?: string;
  projectName?: string;
  /** The MEMORY.md instructions file shown first; it is edited in 지침, not deleted or fixed from here. */
  isIndex?: true;
}

export interface SessionResult {
  sessionId: string;
  title?: string;
  matchedMessage: string;
  timestamp: string;
}

export function memoryProjectOptions(project: ProjectIdentity | undefined) {
  if (!project?.projectRoot) return undefined;
  return {
    projectRoot: project.projectRoot,
    projectName: project.projectName,
    includeUnscoped: project.isDefault === true,
  };
}

export function stripTopHeading(content: string): string {
  return content.replace(/^#\s+.+(?:\r?\n)+/m, "").trim();
}

function memoryIndexResult(content: string | undefined, query = ""): NoteResult[] {
  const trimmed = content?.trim() ?? "";
  if (!trimmed) return [];
  if (query.trim() && !trimmed.toLowerCase().includes(query.trim().toLowerCase())) return [];
  return [{
    filename: "MEMORY.md",
    title: t("useMemorySearch.memoryIndexTitle"),
    excerpt: stripTopHeading(trimmed),
    isIndex: true,
  }];
}

function memoryGetIndex(api: AveApi, project: ProjectIdentity | undefined) {
  const opts = memoryProjectOptions(project);
  return opts ? api.memoryGetIndex(opts) : api.memoryGetIndex();
}

function memoryGetSummaries(api: AveApi, project: ProjectIdentity | undefined) {
  const opts = memoryProjectOptions(project);
  return opts ? api.memoryGetSummaries(opts) : api.memoryGetSummaries();
}

function memoryListSessions(api: AveApi, project: ProjectIdentity | undefined, opening: boolean) {
  const opts = memoryProjectOptions(project);
  if (opening && window.avePlatform?.platform === "win32") return api.memoryListSessions(opts, "search");
  return opts ? api.memoryListSessions(opts) : api.memoryListSessions();
}

function memorySearchEntries(api: AveApi, query: string, project: ProjectIdentity | undefined) {
  const opts = memoryProjectOptions(project);
  return opts ? api.memorySearchEntries(query, opts) : api.memorySearchEntries(query);
}

function memorySearchSessions(api: AveApi, query: string, project: ProjectIdentity | undefined) {
  const opts = memoryProjectOptions(project);
  return opts ? api.memorySearchSessions(query, opts) : api.memorySearchSessions(query);
}

const SEARCH_DEBOUNCE_MS = 200;
const NO_SESSIONS: SessionResult[] = [];
// Each repeat checks the index again in full. After the last one the user decides.
const REPEAT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];

interface MemorySearchOptions {
  /** Whether the conversations are on screen; an unanswered search is only repeated while they are. */
  sessionsVisible?: boolean;
  /** Leaves the notes of a running query as they were answered, so that nothing above another result moves. */
  keepNotes?: boolean;
}

/** Debounce notes and session edits while letting the first visible conversation query start early. */
export function useMemorySearch(api: AveApi, currentProject?: ProjectIdentity, { sessionsVisible = true, keepNotes = false }: MemorySearchOptions = {}) {
  const [query, setQuery] = useState("");
  const [summaries, setSummaries] = useState<MemorySummariesResult>();
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [noteCatalog, setNoteCatalog] = useState<NoteResult[]>([]);
  const [sessionCatalog, setSessionCatalog] = useState<SessionResult[]>([]);
  const [noteResults, setNoteResults] = useState<NoteResult[]>([]);
  const [requested, setRequested] = useState(0);
  const refreshHeld = useRef(false);
  const [loading, setLoading] = useState(false);
  const aliveRef = useRef(true);
  const refreshId = useRef(0);
  const opensOnSessions = useRef(sessionsVisible);
  const projectKey = `${currentProject?.projectRoot ?? ""}\0${currentProject?.projectName ?? ""}\0${currentProject?.isDefault === true ? "default" : ""}`;
  // Callers build the project on every render; only another project is a change.
  const project = useMemo(() => currentProject, [projectKey]);
  // Returning to the same text after an edit starts a new search. A prior
  // answer or retry must not compete with that search for the host's reader.
  const searchKey = useMemo(() => ({ query, project }), [query, project]);
  const [found, setFound] = useState<{ key: typeof searchKey; sessions: SessionResult[]; gap: SessionSearchGap | undefined; repeats: number }>();
  const [notesAnswered, setNotesAnswered] = useState<typeof searchKey>();

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const requestId = ++refreshId.current;
    setLoading(true);
    try {
      const [memoryIndex, summaryResult, sessions] = await Promise.all([
        memoryGetIndex(api, project),
        memoryGetSummaries(api, project),
        memoryListSessions(api, project, requestId === 1 && opensOnSessions.current),
      ]);
      if (!aliveRef.current || requestId !== refreshId.current) return;
      setSummaries(summaryResult);
      const mappedNotes = (summaryResult.ok ? summaryResult.notes : []).map((note) => ({
        ...note,
        filename: note.filename,
        ...(note.id ? { id: note.id } : {}),
        title: note.title,
        excerpt: stripTopHeading(note.content),
        updatedAt: note.updatedAt,
        ...(note.projectRoot ? { projectRoot: note.projectRoot } : {}),
        ...(note.projectName ? { projectName: note.projectName } : {}),
      }));
      const mappedMemory = [...memoryIndexResult(memoryIndex), ...mappedNotes];
      setCatalogRevision((revision) => revision + 1);
      setNoteCatalog(mappedMemory);
      setSessionCatalog(sessions ?? []);
    } catch {
      if (!aliveRef.current || requestId !== refreshId.current) return;
      setSummaries({ ok: false, error: "read-failed" });
      setCatalogRevision((revision) => revision + 1);
      setNoteCatalog([]);
      setSessionCatalog([]);
      if (!keepNotes) setNoteResults([]);
    } finally {
      if (aliveRef.current && requestId === refreshId.current) setLoading(false);
    }
  }, [api, project, keepNotes]);

  useEffect(() => {
    void refresh();
    return () => { refreshId.current++; };
  }, [refresh]);

  const searching = query.trim() !== "";
  const holdNotes = keepNotes && searching;
  useEffect(() => api.onMemorySaveResult((event) => {
    if (event.result.status !== "saved") return;
    if (holdNotes) refreshHeld.current = true;
    else void refresh();
  }), [api, refresh, holdNotes]);

  useEffect(() => {
    if (searching || !refreshHeld.current) return;
    refreshHeld.current = false;
    void refresh();
  }, [searching, refresh]);

  // The initial catalog can arrive after the query has already been answered.
  // In unified search it must neither restart the debounce nor replace those notes.
  const activeCatalog = holdNotes ? undefined : noteCatalog;
  useEffect(() => {
    if (!searching) {
      setNoteResults(activeCatalog ?? []);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (!aliveRef.current) return;
      setLoading(true);
      try {
        const [memoryIndex, notes] = await Promise.all([
          memoryGetIndex(api, project),
          memorySearchEntries(api, query, project),
        ]);
        if (!aliveRef.current || cancelled) return;
        setNoteResults([
          ...memoryIndexResult(memoryIndex, query),
          ...(notes ?? []),
        ]);
      } catch {
        if (!aliveRef.current || cancelled) return;
        setNoteResults([]);
      } finally {
        if (aliveRef.current && !cancelled) {
          setLoading(false);
          setNotesAnswered(searchKey);
        }
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, api, activeCatalog, project, searchKey, searching]);

  const searchSessions = useCallback((repeats: number, delay: number) => {
    let cancelled = false;
    const timer = setTimeout(async () => {
      let gap: SessionSearchGap | undefined;
      let sessions = NO_SESSIONS;
      try {
        const answer = await memorySearchSessions(api, query, project);
        if ("unanswered" in answer) gap = answer.unanswered;
        else sessions = answer;
      } catch {
        gap = "unavailable";
      }
      if (!cancelled) setFound({ key: searchKey, sessions, gap, repeats });
    }, delay);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [api, project, query, searchKey]);

  // A real query can join an in-flight boot check only before it settles.
  // Visibility changes alone must not cancel or resubmit a search.
  const visibleAtRequest = useEffectEvent(() => sessionsVisible);
  const started = useRef(false);
  useEffect(() => {
    if (!searching) {
      started.current = false;
      return;
    }
    // Two Unicode code points, matching the session reader's minimum.
    const first = !started.current && /^../su.test(query.trim());
    if (first) started.current = true;
    return searchSessions(0, first && visibleAtRequest() ? 0 : SEARCH_DEBOUNCE_MS);
  }, [query, searching, searchSessions, requested]);

  useEffect(() => {
    if (!sessionsVisible || found?.key !== searchKey || found.gap === undefined || found.gap === "off") return;
    const delay = REPEAT_DELAYS_MS[found.repeats];
    if (delay !== undefined) return searchSessions(found.repeats + 1, delay);
  }, [found, searchKey, searchSessions, sessionsVisible]);

  const retrySessions = useCallback(() => {
    setFound(undefined);
    setRequested((count) => count + 1);
  }, []);

  const reset = useCallback(() => {
    setQuery("");
    setNoteResults([]);
    setFound(undefined);
  }, []);

  // Conversations wait for the notes, so that a list never grows above one that is already being read.
  const current = found?.key === searchKey && notesAnswered === searchKey ? found : undefined;
  return {
    query, setQuery, summaries, catalogRevision, noteCatalog, noteResults,
    sessionResults: searching ? current?.sessions ?? NO_SESSIONS : sessionCatalog,
    /** Why conversations have no answer yet. */
    sessionGap: searching ? current?.gap : undefined,
    /** Present once the search no longer repeats itself. */
    retrySessions: searching && current?.gap && current.gap !== "off" && current.repeats === REPEAT_DELAYS_MS.length ? retrySessions : undefined,
    sessionsLoading: searching ? !current : loading,
    loading, refresh, reset,
  };
}
