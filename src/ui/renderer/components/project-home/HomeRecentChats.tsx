import { MessageSquareText } from "lucide-react";
import { Button } from "../../../../components/ui/button.js";
import { Loader, useLoadingReveal } from "../../../../components/ui/loader.js";
import { useTranslation } from "../../../../i18n/react.js";
import { formatRelativeSessionTime } from "../../../../shared/format-time.js";
import type { ProjectIdentity } from "../../../../shared/project-identity.js";
import type { SessionSummary } from "../../hooks/use-sessions.js";
import { belongsToProject } from "../sidebar/ProjectTree.js";
import { periodStart, type HomePeriod } from "./routine-runs.js";

/** How many chats the strip shows. */
const RECENT_CHAT_LIMIT = 3;

/** The project's chats (the sidebar's own rule for which project a chat belongs to), not archived, changed inside the period,
 * newest first. Undefined project: every project's. */
export function recentChats(input: {
  sessions: readonly SessionSummary[];
  project: ProjectIdentity | undefined;
  projects: readonly ProjectIdentity[];
  period: HomePeriod;
  now: Date;
}): SessionSummary[] {
  const since = periodStart(input.period, input.now).getTime();
  return input.sessions
    .filter((session) => session.family === "main" && !session.archivedAt && Date.parse(session.modifiedAt) >= since
      && (input.project === undefined || belongsToProject(session.projectRoot, input.project, input.projects)))
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
    .slice(0, RECENT_CHAT_LIMIT);
}

/**
 * The project home's recent chats as chips. A chip is a ghost button (docs/DESIGN.md, Depth: flat until hovered, then the
 * raise) with the base hairline at rest; under the pointer the raise draws the edge, so the hairline steps aside rather than
 * doubling it.
 */
export function HomeRecentChats({ loaded, chats, onOpenSession }: {
  /** Whether the session list has arrived; until then the strip says it is loading rather than that there are no chats. */
  loaded: boolean;
  chats: readonly SessionSummary[];
  onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const loading = useLoadingReveal(!loaded);
  return (
    <section aria-labelledby="home-recent-chats-title" className="flex min-w-0 flex-wrap items-center gap-2" data-testid="home-recent-chats">
      <h3 id="home-recent-chats-title" className="shrink-0 text-micro font-medium text-muted-foreground">{t("sidebar.treeRecent")}</h3>
      {loading === "waiting" ? (
        <span aria-busy="true" className="min-h-8 flex-1" data-testid="home-recent-chats-waiting" />
      ) : loading === "shown" ? (
        <p role="status" aria-busy="true" className="flex items-center gap-1.5 text-micro text-muted-foreground" data-testid="home-recent-chats-loading">
          <Loader size={12} />
          {t("projectHome.recentChatsLoading")}
        </p>
      ) : chats.length === 0 ? (
        <p className="text-micro text-muted-foreground" data-testid="home-recent-chats-empty">{t("projectHome.recentChatsEmpty")}</p>
      ) : (
        <ul className="flex min-w-0 flex-1 flex-wrap gap-2">
          {chats.map((chat) => (
            <li key={chat.id} className="min-w-0 max-w-full flex-[1_1_12rem]">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full min-w-0 justify-start border border-border hover:border-transparent"
                title={chat.title}
                onClick={() => onOpenSession(chat.id)}
                data-testid="home-recent-chat"
                data-session-id={chat.id}
              >
                <MessageSquareText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-left">{chat.title}</span>
                <span className="shrink-0 text-micro text-muted-foreground">{formatRelativeSessionTime(chat.modifiedAt, t)}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
