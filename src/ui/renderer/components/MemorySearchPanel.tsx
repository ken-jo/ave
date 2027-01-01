import { EmptyState } from "../../../components/ui/empty-state.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Input } from "../../../components/ui/input.js";
import { Segmented } from "../../../components/ui/segmented.js";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../../../components/ui/tabs.js";
import { ScrollArea } from "../../../components/ui/scroll-area.js";
import { ConversationSearchStatus } from "./ConversationSearchStatus.js";
import { stripTopHeading, memoryProjectOptions, useMemorySearch, type NoteResult, type SessionResult } from "../hooks/use-memory-search.js";
import { MemoryDetailContent, type OpenMemorySession } from "./MemoryDetailContent.js";
import type { MemoryDetailResult, MemoryIdleWorkItem, MemoryListSummary } from "../../../shared/memory-detail.js";
import type { AveApi } from "../types.js";
import { t } from "../../../i18n/runtime.js";
import { useTranslation } from "../../../i18n/react.js";
import { projectRootEquals, type ProjectIdentity } from "../../../shared/project-identity.js";
import { formatRelativeTime, type RelativeTimeLabels } from "../../../shared/format-time.js";
import { shortSessionId } from "../../../shared/session-lookup.js";
import { sessionDisplayTitle } from "../../../shared/suggestions-session.js";
import type { MemoryKind, MemorySourceKind } from "../../../memory/memory-manager.js";
import { SELECTED_ROW_RAISE } from "./sidebar/SelectionPlate.js";
import { guideAnchor } from "../onboarding/surface-guides.js";

const KIND_FILTERS = ["preference", "constraint", "fact", "goal", "reference", "note"] as const satisfies readonly MemoryKind[];
const SOURCE_FILTERS = ["user", "assistant", "import", "capture", "unknown"] as const satisfies readonly (MemorySourceKind | "unknown")[];

const RELATIVE_TIME_LABELS: RelativeTimeLabels = {
  justNow: () => t("memorySearchPanel.justNow"),
  minutesAgo: (minutes) => t("memorySearchPanel.minutesAgo", { minutes }),
  hoursAgo: (hours) => t("memorySearchPanel.hoursAgo", { hours }),
  daysAgo: (days) => t("memorySearchPanel.daysAgo", { days }),
};

/** A memory the user can act on: a managed note, not the MEMORY.md instructions file. */
function isActionable(note: NoteResult): note is NoteResult & { filename: string } {
  return note.isIndex !== true && typeof note.filename === "string";
}

function isGlobalMemory(note: NoteResult): boolean {
  return note.id !== undefined && !note.projectRoot && !note.isIndex;
}

function NoteRow({ note, selected, summary, onSelect }: {
  note: NoteResult;
  selected: boolean;
  summary?: MemoryListSummary;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const origin = summary?.origin;
  const idleSince = summary?.lastUsedAt ?? summary?.createdAt ?? note.createdAt ?? note.updatedAt;
  const idleDays = idleSince ? Math.max(0, Math.floor((Date.now() - Date.parse(idleSince)) / DAY_MS)) : 0;
  const idle = note.id !== undefined && idleDays >= 30;
  const source = origin?.status === "recorded"
    ? t("memorySearchPanel.learnedIn", { title: origin.title || shortSessionId(origin.sessionId) })
    : origin?.status === "unavailable" ? t("memorySearchPanel.originUnavailable") : note.excerpt;
  return <button type="button" aria-pressed={selected} onClick={onSelect}
    className={`w-full min-w-0 rounded-lg border p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${selected ? `border-transparent ${SELECTED_ROW_RAISE}` : "bg-background hover:bg-muted"} ${idle ? "border-dashed text-muted-foreground" : ""}`}>
    <div className="flex min-w-0 items-start gap-2">
      {(summary?.kind ?? note.kind) && <span className="shrink-0 rounded border px-1 text-tiny text-muted-foreground">{t(`memorySearchPanel.kind.${summary?.kind ?? note.kind!}`)}</span>}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2"><span className="min-w-0 truncate text-body-sm font-semibold">{note.title}</span>{isGlobalMemory(note) && <span className="shrink-0 rounded bg-muted px-1 text-tiny text-muted-foreground">{t("memorySearchPanel.global")}</span>}</div>
        <p className="mt-1 truncate text-micro text-muted-foreground">{idle ? `${t("memorySearchPanel.idleDays", { days: idleDays })} · ` : ""}{source}</p>
      </div>
      {summary && !idle && <span className="shrink-0 text-tiny text-muted-foreground">{t("memorySearchPanel.useCount", { count: summary.useCount })}{summary.lastUsedAt ? ` · ${formatRelativeTime(summary.lastUsedAt, RELATIVE_TIME_LABELS)}` : ""}</span>}
    </div>
  </button>;
}

function SessionRow({
  session,
  onOpenSession,
}: {
  session: SessionResult;
  onOpenSession?: OpenMemorySession;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const handleClick = async () => {
    setFailed(false);
    if (!onOpenSession) {
      setExpanded((v) => !v);
      return;
    }
    setLoading(true);
    try {
      const loaded = await onOpenSession(session.sessionId);
      if (loaded === false) {
        setFailed(true);
        setExpanded(true);
      }
    } catch {
      setFailed(true);
      setExpanded(true);
    } finally {
      setLoading(false);
    }
  };

  return (
    <button
      type="button"
      className="group w-full rounded-lg border bg-background px-3 py-3 text-left shadow-e1 transition-shadow hover:shadow-e2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      onClick={() => void handleClick()}
      aria-label={t("memorySearchPanel.openChatAriaLabel", { title: sessionDisplayTitle(session.sessionId, session.title, t) ?? shortSessionId(session.sessionId) })}
    >
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <span className="min-w-0 flex-1 line-clamp-1 text-body-sm font-semibold leading-snug text-foreground">
          {sessionDisplayTitle(session.sessionId, session.title, t) || t("memorySearchPanel.sessionFallbackTitle", { id: shortSessionId(session.sessionId) })}
        </span>
        <span className="shrink-0 text-tiny text-muted-foreground">{formatRelativeTime(session.timestamp, RELATIVE_TIME_LABELS)}</span>
      </div>
      <div className="mt-1 flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 line-clamp-1 font-mono text-tiny text-muted-foreground">
          {shortSessionId(session.sessionId)}
        </span>
        <span className="shrink-0 text-tiny text-muted-foreground">
          {loading ? t("memorySearchPanel.loading") : failed ? t("memorySearchPanel.loadFailed") : onOpenSession ? t("memorySearchPanel.clickToOpen") : t("memorySearchPanel.clickToExpand")}
        </span>
      </div>
      <p className={`mt-1 text-micro text-muted-foreground ${expanded ? "whitespace-pre-wrap break-words" : "line-clamp-1"}`}>
        {session.matchedMessage}
      </p>
    </button>
  );
}

export interface MemorySearchPanelProps {
  api: AveApi;
  project?: ProjectIdentity;
  defaultProject?: ProjectIdentity;
  onStartConversation?: () => Promise<boolean>;
  onOpenSession?: OpenMemorySession;
  /** A search to open with (a memory notice's 보기); a new nonce applies it again. */
  initialQuery?: { text: string; nonce: number } | null;
  /** Open a new chat whose composer asks Ave to fix this memory; false when it could not open. */
  onAskAveToFix: (memory: { id: string; title: string; content: string; projectRoot?: string; projectName?: string }) => Promise<boolean>;
}

/** What idle maintenance did, newest first, each with its undo. Closed until asked for, like the retired list below it. */
function IdleWorkList({ items, busy, onUndo }: { items: MemoryIdleWorkItem[]; busy: boolean; onUndo: (id: string) => void }) {
  const { t, locale } = useTranslation();
  const label = (item: MemoryIdleWorkItem): string => {
    switch (item.kind) {
      case "preferences": return t("memoryIdleWork.preferences");
      case "overview": return t(item.scope === "global" ? "memoryIdleWork.overviewGlobal" : "memoryIdleWork.overviewProject", { count: item.sourceCount });
      case "retired": return t("memoryIdleWork.retired", { title: item.title });
      case "expiry": return t("memoryIdleWork.expiry", { title: item.title, date: new Date(item.expiresAt).toLocaleDateString(locale) });
    }
  };
  return <details className="rounded-md border px-3 py-2 text-micro" data-testid="memory-idle-work">
    <summary className="cursor-pointer font-medium">{t("memoryIdleWork.title", { count: items.length })}</summary>
    <p className="py-1 text-muted-foreground">{t("memoryIdleWork.description")}</p>
    <ul className="max-h-64 space-y-1 overflow-y-auto">
      {items.map((item) => <li key={item.id} data-testid="memory-idle-work-row" data-kind={item.kind} className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1 py-1">
          <span className="font-medium [overflow-wrap:anywhere]">{label(item)}</span>
          {item.kind === "retired" && item.reason && <span className="text-muted-foreground"> · {item.reason}</span>}
          <time dateTime={item.at} className="text-muted-foreground"> · {new Date(item.at).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })}</time>
          {item.kind === "preferences" && <ul className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
            {item.removed.map((line) => <li key={`-${line}`}>− {line}</li>)}
            {item.added.map((line) => <li key={`+${line}`}>+ {line}</li>)}
          </ul>}
        </div>
        {item.undone
          ? <span className="shrink-0 py-1 text-muted-foreground">{t("memoryIdleWork.undone")}</span>
          : <Button size="sm" variant="ghost" disabled={busy} aria-label={t("memoryIdleWork.undoAriaLabel", { change: label(item) })}
              onClick={() => onUndo(item.id)}>{t("memoryIdleWork.undo")}</Button>}
      </li>)}
    </ul>
  </details>;
}

/** 최근 저장: memories saved in the last week, newest first. */
const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_WINDOW_MS = 7 * DAY_MS;
const RECENT_LIMIT = 5;

type PanelToast =
  /** `undoFailed`: the last undo could not write; the host kept the token, so the same button tries again. */
  | { kind: "deleted"; title: string; undoToken?: string; undoFailed?: true }
  | { kind: "message"; text: string };

export function MemorySearchPanel({ api, project, defaultProject, onStartConversation, onOpenSession, initialQuery, onAskAveToFix }: MemorySearchPanelProps) {
  const { t, locale } = useTranslation();
  const [tab, setTab] = useState("notes");
  const { query, setQuery, summaries, catalogRevision, noteCatalog, noteResults, sessionResults, sessionGap, sessionsLoading, sessionsDelayed, retrySessions, loading, refresh } = useMemorySearch(api, project, { sessionsVisible: tab === "sessions" });
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<PanelToast | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [sort, setSort] = useState<"recent" | "kind" | "origin">("recent");
  const [scope, setScope] = useState<"all" | "project" | "global">("all");
  const [kindFilter, setKindFilter] = useState<MemoryKind | null>(null);
  const [sourceFilter, setSourceFilter] = useState<MemorySourceKind | "unknown" | null>(null);
  const [originFilter, setOriginFilter] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, MemoryDetailResult>>({});
  const [detailRetry, setDetailRetry] = useState(0);
  const projectKey = `${project?.projectRoot ?? ""}\0${project?.projectName ?? ""}\0${project?.isDefault === true}`;
  const detailCache = useRef({ projectKey, catalogRevision, entries: {} as Record<string, MemoryDetailResult> });
  const summaryById = useMemo(() => new Map(summaries?.ok ? summaries.entries.map((entry) => [entry.id, entry]) : []), [summaries]);
  const selected = noteCatalog.find((note) => (note.filename ?? note.title) === selectedKey)
    ?? noteResults.find((note) => (note.filename ?? note.title) === selectedKey);
  const globalNotes = noteCatalog.filter(isGlobalMemory);
  const localNotes = noteCatalog.filter((note) => !note.isIndex && !isGlobalMemory(note));
  const filtersActive = kindFilter !== null || sourceFilter !== null;
  const projectEmpty = !!project?.projectRoot && localNotes.length === 0 && !query.trim() && scope !== "global" && !filtersActive && !originFilter;
  const scopedNotes = noteResults.filter((note) =>
    (!originFilter || note.origin?.sessionId === originFilter)
    && (scope === "global" ? isGlobalMemory(note) : scope === "project" ? !isGlobalMemory(note) : true));
  const filterNotes = scopedNotes.filter((note) => !note.isIndex);
  const matchesKind = (note: NoteResult) => kindFilter === null || (note.kind ?? "note") === kindFilter;
  const matchesSource = (note: NoteResult) => sourceFilter === null || (note.source ?? "unknown") === sourceFilter;
  const visibleNotes = scopedNotes.filter((note) =>
    (!filtersActive || !note.isIndex) && matchesKind(note) && matchesSource(note)
    && (!projectEmpty || !isGlobalMemory(note)))
    .sort((a, b) => {
      if (sort === "kind") return (a.kind ?? "note").localeCompare(b.kind ?? "note");
      const aSummary = a.id ? summaryById.get(a.id) : undefined;
      const bSummary = b.id ? summaryById.get(b.id) : undefined;
      if (sort === "origin") {
        const sourceTitle = (entry: MemoryListSummary | undefined) => entry?.origin.status === "recorded" ? entry.origin.title ?? entry.origin.sessionId : "";
        return sourceTitle(aSummary).localeCompare(sourceTitle(bSummary));
      }
      return Date.parse(bSummary?.lastUsedAt ?? "1970-01-01") - Date.parse(aSummary?.lastUsedAt ?? "1970-01-01");
    });

  useEffect(() => {
    if (detailCache.current.projectKey !== projectKey || detailCache.current.catalogRevision !== catalogRevision) {
      detailCache.current = { projectKey, catalogRevision, entries: {} };
      setDetails({});
    }
    const id = selected?.id;
    if (!id) return;
    const cache = detailCache.current;
    if (cache.entries[id]?.ok) return;
    void api.memoryGetDetail(id, memoryProjectOptions(project)).then(
      (detail) => {
        if (detailCache.current !== cache) return;
        cache.entries[id] = detail;
        setDetails({ ...cache.entries });
      },
      () => {
        if (detailCache.current !== cache) return;
        cache.entries[id] = { ok: false, error: "read-failed" };
        setDetails({ ...cache.entries });
      },
    );
  }, [api, selected?.id, projectKey, catalogRevision, detailRetry]);

  useEffect(() => {
    setOriginFilter(null);
    setSelectedKey(null);
    setScope("all");
    setKindFilter(null);
    setSourceFilter(null);
  }, [projectKey]);

  useEffect(() => {
    if (initialQuery) {
      setQuery(initialQuery.text);
      setOriginFilter(null);
      setScope("all");
      setKindFilter(null);
      setSourceFilter(null);
    }
  }, [initialQuery, setQuery]);

  const recent = useMemo(() => {
    const since = Date.now() - RECENT_WINDOW_MS;
    return noteCatalog.filter((note) => isActionable(note) && note.updatedAt && Date.parse(note.updatedAt) >= since)
      .sort((a, b) => Date.parse(b.updatedAt!) - Date.parse(a.updatedAt!)).slice(0, RECENT_LIMIT);
  }, [noteCatalog]);
  const selectNote = (note: NoteResult) => {
    setSelectedKey(note.filename ?? note.title);
    if (note.id && details[note.id]?.ok === false) setDetailRetry((retry) => retry + 1);
  };
  const startConversation = async () => {
    setBusy(true);
    try {
      if (await onStartConversation?.() === false) setToast({ kind: "message", text: t("memorySearchPanel.startConversationFailed") });
    } catch {
      setToast({ kind: "message", text: t("memorySearchPanel.startConversationFailed") });
    } finally { setBusy(false); }
  };

  const handleDelete = async (note: NoteResult & { filename: string }) => {
    setBusy(true);
    try {
      const opts = memoryProjectOptions(project);
      const result = opts ? await api.memoryDeleteEntry(note.filename, opts) : await api.memoryDeleteEntry(note.filename);
      if (!result.ok) {
        setToast({ kind: "message", text: t("memorySaveNotice.panelDeleteFailed", { title: note.title }) });
        return;
      }
      setToast({ kind: "deleted", title: note.title, ...(result.undoToken ? { undoToken: result.undoToken } : {}) });
      await refresh();
    } catch {
      setToast({ kind: "message", text: t("memorySaveNotice.panelDeleteFailed", { title: note.title }) });
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreRetired = async (retiredFile: string, title: string) => {
    setBusy(true);
    try {
      const opts = memoryProjectOptions(project);
      const result = opts ? await api.memoryRestoreRetired(retiredFile, opts) : await api.memoryRestoreRetired(retiredFile);
      setToast({
        kind: "message",
        text: result.ok
          ? t("memorySearchPanel.retiredRestored", { title })
          : result.error === "conflict"
            ? t("memorySearchPanel.retiredRestoreConflict", { title })
            : t("memorySearchPanel.retiredRestoreFailed", { title }),
      });
      if (result.ok) await refresh();
    } catch {
      setToast({ kind: "message", text: t("memorySearchPanel.retiredRestoreFailed", { title }) });
    } finally {
      setBusy(false);
    }
  };

  const handleUndoIdleWork = async (id: string) => {
    setBusy(true);
    try {
      const answer = await api.memoryUndo(id);
      setToast({
        kind: "message",
        text: answer.ok ? t("memoryIdleWork.undoDone")
          : answer.error === "changed" ? t("memoryIdleWork.undoChanged") : t("memoryIdleWork.undoFailed"),
      });
      await refresh();
    } catch {
      setToast({ kind: "message", text: t("memoryIdleWork.undoFailed") });
    } finally {
      setBusy(false);
    }
  };

  const handleUndoDelete = async (title: string, token: string) => {
    setBusy(true);
    const retryable = () => setToast({ kind: "deleted", title, undoToken: token, undoFailed: true });
    try {
      const answer = await api.memoryUndo(token);
      // Only a write that failed keeps the token for another try; a refused token would be refused again.
      if (!answer.ok && answer.error === "write-failed") {
        retryable();
        return;
      }
      setToast({
        kind: "message",
        text: answer.ok
          ? t("memorySaveNotice.panelRestored", { title })
          : answer.error === "changed"
            ? t("memorySaveNotice.panelNotRestored")
            : t("memorySaveNotice.panelUndoExpired"),
      });
      await refresh();
    } catch {
      retryable();
    } finally {
      setBusy(false);
    }
  };

  const handleAskAveToFix = async (note: NoteResult & { id: string }) => {
    const opened = await onAskAveToFix({
      id: note.id,
      title: note.title,
      content: note.content ? stripTopHeading(note.content) : note.excerpt,
      ...(note.projectRoot ? { projectRoot: note.projectRoot } : {}),
      ...(note.projectName ? { projectName: note.projectName } : {}),
    });
    if (!opened) setToast({ kind: "message", text: t("memorySaveNotice.askAveToFixBusy") });
  };
  if (summaries && !summaries.ok) {
    return (
      <div className="mx-auto w-full max-w-6xl" data-testid="memory-search-panel">
        <p role="alert" className="text-micro ave-mark-destructive">{t("memorySearchPanel.summaryFailed")}</p>
      </div>
    );
  }
  return (
    <div
      className="@container mx-auto flex min-h-0 min-w-0 flex-1 w-full max-w-6xl flex-col overflow-hidden"
      data-testid="memory-search-panel"
    >
      <p className="pb-4 text-body-sm text-muted-foreground">{t("memorySearchPanel.panelDescription")}</p>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
        <Input
          {...guideAnchor("memory-search")}
          placeholder={t("memorySearchPanel.searchPlaceholder")}
          value={query}
          onChange={(e) => { setQuery(e.target.value); setOriginFilter(null); }}
          className="text-body-sm"
          aria-label={t("memorySearchPanel.searchAriaLabel")}
        />
        {toast ? (
          <div role="status" className="flex min-w-0 items-center gap-2 rounded-md border px-3 py-2 text-micro" data-testid="memory-panel-toast">
            <span className="min-w-0 flex-1 truncate">
              {toast.kind === "deleted"
                ? toast.undoFailed
                  ? t("memorySaveNotice.undoFailed", { title: toast.title })
                  : t("memorySaveNotice.panelDeleted", { title: toast.title })
                : toast.text}
            </span>
            {toast.kind === "deleted" && toast.undoToken ? (
              <button
                type="button"
                className="shrink-0 font-medium hover:underline disabled:opacity-50"
                disabled={busy}
                onClick={() => void handleUndoDelete(toast.title, toast.undoToken!)}
              >
                {toast.undoFailed ? t("memorySaveNotice.retry") : t("memorySaveNotice.undo")}
              </button>
            ) : null}
            <button type="button" className="shrink-0 text-muted-foreground" aria-label={t("memorySaveNotice.dismiss")} onClick={() => setToast(null)}>
              ×
            </button>
          </div>
        ) : null}
        {summaries?.ok && (summaries.incomplete || summaries.limited) && <p role="status" className="text-micro text-muted-foreground">{t("memorySearchPanel.useIncomplete")}</p>}
        {summaries?.ok && summaries.heldOut && summaries.heldOut.length > 0 && <p role="status" className="text-micro text-muted-foreground" data-testid="memory-held-out">
          {t("memorySearchPanel.heldOut", { count: summaries.heldOut.length, titles: summaries.heldOut.map((note) => note.title).join(", ") })}
        </p>}
        {summaries?.ok && summaries.idleWork && <IdleWorkList items={summaries.idleWork} busy={busy} onUndo={(id) => void handleUndoIdleWork(id)} />}
        {summaries?.ok && summaries.retired && summaries.retired.length > 0 && <details className="rounded-md border px-3 py-2 text-micro" data-testid="memory-retired">
          <summary className="cursor-pointer font-medium">{t("memorySearchPanel.retiredTitle", { count: summaries.retired.length })}</summary>
          <p className="py-1 text-muted-foreground">{t("memorySearchPanel.retiredDescription")}</p>
          <ul className="space-y-1">
            {summaries.retired.map((item) => <li key={item.retiredFile} className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium">{item.title}</span>
                <span className="text-muted-foreground"> · {item.decidedBy === "expired" ? t("memorySearchPanel.retiredExpired") : item.reason ?? t("memorySearchPanel.retiredByManager")}</span>
                {item.retiredAt && <time dateTime={item.retiredAt} className="text-muted-foreground"> · {new Date(item.retiredAt).toLocaleDateString(locale)}</time>}
              </span>
              <Button size="sm" variant="ghost" disabled={busy} aria-label={t("memorySearchPanel.retiredRestoreAriaLabel", { title: item.title })}
                onClick={() => void handleRestoreRetired(item.retiredFile, item.title)}>{t("memorySearchPanel.retiredRestore")}</Button>
            </li>)}
          </ul>
        </details>}
        {summaries?.ok && <section className="grid grid-cols-2 gap-2 @[700px]:grid-cols-3" aria-label={t("memorySearchPanel.scopes")}>
          <button type="button" aria-pressed={scope !== "global"} className={`min-w-0 rounded-lg border p-3 text-left ${scope !== "global" ? `border-transparent ${SELECTED_ROW_RAISE}` : ""}`} onClick={() => { setScope(scope === "project" ? "all" : "project"); setSelectedKey(null); }}>
            <span className="flex justify-between gap-2 text-micro font-semibold"><span className="truncate">{project?.projectName ?? t("memorySearchPanel.currentProject")}</span><span>{summaries.scopeCounts.project}</span></span>
            <span className="mt-1 block text-tiny text-muted-foreground">{t("memorySearchPanel.projectScopeDescription")}</span>
          </button>
          <button type="button" aria-pressed={scope !== "project"} className={`min-w-0 rounded-lg border p-3 text-left ${scope !== "project" ? `border-transparent ${SELECTED_ROW_RAISE}` : ""}`} onClick={() => { setScope(scope === "global" ? "all" : "global"); setSelectedKey(null); }}>
            <span className="flex justify-between gap-2 text-micro font-semibold"><span>{t("memorySearchPanel.global")}</span><span>{summaries.scopeCounts.global}</span></span>
            <span className="mt-1 block text-tiny text-muted-foreground">{t("memorySearchPanel.globalScopeDescription")}</span>
          </button>
          {defaultProject && !projectRootEquals(defaultProject.projectRoot, project?.projectRoot) && <div className="min-w-0 rounded-lg border p-3 text-left text-muted-foreground">
            <span className="flex justify-between gap-2 text-micro font-semibold"><span>{t("memorySearchPanel.defaultProject")}</span><span>{summaries.scopeCounts.defaultProject}</span></span>
            <span className="mt-1 block text-tiny">{t("memorySearchPanel.defaultScopeDescription")}</span>
            {!summaries.scopeCounts.defaultProjectApplicable && <span className="block text-tiny">{t("memorySearchPanel.notAppliedHere")}</span>}
          </div>}
        </section>}
        {recent.length > 0 && !query.trim() && !filtersActive && !originFilter ? (
          <section className="min-w-0 rounded-lg border bg-muted/(--opacity-subtle) p-3" aria-label={t("memorySaveNotice.recentTitle")} data-testid="memory-recent-strip">
            <h3 className="pb-2 text-micro font-semibold">{t("memorySaveNotice.recentTitle")} {recent.length} <span className="font-normal text-muted-foreground">{t("memorySearchPanel.recentDescription")}</span></h3>
            <ul className="space-y-1">
              {recent.map((note) => {
                const summary = note.id ? summaryById.get(note.id) : undefined;
                return <li key={note.filename}>
                  <button type="button" className="flex w-full min-w-0 items-center gap-3 rounded-md px-1 py-1 text-left hover:bg-muted" onClick={() => selectNote(note)}>
                    <span className="min-w-0 flex-1"><span className="block truncate text-micro font-medium">{note.title}</span>
                      {summary?.origin.status === "recorded" && <span className="block truncate text-tiny text-muted-foreground">{summary.origin.title || shortSessionId(summary.origin.sessionId)}</span>}
                    </span>
                    <span className="shrink-0 text-tiny text-muted-foreground">{formatRelativeTime(note.updatedAt!, RELATIVE_TIME_LABELS)}</span>
                  </button>
                </li>;
              })}
            </ul>
          </section>
        ) : null}
        <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <TabsList className="w-full">
            <TabsTrigger value="notes" className="flex-1 gap-1.5">
              {t("memorySearchPanel.notesTab")}
              {visibleNotes.length > 0 && (
                <span className="inline-flex items-center rounded-full bg-primary px-1.5 py-0.5 text-tiny font-semibold leading-none text-primary-foreground">
                  {visibleNotes.length}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger value="sessions" className="flex-1 gap-1.5">
              {t("memorySearchPanel.sessionsTab")}
              {sessionResults.length > 0 && (
                <span className="inline-flex items-center rounded-full bg-primary px-1.5 py-0.5 text-tiny font-semibold leading-none text-primary-foreground">
                  {sessionResults.length}
                </span>
              )}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="notes" className="mt-2 flex-1 min-h-0 overflow-hidden rounded-lg border data-[state=active]:flex data-[state=active]:flex-col">
            <div className="space-y-2 border-b p-3">
              <fieldset className="flex min-w-0 flex-wrap items-center gap-1">
                <legend className="sr-only">{t("memorySearchPanel.filterKind")}</legend>
                <span aria-hidden="true" className="mr-1 text-micro text-muted-foreground">{t("memorySearchPanel.filterKind")}</span>
                {[null, ...KIND_FILTERS].map((value) => <Button key={value ?? "all"} size="sm" variant={kindFilter === value ? "secondary" : "ghost"} aria-pressed={kindFilter === value}
                  onClick={() => { setKindFilter(value); setSelectedKey(null); }}>
                  {value ? t(`memorySearchPanel.kind.${value}`) : t("memorySearchPanel.filterAll")} <span className="ml-1 tabular-nums text-muted-foreground">{filterNotes.filter((note) => matchesSource(note) && (value === null || (note.kind ?? "note") === value)).length}</span>
                </Button>)}
              </fieldset>
              <fieldset className="flex min-w-0 flex-wrap items-center gap-1">
                <legend className="sr-only">{t("memorySearchPanel.filterSource")}</legend>
                <span aria-hidden="true" className="mr-1 text-micro text-muted-foreground">{t("memorySearchPanel.filterSource")}</span>
                {[null, ...SOURCE_FILTERS].map((value) => <Button key={value ?? "all"} size="sm" variant={sourceFilter === value ? "secondary" : "ghost"} aria-pressed={sourceFilter === value}
                  onClick={() => { setSourceFilter(value); setSelectedKey(null); }}>
                  {value ? t(`memorySearchPanel.source.${value}`) : t("memorySearchPanel.filterAll")} <span className="ml-1 tabular-nums text-muted-foreground">{filterNotes.filter((note) => matchesKind(note) && (value === null || (note.source ?? "unknown") === value)).length}</span>
                </Button>)}
              </fieldset>
              {originFilter && <Button size="sm" variant="outline" onClick={() => setOriginFilter(null)}>{t("memorySearchPanel.clearOriginFilter")}</Button>}
            </div>
            {noteResults.length > 0 && !loading && (
              <div className="flex items-center rounded-t-lg border-b bg-muted/(--opacity-medium) px-3 py-2">
                <span className="flex-1 text-micro font-semibold text-muted-foreground">{t("memorySearchPanel.notesTab")}</span>
                <Segmented
                  aria-label={t("memorySearchPanel.sortLabel")}
                  value={sort}
                  onValueChange={setSort}
                  size="sm"
                  wrap
                  options={(["recent", "kind", "origin"] as const).map((value) => ({ value, label: t(`memorySearchPanel.sort.${value}`) }))}
                />
              </div>
            )}
            <div className="flex flex-1 min-h-0 min-w-0">
            <ScrollArea className={selected ? "h-full min-w-0 flex-1 hidden @[850px]:block" : "h-full min-w-0 flex-1"}>
              <div className="flex flex-col gap-2 p-3">
                {loading ? (
                  <p className="py-4 text-micro text-muted-foreground">{t("memorySearchPanel.searching")}</p>
                ) : visibleNotes.length === 0 && (filtersActive || originFilter) ? (
                  <EmptyState align="center" className="px-4 py-8" title={t("memorySearchPanel.noFilterResults")}
                    action={{ label: t("memorySearchPanel.clearFilters"), onClick: () => { setKindFilter(null); setSourceFilter(null); setOriginFilter(null); } }} />
                ) : (projectEmpty || visibleNotes.filter((note) => !note.isIndex).length === 0) && !query.trim() ? (
                  <EmptyState align="center" className="min-h-64 px-4 py-8" title={t("memorySearchPanel.noNotesEmpty")}
                    titleClassName="max-w-[38rem] text-body-sm leading-normal break-keep text-balance"
                    action={{ label: t("memorySearchPanel.startConversation"), disabled: busy || !onStartConversation, onClick: () => void startConversation() }} />
                ) : visibleNotes.length === 0 ? <p className="py-4 text-micro text-muted-foreground">{t("memorySearchPanel.noResults")}</p> : (
                  visibleNotes.map((note, index) => {
                    const summary = note.id ? summaryById.get(note.id) : undefined;
                    return <div key={(note.filename ?? note.title) + note.updatedAt}>
                      {sort === "origin" && (index === 0 || note.origin?.sessionId !== visibleNotes[index - 1]?.origin?.sessionId) && <h3 className="pb-2 pt-3 text-micro font-medium text-muted-foreground">{summary?.origin.status === "recorded" ? summary.origin.title || shortSessionId(summary.origin.sessionId) : summary?.origin.status === "unavailable" ? t("memorySearchPanel.originUnavailable") : t("memorySearchPanel.noOrigin")}</h3>}
                      <NoteRow note={note} selected={(note.filename ?? note.title) === selectedKey} summary={summary} onSelect={() => selectNote(note)} />
                    </div>;
                  })
                )}
              </div>
            </ScrollArea>
            {projectEmpty && !selected && globalNotes.length > 0 && <ScrollArea className="h-full min-w-0 flex-1 border-l">
              <aside className="space-y-3 p-4" aria-label={t("memorySearchPanel.globalMemories")}>
                <h2 className="text-micro font-semibold">{t("memorySearchPanel.globalMemories")} {globalNotes.length}</h2>
                <p className="text-micro text-muted-foreground">{t("memorySearchPanel.globalMemoryExplanation")}</p>
                <ul className="space-y-2">{globalNotes.map((note) => <li key={note.filename}><NoteRow note={note} selected={false} summary={note.id ? summaryById.get(note.id) : undefined} onSelect={() => selectNote(note)} /></li>)}</ul>
                <Button size="sm" variant="ghost" onClick={() => setScope("global")}>{t("memorySearchPanel.manageGlobal")}</Button>
              </aside>
            </ScrollArea>}
            {selected && <ScrollArea className="h-full min-w-0 flex-1 border-l">
              <aside className="space-y-4 p-4" aria-label={t("memorySearchPanel.detailLabel", { title: selected.title })}>
                <Button size="sm" variant="ghost" onClick={() => setSelectedKey(null)}>{t("memorySearchPanel.backToList")}</Button>
                <div className="space-y-2">
                  <h2 className="break-words text-body font-semibold">{selected.title}</h2>
                  <p className="whitespace-pre-wrap break-words text-body-sm">{selected.content ? stripTopHeading(selected.content) : selected.excerpt}</p>
                  {isActionable(selected) && <div className="flex flex-wrap gap-2">
                    {selected.id && <Button size="sm" variant="outline" disabled={busy} aria-label={t("memorySaveNotice.askAveToFixAriaLabel", { title: selected.title })} onClick={() => void handleAskAveToFix({ ...selected, id: selected.id! })}>{t("memorySaveNotice.askAveToFix")}</Button>}
                    <Button size="sm" variant="outline" disabled={busy} aria-label={t("memorySaveNotice.deleteAriaLabel", { title: selected.title })} onClick={() => void handleDelete(selected)}>{t("memorySaveNotice.delete")}</Button>
                  </div>}
                </div>
                {selected.id && <MemoryDetailContent key={selected.id} detail={details[selected.id]} onOpenSession={onOpenSession} onSameOrigin={(sessionId) => { setQuery(""); setOriginFilter(sessionId); setSelectedKey(null); }} />}
              </aside>
            </ScrollArea>}
            </div>
          </TabsContent>
          <TabsContent value="sessions" className="mt-2 flex-1 min-h-0 overflow-hidden rounded-lg border">
            {sessionResults.length > 0 && !sessionsLoading && (
              <div className="flex items-center rounded-t-lg border-b bg-muted/(--opacity-medium) px-3 py-2">
                <span className="text-micro font-semibold uppercase tracking-wider text-muted-foreground">
                  {t("memorySearchPanel.sessionsTab")}
                </span>
              </div>
            )}
            <ScrollArea className="h-full pr-2">
              <div className="flex flex-col gap-2 p-3">
                <ConversationSearchStatus loading={sessionsLoading} delayed={sessionsDelayed} gap={sessionGap} found={query.trim() ? sessionResults.length : undefined} onRetry={retrySessions} />
                {sessionsDelayed ? null : sessionsLoading ? (
                  <p className="py-4 text-micro text-muted-foreground">{t("memorySearchPanel.searching")}</p>
                ) : sessionGap ? null : sessionResults.length === 0 ? (
                  <EmptyState className="px-0 py-4" title={query === "" ? t("memorySearchPanel.noSessionsEmpty") : t("memorySearchPanel.noResults")} />
                ) : (
                  sessionResults.map((s) => (
                    <SessionRow
                      key={s.sessionId + s.timestamp}
                      session={s}
                      onOpenSession={onOpenSession}
                    />
                  ))
                )}
              </div>
            </ScrollArea>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}
