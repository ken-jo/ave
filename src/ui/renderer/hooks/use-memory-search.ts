import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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

function memoryListSessions(api: AveApi, project: ProjectIdentity | undefined) {
  const opts = memoryProjectOptions(project);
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
// Each attempt checks the index again in full, so the ones after a lasting refusal are far apart.
const RETRY_DELAYS_MS: Record<Exclude<SessionSearchGap, "off">, readonly number[]> = {
  busy: [1_000, 2_000, 3_000, 5_000],
  unavailable: [2_000, 4_000, 8_000, 16_000, 30_000],
};

/** Memory search hook. Debounces query (200 ms), fires IPC calls, guards post-unmount setState with aliveRef pattern. */
export function useMemorySearch(api: AveApi, currentProject?: ProjectIdentity) {
  const [query, setQuery] = useState("");
  const [summaries, setSummaries] = useState<MemorySummariesResult>();
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [noteCatalog, setNoteCatalog] = useState<NoteResult[]>([]);
  const [sessionCatalog, setSessionCatalog] = useState<SessionResult[]>([]);
  const [noteResults, setNoteResults] = useState<NoteResult[]>([]);
  const [found, setFound] = useState<{ key: string; sessions: SessionResult[]; gap: SessionSearchGap | undefined }>();
  const [notesAnswered, setNotesAnswered] = useState<string>();
  const [loading, setLoading] = useState(false);
  const aliveRef = useRef(true);
  const refreshId = useRef(0);
  const projectKey = `${currentProject?.projectRoot ?? ""}\0${currentProject?.projectName ?? ""}\0${currentProject?.isDefault === true ? "default" : ""}`;
  // Callers build the project on every render; only another project is a change.
  const project = useMemo(() => currentProject, [projectKey]);
  const searchKey = `${projectKey}\0${query}`;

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
        memoryListSessions(api, project),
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
      setNoteResults([]);
    } finally {
      if (aliveRef.current && requestId === refreshId.current) setLoading(false);
    }
  }, [api, project]);

  useEffect(() => {
    void refresh();
    return () => { refreshId.current++; };
  }, [refresh]);

  useEffect(() => api.onMemorySaveResult((event) => {
    if (event.result.status === "saved") void refresh();
  }), [api, refresh]);

  useEffect(() => {
    if (query.trim() === "") {
      setNoteResults(noteCatalog);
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
  }, [query, api, noteCatalog, project, searchKey]);

  useEffect(() => {
    if (query.trim() === "") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const search = async (attempt: number): Promise<void> => {
      let gap: SessionSearchGap | undefined;
      let sessions = NO_SESSIONS;
      try {
        const answer = await memorySearchSessions(api, query, project);
        if ("unanswered" in answer) gap = answer.unanswered;
        else sessions = answer;
      } catch {
        gap = "unavailable";
      }
      if (cancelled) return;
      setFound({ key: searchKey, sessions, gap });
      if (gap === undefined || gap === "off") return;
      const delays = RETRY_DELAYS_MS[gap];
      timer = setTimeout(() => void search(attempt + 1), delays[Math.min(attempt, delays.length - 1)]);
    };
    timer = setTimeout(() => void search(0), SEARCH_DEBOUNCE_MS);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [api, project, query, searchKey]);

  const reset = useCallback(() => {
    setQuery("");
    setNoteResults([]);
    setFound(undefined);
  }, []);

  const searching = query.trim() !== "";
  // Conversations wait for the notes, so that a list never grows above one that is already being read.
  const current = found?.key === searchKey && notesAnswered === searchKey ? found : undefined;
  return {
    query, setQuery, summaries, catalogRevision, noteCatalog, noteResults,
    sessionResults: searching ? current?.sessions ?? NO_SESSIONS : sessionCatalog,
    /** Why conversations have no answer yet; the search repeats itself unless indexing is off. */
    sessionGap: searching ? current?.gap : undefined,
    sessionsLoading: searching ? !current : loading,
    loading, refresh, reset,
  };
}
