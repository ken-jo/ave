import { EmptyState } from "../../../components/ui/empty-state.js";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import { BookMarked, Clock3, FileText, Repeat2, Search, Pin, X } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Input } from "../../../components/ui/input.js";
import { Badge } from "../../../components/ui/badge.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import type { RoutineRecord } from "../../../shared/routines-types.js";
import type { StarredItem } from "../hooks/use-starred.js";
import type { SessionSummary } from "../hooks/use-sessions.js";
import { contentMatch, matchingResult, searchExcerpt, type ToolExcerpts } from "../state/transcript-find.js";
import { ConversationSearchStatus } from "./ConversationSearchStatus.js";
import { useMemorySearch } from "../hooks/use-memory-search.js";
import type { AveApi } from "../types.js";
import type { ProjectIdentity } from "../../../shared/project-identity.js";
import { highlightText, SEARCH_MATCH_CLASS } from "../utils/html-preview.js";
import type { t } from "../../../i18n/runtime.js";
import { useTranslation } from "../../../i18n/react.js";
import { formatMediumDateTime } from "../../../shared/format-time.js";
import { shortSessionId } from "../../../shared/session-lookup.js";
import { sessionDisplayTitle } from "../../../shared/suggestions-session.js";

type ConversationMatch = {
  entryIndex: number;
  matchIndex: number;
  role: string;
  entry: Extract<ChatEntry, { kind: "user" | "assistant" | "reasoning" | "tool_group" }>;
};

export interface UnifiedSearchPanelProps {
  api: AveApi;
  open: boolean;
  query: string;
  caseSensitive: boolean;
  extended?: boolean;
  onToggleExtended: () => void;
  progress?: number;
  entries: ChatEntry[];
  conversationMatches: number[];
  toolExcerpts?: ToolExcerpts;
  currentConversationMatch: number;
  sessions: SessionSummary[];
  project?: ProjectIdentity;
  starred: StarredItem[];
  onChangeQuery: (value: string) => void;
  onToggleCase: () => void;
  onNextConversationMatch: () => void;
  onPrevConversationMatch: () => void;
  onJumpToConversationMatch: (matchIndex: number) => void;
  onOpen: () => void;
  onClose: () => void;
  onLoadSession: (sessionId: string, starRank?: number) => void | boolean | Promise<void | boolean>;
  onOpenMemoryView: () => void;
  onOpenRoutinesView: () => void;
}

function firstMatches<T>(items: readonly T[], text: (item: T) => string, needle: string, caseSensitive: boolean): T[] {
  if (!needle) return items.slice(0, 8);
  const results: T[] = [];
  for (const item of items) {
    const value = text(item);
    if (!(caseSensitive ? value : value.toLowerCase()).includes(needle)) continue;
    results.push(item);
    if (results.length === 8) break;
  }
  return results;
}

function previewText(text: string, max = 180): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

// New search pages and stream updates can leave every visible hit unchanged.
// Reuse its excerpt until the immutable entry or the search options change.
const ConversationPreview = memo(function ConversationPreview({ entry, query, sensitive, excerpts }: {
  entry: ConversationMatch["entry"];
  query: string;
  sensitive: boolean;
  excerpts?: ToolExcerpts;
}) {
  let excerpt = excerpts?.get(entry);
  if (!excerpt) {
    const result = entry.kind === "tool_group" ? matchingResult(entry, query, sensitive) :
      { text: entry.text, hit: contentMatch(entry.text, query.trim(), sensitive) };
    if (!result?.hit) return previewText(result?.text ?? "");
    excerpt = searchExcerpt(result.text, result.hit);
  }
  return <>{excerpt.before}<mark className={SEARCH_MATCH_CLASS}>{excerpt.match}</mark>{excerpt.after}</>;
});

function routineTitle(routine: RoutineRecord): string {
  return (
    routine.title?.trim() ||
    routine.notificationTitle?.trim() ||
    routine.prePrompt?.trim().slice(0, 42) ||
    routine.id.slice(0, 8)
  );
}

function routineBody(routine: RoutineRecord, translate: typeof t): string {
  return [
    routine.prePrompt,
    routine.notificationBody,
    routine.execution === "llm-session" ? translate("unifiedSearchPanel.executionLlmSession") : translate("unifiedSearchPanel.executionNotification"),
    routine.id,
  ].filter(Boolean).join(" ");
}

export function UnifiedSearchPanel({
  api,
  open,
  query,
  caseSensitive,
  extended, onToggleExtended, progress,
  entries,
  conversationMatches, toolExcerpts,
  currentConversationMatch,
  sessions,
  project,
  starred,
  onChangeQuery,
  onToggleCase,
  onNextConversationMatch,
  onPrevConversationMatch,
  onJumpToConversationMatch,
  onOpen,
  onClose,
  onLoadSession,
  onOpenMemoryView,
  onOpenRoutinesView,
}: UnifiedSearchPanelProps) {
  const { t, locale } = useTranslation();
  const [routines, setRoutines] = useState<RoutineRecord[]>([]);
  const [routinesLoading, setRoutinesLoading] = useState(false);
  const {
    setQuery: setMemoryQuery,
    noteResults,
    sessionResults,
    sessionGap,
    sessionsLoading,
    retrySessions,
    loading: memoryLoading,
    reset: resetMemorySearch,
  } = useMemorySearch(api, project, { sessionsVisible: open, keepNotes: true });

  const conversationSection = useRef<HTMLElement>(null);
  const trimmedQuery = query.trim();
  const needle = caseSensitive ? trimmedQuery : trimmedQuery.toLowerCase();

  useEffect(() => {
    setMemoryQuery(query);
  }, [query, setMemoryQuery]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setRoutinesLoading(true);
    void api.listRoutines()
      .then((list) => {
        if (alive) setRoutines(list?.routines ?? []);
      })
      .catch(() => {
        if (alive) setRoutines([]);
      })
      .finally(() => {
        if (alive) setRoutinesLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [api, open]);

  const conversationResults = useMemo<ConversationMatch[]>(
    () =>
      conversationMatches.slice(0, 8)
        .map((entryIndex, matchIndex) => {
          const entry = entries[entryIndex];
          if (entry?.kind === "tool_group" && extended) {
            return { entryIndex, matchIndex, role: t("toolGroupCard.result"), entry };
          }
          if (
            !entry
            || (entry.kind !== "user" && entry.kind !== "assistant" && entry.kind !== "reasoning")
          ) return null;
          return {
            entryIndex,
            matchIndex,
            role: entry.kind === "user"
              ? t("unifiedSearchPanel.roleUser")
              : entry.kind === "reasoning"
                ? entry.streaming
                  ? t("reasoningCard.thinkingTitle")
                  : t("reasoningCard.thoughtCompleteTitle")
                : t("unifiedSearchPanel.roleAssistant"),
            entry,
          } satisfies ConversationMatch;
        })
        .filter(item => item !== null),
    [conversationMatches, entries, extended, t],
  );

  const sessionResultsByTitle = useMemo(
    () => firstMatches(sessions, session => sessionDisplayTitle(session.id, session.title, t) || t("unifiedSearchPanel.untitledSession"), needle, caseSensitive),
    [caseSensitive, sessions, needle, t],
  );

  const starredResults = useMemo(() => {
    const seen = new Set<string>();
    const filtered: StarredItem[] = [];
    for (const item of starred) {
      const text = item.text || "";
      if (needle && !(caseSensitive ? text : text.toLowerCase()).includes(needle)) continue;
      const key = item.messageIndex === -1 ? `session:${item.sessionId}` : item.id;
      if (seen.has(key)) continue;
      seen.add(key);
      filtered.push(item);
      if (filtered.length >= 8) break;
    }
    return filtered;
  }, [caseSensitive, starred, needle]);

  const routineResults = useMemo(() => {
    const results = [];
    for (const routine of routines) {
      const title = routineTitle(routine);
      const body = routineBody(routine, t);
      const value = `${title} ${body}`;
      if (needle && !(caseSensitive ? value : value.toLowerCase()).includes(needle)) continue;
      results.push({ routine, title, preview: previewText(body, 96) });
      if (results.length === 8) break;
    }
    return results;
  }, [caseSensitive, routines, needle, t]);

  const noResults =
    progress === undefined &&
    !memoryLoading &&
    !sessionsLoading &&
    !routinesLoading &&
    sessionGap === undefined &&
    conversationResults.length === 0 &&
    sessionResults.length === 0 &&
    sessionResultsByTitle.length === 0 &&
    starredResults.length === 0 &&
    routineResults.length === 0 &&
    noteResults.length === 0;

  const handleClose = () => {
    resetMemorySearch();
    onClose();
  };

  const handleLoadSession = (sessionId: string, starRank?: number) => {
    void (async () => {
      const loaded = await (starRank === undefined ? onLoadSession(sessionId) : onLoadSession(sessionId, starRank));
      if (loaded !== false) handleClose();
    })();
  };

  return (
    <div
      className={`absolute left-1/2 top-3 z-50 w-[min(48rem,calc(100%-1.5rem))] -translate-x-1/2 rounded-md border bg-card/(--opacity-solid) p-3 ave-surface-floating backdrop-blur ${
        open ? "" : "py-1.5"
      }`}
      data-testid="unified-search-panel"
      role="dialog"
      aria-modal="false"
    >
      <div className="flex w-full flex-col gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <Input
            value={query}
            onFocus={onOpen}
            onChange={(event) => onChangeQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") {
                event.preventDefault();
                if (event.shiftKey) onPrevConversationMatch();
                else onNextConversationMatch();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                handleClose();
              }
            }}
            placeholder={t("unifiedSearchPanel.searchPlaceholder")}
            aria-label={t("unifiedSearchPanel.searchAriaLabel")}
            data-testid="unified-search-input"
            className="h-8 min-w-0 flex-1 text-body-sm"
            autoFocus={open}
          />
          <span className="shrink-0 rounded-md bg-muted px-2 py-1 text-dense text-muted-foreground">
            {conversationMatches.length > 0
              ? `${currentConversationMatch + 1}/${conversationMatches.length}`
              : "0/0"}
          </span>
          <Button
            type="button"
            variant={caseSensitive ? "default" : "ghost"}
            size="sm"
            className="h-7 px-2 text-dense"
            onClick={onToggleCase}
            title={t("unifiedSearchPanel.caseSensitiveTitle")}
            aria-label={t("unifiedSearchPanel.caseSensitiveTitle")}
          >
            Aa
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={handleClose} title={t("unifiedSearchPanel.closeTitle")}>
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>

        {open && (
          <div
            className="max-h-[min(48dvh,380px)] overflow-y-auto rounded-md border bg-background/(--opacity-solid)"
            data-testid="unified-search-results"
          >
            <label className="flex items-center gap-2 px-3 py-2 text-dense">
              <input type="checkbox" checked={!!extended} onChange={onToggleExtended} />
              {t("unifiedSearchPanel.extended")}
              {progress !== undefined && <progress aria-label={t("unifiedSearchPanel.searching")} max={100} value={progress} />}
            </label>
            <SearchSection
              title={t("unifiedSearchPanel.sectionCurrentConversation")}
              count={conversationMatches.length}
              loading={progress !== undefined}
              icon={<Search className="h-3.5 w-3.5" />}
            >
              {conversationResults.map((result) => (
                <SearchResultButton
                  key={`${result.entryIndex}:${result.matchIndex}`}
                  label={`${result.role} · #${result.entryIndex + 1}`}
                  meta={t("unifiedSearchPanel.metaCurrentSession")}
                  onClick={() => onJumpToConversationMatch(result.matchIndex)}
                >
                  <ConversationPreview excerpts={toolExcerpts} entry={result.entry} query={query} sensitive={caseSensitive} />
                </SearchResultButton>
              ))}
            </SearchSection>

            <SearchSection
              title={t("unifiedSearchPanel.sectionHistory")}
              count={sessionResultsByTitle.length}
              icon={<Clock3 className="h-3.5 w-3.5" />}
            >
              {sessionResultsByTitle.map((session) => (
                <SearchResultButton
                  key={`session-title:${session.id}`}
                  label={t("unifiedSearchPanel.labelSessionTitle")}
                  meta={formatMediumDateTime(session.modifiedAt, locale)}
                  onClick={() => handleLoadSession(session.id)}
                >
                  {highlightText(sessionDisplayTitle(session.id, session.title, t) || t("unifiedSearchPanel.untitledSession"), trimmedQuery, { caseSensitive }) ?? (sessionDisplayTitle(session.id, session.title, t) || t("unifiedSearchPanel.untitledSession"))}
                </SearchResultButton>
              ))}
            </SearchSection>

            <SearchSection
              title={t("unifiedSearchPanel.sectionStarred")}
              count={starredResults.length}
              icon={<Pin className="h-3.5 w-3.5" />}
            >
              {starredResults.map((item) => (
                <SearchResultButton
                  key={`starred:${item.id}`}
                  label={item.messageIndex === -1 ? t("unifiedSearchPanel.labelSessionStarred") : t("unifiedSearchPanel.labelMessageStarred")}
                  meta={formatMediumDateTime(item.starredAt, locale)}
                  onClick={() => handleLoadSession(item.sessionId, item.messageIndex >= 0 ? item.messageIndex : undefined)}
                >
                  {highlightText(previewText(item.text), trimmedQuery, { caseSensitive }) ?? previewText(item.text)}
                </SearchResultButton>
              ))}
            </SearchSection>

            <SearchSection
              title={t("unifiedSearchPanel.sectionRoutines")}
              count={routineResults.length}
              icon={<Repeat2 className="h-3.5 w-3.5" />}
              loading={routinesLoading}
            >
              {routineResults.map(({ routine, title, preview }) => (
                <SearchResultButton
                  key={`routine:${routine.id}`}
                  label={routine.execution === "llm-session" ? t("unifiedSearchPanel.labelLlmRoutine") : t("unifiedSearchPanel.labelNotificationRoutine")}
                  meta={routine.lastFiredAt ? formatMediumDateTime(routine.lastFiredAt, locale) : routine.id.slice(0, 8)}
                  onClick={onOpenRoutinesView}
                >
                  <span className="font-medium">{highlightText(title, trimmedQuery, { caseSensitive }) ?? title}</span>
                  {preview ? (
                    <span className="ml-2 text-muted-foreground">
                      {highlightText(preview, trimmedQuery, { caseSensitive }) ?? preview}
                    </span>
                  ) : null}
                </SearchResultButton>
              ))}
            </SearchSection>

            <SearchSection
              title={t("unifiedSearchPanel.sectionMemory")}
              count={noteResults.length}
              icon={<BookMarked className="h-3.5 w-3.5" />}
              loading={memoryLoading}
            >
              {noteResults.slice(0, 8).map((note, index) => (
                <SearchResultButton
                  key={`note:${note.title}:${index}`}
                  label={note.title}
                  meta={note.updatedAt ? formatMediumDateTime(note.updatedAt, locale) : t("unifiedSearchPanel.metaMemory")}
                  onClick={onOpenMemoryView}
                >
                  {highlightText(previewText(note.excerpt ?? ""), trimmedQuery, { caseSensitive }) ?? previewText(note.excerpt ?? "")}
                </SearchResultButton>
              ))}
            </SearchSection>

            {/* Last, because it is answered last: nothing above it moves. */}
            <SearchSection
              ref={conversationSection}
              title={t("unifiedSearchPanel.sectionConversationContent")}
              count={sessionResults.length}
              icon={<Clock3 className="h-3.5 w-3.5" />}
              loading={sessionsLoading}
            >
              {sessionResults.map((session) => (
                <SearchResultButton
                  key={`memory-session:${session.sessionId}:${session.timestamp}`}
                  label={t("unifiedSearchPanel.labelConversationContent", { date: formatMediumDateTime(session.timestamp, locale) })}
                  meta={shortSessionId(session.sessionId)}
                  onClick={() => handleLoadSession(session.sessionId)}
                >
                  {highlightText(previewText(session.matchedMessage), trimmedQuery, { caseSensitive }) ?? previewText(session.matchedMessage)}
                </SearchResultButton>
              ))}
            </SearchSection>

            {noResults && (
              <EmptyState align="center" className="px-3 py-8" title={trimmedQuery ? t("unifiedSearchPanel.noResults") : t("unifiedSearchPanel.noItems")} />
            )}
          </div>
        )}
        {/* Below the list and outside its scroll area: always in view, and it moves no result. */}
        {open && (
          <ConversationSearchStatus loading={sessionsLoading} gap={sessionGap} found={trimmedQuery ? sessionResults.length : undefined} onRetry={retrySessions} section={conversationSection} />
        )}
      </div>
    </div>
  );
}

function SearchSection({
  ref,
  title,
  count,
  icon,
  loading,
  children,
}: {
  ref?: React.Ref<HTMLElement>;
  title: string;
  count: number;
  icon: React.ReactNode;
  loading?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  if (!loading && count === 0) return null;
  return (
    <section ref={ref} className="border-b last:border-b-0" data-testid={`unified-search-section-${title}`}>
      <div className="flex items-center gap-2 px-3 py-2 text-micro font-medium text-muted-foreground">
        {icon}
        <span>{title}</span>
        <Badge variant="outline" className="h-5 px-1.5 text-tiny">
          {loading ? t("unifiedSearchPanel.searching") : count}
        </Badge>
      </div>
      <div className="pb-1">{children}</div>
    </section>
  );
}

function SearchResultButton({
  label,
  meta,
  onClick,
  children,
}: {
  label: string;
  meta?: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className="flex w-full min-w-0 items-start gap-2 px-3 py-2 text-left hover:bg-muted/(--opacity-stronger)"
      onClick={onClick}
    >
      <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-dense font-medium text-muted-foreground">{label}</span>
          {meta ? <span className="truncate text-tiny text-muted-foreground/(--opacity-stronger)">{meta}</span> : null}
        </span>
        <span className="mt-0.5 block min-w-0 text-micro text-foreground [overflow-wrap:anywhere]">{children}</span>
      </span>
    </button>
  );
}
