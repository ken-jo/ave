import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "../../../../i18n/react.js";
import type { ProjectIdentity } from "../../../../shared/project-identity.js";
import type { SessionSummary } from "../../hooks/use-sessions.js";
import type { AveApi } from "../../types.js";
import { ProjectHomeView, type ProjectHomeViewProps } from "../ProjectHomeView.js";
import { routineTitle } from "../schedule/ScheduleItemPopover.js";
import { scheduleReadErrorText } from "../schedule/use-schedule-data.js";
import type { WorkApprovalActions, WorkApprovalStackProps } from "../work-approvals/WorkApprovalStack.js";
import { awaySummary } from "./away-summary.js";
import { HomeAwayCard, type HomeAwayState } from "./HomeAwayCard.js";
import { HomeNextDayCard } from "./HomeNextDayCard.js";
import { chatProject, HomeRecentChats, latestChat, recentChats } from "./HomeRecentChats.js";
import { HomeRoutineCard } from "./HomeRoutineCard.js";
import { HomeStartBand } from "./HomeStartBand.js";
import { HomeWorkApprovals } from "./HomeWorkApprovals.js";
import { nextDay, type NextDayRow } from "./next-day.js";
import { routineHealth } from "./routine-runs.js";
import { rankStartChips } from "./start-chips.js";
import { useAwaySince, type HomeScope, type HomeSeenAt, type RecordHomeSeen } from "./use-away-since.js";
import { useHomeBoard, useHomeSchedule, useMinuteClock } from "./use-home-data.js";

type ViewProps = Omit<ProjectHomeViewProps, "start" | "recentChats" | "workApprovals" | "away" | "nextDay" | "routines">;

export interface HomeDashboardProps extends ViewProps {
  api: AveApi;
  scope: HomeScope;
  /** The project the 확인 필요 stack opens on (the default project in the all-projects home). */
  approvalsProject: ProjectIdentity | undefined;
  approvalActions: WorkApprovalActions;
  onOpenApproval: (key: string, projectRoot: string | undefined) => void;
  sessions: readonly SessionSummary[];
  sessionsLoaded: boolean;
  sessionsLoadFailed: boolean;
  onOpenSession: (sessionId: string) => void;
  /** Opens a new chat in the project with the text in its composer; resolves whether it opened. */
  onStartChat: (text: string) => Promise<boolean>;
  /** Reopens a chat with the text in its composer, unsent (the latest-chat chip). */
  onContinueChat: (sessionId: string, draft: string) => void;
  onOpenRoutine: (routineId: string) => void;
  onOpenSchedule: () => void;
  onOpenWorkItem: (itemId: number) => void;
  /** When the user last left a home (useProjectSelection): ISO, null for the first visit, undefined until known. */
  homeSeenAt: HomeSeenAt;
  recordHomeSeen: RecordHomeSeen;
  /** The saved record of the last visits could not be read. */
  homeSeenUnreadable: boolean;
  /** Injectable clock (tests). */
  now?: () => Date;
}

const systemNow = () => new Date();

/**
 * The project home with its cards, reading what they show once: the schedule, the work board, the session list, the approval
 * stack's count and the record of the last visit. Every card draws what those hold, never a number of its own.
 */
export function HomeDashboard({
  api, scope, approvalsProject, approvalActions, onOpenApproval, sessions, sessionsLoaded, sessionsLoadFailed, onOpenSession, onStartChat, onContinueChat,
  onOpenRoutine, onOpenSchedule, onOpenWorkItem, homeSeenAt, recordHomeSeen, homeSeenUnreadable, now = systemNow, ...view
}: HomeDashboardProps) {
  const { t } = useTranslation();
  const clock = useMinuteClock(now);
  const project = scope?.kind === "root" ? scope.project : undefined;
  const allProjects = scope?.kind === "all";
  const schedule = useHomeSchedule(api, project?.projectRoot, clock);
  const board = useHomeBoard(api, project, allProjects);
  const span = useAwaySince(scope, homeSeenAt, recordHomeSeen, now);
  const [approvals, setApprovals] = useState<{ count: number; oldestArrivedAt: string | null } | null>(null);
  const onApprovalCount = useCallback<NonNullable<WorkApprovalStackProps["onCountChange"]>>((count, oldestArrivedAt) => {
    setApprovals(count === null ? null : { count, oldestArrivedAt });
  }, []);

  const scheduleError = schedule.error ? scheduleReadErrorText(schedule.error) : null;
  const boardError = board.failed ? t("workBoard.boardLoadFailed") : null;
  const sourcesLoaded = schedule.loaded && board.loaded;
  const errors = useMemo(() => [scheduleError, boardError].filter((error): error is string => error !== null), [scheduleError, boardError]);

  const away = useMemo<HomeAwayState>(() => {
    if (homeSeenUnreadable) return { kind: "unreadable" };
    if (span === undefined || !sourcesLoaded) return { kind: "loading" };
    if (span.since === null) return { kind: "first-visit" };
    return { kind: "summary", summary: awaySummary({ since: span.since, until: span.until, routines: schedule.records, items: board.items }), errors };
  }, [homeSeenUnreadable, span, sourcesLoaded, schedule.records, board.items, errors]);

  const day = useMemo(() => nextDay({
    now: clock, records: schedule.records, occurrences: schedule.occurrences, running: schedule.running, items: board.items, routineTitle,
  }), [clock, schedule.records, schedule.occurrences, schedule.running, board.items]);

  const chips = useMemo(() => rankStartChips({
    routines: schedule.records.map((routine) => ({
      id: routine.id, title: routineTitle(routine), failedStreak: routineHealth({ routine, runningAt: schedule.running.get(routine.id) }).failedStreak,
    })),
    approvals,
    away: away.kind === "summary" ? away.summary : null,
    latestChat: latestChat(sessions, project, view.projects),
  }), [schedule.records, schedule.running, approvals, away, sessions, project, view.projects]);

  const listed = useMemo(() => recentChats(sessions), [sessions]);
  const openRow = (row: NextDayRow) => {
    if (row.kind === "routine") onOpenRoutine(row.id);
    else onOpenWorkItem(Number(row.id));
  };

  return (
    <ProjectHomeView
      {...view}
      start={<HomeStartBand chips={chips} inDefaultProject={allProjects} now={clock.getTime()} onStart={onStartChat} onContinueChat={onContinueChat} />}
      recentChats={(
        <HomeRecentChats
          loaded={sessionsLoaded}
          failed={sessionsLoadFailed}
          chats={listed}
          projectLabel={(chat) => {
            const owner = chatProject(chat, view.projects);
            return owner ? view.projectName(owner) : undefined;
          }}
          onOpenSession={onOpenSession}
        />
      )}
      workApprovals={(
        <HomeWorkApprovals
          api={api}
          project={approvalsProject}
          allProjects={allProjects}
          actions={approvalActions}
          onOpenApproval={onOpenApproval}
          onCountChange={onApprovalCount}
        />
      )}
      away={<HomeAwayCard state={away} />}
      nextDay={<HomeNextDayCard loaded={sourcesLoaded} errors={errors} day={day} onOpen={openRow} />}
      routines={(
        <HomeRoutineCard schedule={schedule} projectRoot={project?.projectRoot} now={clock} onOpenRoutine={onOpenRoutine} onOpenSchedule={onOpenSchedule} />
      )}
    />
  );
}
