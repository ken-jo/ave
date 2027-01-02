import { isSuggestionsSession } from "../../../../shared/suggestions-session.js";
import { Loader, useLoadingReveal } from "../../../../components/ui/loader.js";
import { useTranslation } from "../../../../i18n/react.js";
import { formatRelativeSessionTime } from "../../../../shared/format-time.js";
import type { ProjectIdentity } from "../../../../shared/project-identity.js";
import type { SessionSummary } from "../../hooks/use-sessions.js";
import { belongsToProject } from "../sidebar/ProjectTree.js";
import { GROUP_PAGE_SIZE } from "../sidebar/project-tree-model.js";

/**
 * How many chats the card lists. The session list is the sidebar's page, which keeps at least a group's first page
 * (`GROUP_PAGE_SIZE`) of each project's newest top-level rows in every sidebar mode. Those rows also count open surfaces and
 * other top-level conversations, so a project with many of them can hold fewer chats than this; the card lists the newest
 * chats the page holds and never more than one page could.
 */
const RECENT_CHAT_LIMIT = GROUP_PAGE_SIZE;

/** The project a chat belongs to, by the sidebar's own rule: an open project's root, else the default project. */
export function chatProject(session: Pick<SessionSummary, "projectRoot">, projects: readonly ProjectIdentity[]): ProjectIdentity | undefined {
  return projects.find((project) => !project.isDefault && belongsToProject(session.projectRoot, project, projects))
    ?? projects.find((project) => project.isDefault && belongsToProject(session.projectRoot, project, projects));
}

/** A conversation the user had: a main chat, not archived; a chat a routine run opened is the routine's, and the reserved
 * suggestions session holds cards, not a conversation, so neither is listed or offered to continue. */
function isListedChat(session: SessionSummary): boolean {
  return session.family === "main" && !session.archivedAt && session.routineId === undefined && !isSuggestionsSession(session.id);
}

/** Every project's chats the user had, newest first, at most `RECENT_CHAT_LIMIT`. */
export function recentChats(sessions: readonly SessionSummary[]): SessionSummary[] {
  return sessions.filter(isListedChat).sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, RECENT_CHAT_LIMIT);
}

/** The newest chat the user had in one project (or in any, for the all-projects home), by the same rule as the list. */
export function latestChat(
  sessions: readonly SessionSummary[],
  project: ProjectIdentity | undefined,
  projects: readonly ProjectIdentity[],
): SessionSummary | undefined {
  return sessions
    .filter((session) => isListedChat(session) && (project === undefined || belongsToProject(session.projectRoot, project, projects)))
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))[0];
}

/**
 * The project home's recent chats across every project: each row names its chat, the project it belongs to and when it last
 * changed, and opens it. Until the list arrives it says it is loading; a read that fails says so, never an empty list.
 */
export function HomeRecentChats({ loaded, failed, chats, projectLabel, onOpenSession }: {
  /** Whether the session list has arrived; until then the card says it is loading rather than that there are no chats. */
  loaded: boolean;
  /** The latest read of the list failed. */
  failed: boolean;
  chats: readonly SessionSummary[];
  /** The name of the project a chat belongs to, or undefined when no open project holds it. */
  projectLabel: (chat: SessionSummary) => string | undefined;
  onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const loading = useLoadingReveal(!loaded && !failed);
  const body = (() => {
    if (loading === "waiting") return <div aria-busy="true" className="min-h-8" data-testid="home-recent-chats-waiting" />;
    if (loading === "shown") {
      return (
        <p role="status" aria-busy="true" className="flex items-center gap-1.5 text-micro text-muted-foreground" data-testid="home-recent-chats-loading">
          <Loader size={12} />
          {t("projectHome.recentChatsLoading")}
        </p>
      );
    }
    if (failed && chats.length === 0) {
      return <p role="alert" className="text-micro ave-mark-destructive" data-testid="home-recent-chats-error">{t("projectHome.recentChatsError")}</p>;
    }
    if (chats.length === 0) return <p className="text-body-sm text-muted-foreground" data-testid="home-recent-chats-empty">{t("projectHome.recentChatsEmpty")}</p>;
    return (
      <>
        {failed ? <p role="alert" className="text-micro ave-mark-destructive" data-testid="home-recent-chats-error">{t("projectHome.recentChatsError")}</p> : null}
        <ul className="min-w-0">
          {chats.map((chat) => {
            const label = projectLabel(chat);
            return (
              <li key={chat.id} className="min-w-0 border-b border-border last:border-b-0">
                <button
                  type="button"
                  className="flex w-full min-w-0 items-center gap-2 rounded-md px-1 py-1.5 text-left text-body-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  title={chat.title}
                  onClick={() => onOpenSession(chat.id)}
                  data-testid="home-recent-chat"
                  data-session-id={chat.id}
                >
                  <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                  {label === undefined ? null : (
                    <span className="max-w-[40%] shrink truncate rounded-sm border border-border px-1.5 text-micro text-muted-foreground" title={label} data-testid="home-recent-chat-project">
                      {label}
                    </span>
                  )}
                  <span className="shrink-0 text-micro text-muted-foreground tabular-nums">{formatRelativeSessionTime(chat.modifiedAt, t)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </>
    );
  })();
  return (
    <section aria-labelledby="home-recent-chats-title" className="flex min-w-0 flex-col gap-2" data-testid="home-recent-chats">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3">
        <h3 id="home-recent-chats-title" className="text-body-sm font-semibold">{t("projectHome.recentChatsTitle")}</h3>
        <span className="text-micro text-muted-foreground">{t("projectHome.recentChatsScope")}</span>
      </div>
      {body}
    </section>
  );
}
