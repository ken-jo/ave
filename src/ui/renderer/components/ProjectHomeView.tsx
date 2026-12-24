import type { ReactNode } from "react";
import { Brain, ChevronRight, KanbanSquare, MessageSquareText, Plus } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import { isRemoteMainWindow } from "../utils/main-window-role.js";
import { projectRootEquals, type ProjectIdentity } from "../../../shared/project-identity.js";

/** One open main surface as the home lists it. */
export interface ProjectHomeSurface {
  tabId: string;
  label: string;
  projectRoot: string;
}

export interface ProjectHomeViewProps {
  /** The selected project; undefined is the all-projects view, which lists every project's surfaces under its name. */
  project: ProjectIdentity | undefined;
  projects: readonly ProjectIdentity[];
  /** The name a project row shows (the user's label, or 기본 프로젝트 for the default). */
  projectName: (project: ProjectIdentity) => string;
  surfaces: readonly ProjectHomeSurface[];
  onOpenSurface: (tabId: string) => void;
  onOpenView: (view: "work-board" | "memory") => void;
  /** 새 대화 in this project. The title zone draws the action only when it is handed in. */
  onNewChat?: () => void;
  /** 작업 추가: the work board's own add dialog. The title zone draws the action only when it is handed in. */
  onNewWorkItem?: () => void;
  /** The start band: the new-chat input and the recommended starts. Each card below is drawn only when it is handed in. */
  start?: ReactNode;
  /** Recent chats across every project, beside the start band. */
  recentChats?: ReactNode;
  /** Mount point for the 확인 필요 (work approvals) stack, which the work-approvals lane renders here. */
  workApprovals?: ReactNode;
  /** 자리 비운 사이: what happened since the home was last left. */
  away?: ReactNode;
  /** 앞으로 24시간: the fires and due dates ahead. */
  nextDay?: ReactNode;
  /** The schedule card: each routine's latest runs and health. */
  routines?: ReactNode;
}

/** A plate on the main panel (docs/DESIGN.md, Depth, `card`): the plane's shadow only, no border. */
const PLANE = "min-w-0 rounded-lg bg-card p-4 shadow-(--depth-plane)";

/**
 * The project home: a title zone with the project's actions, then its overview on plates: where to start and the recent chats,
 * what needs the user, what happened while away and what is ahead, the routines, and what is open in the project with the way
 * to its work board and memory. Real data only: a part with nothing behind it is not drawn, never filled in.
 */
export function ProjectHomeView({
  project, projects, projectName, surfaces, onOpenSurface, onOpenView, onNewChat, onNewWorkItem, start, recentChats, workApprovals, away, nextDay,
  routines,
}: ProjectHomeViewProps) {
  const { t } = useTranslation();
  // The plans of the opened computer stay there.
  const remote = isRemoteMainWindow();
  const groups = project
    ? [{ project, surfaces: surfaces.filter((surface) => projectRootEquals(surface.projectRoot, project.projectRoot)) }]
    : projects
      .map((each) => ({ project: each, surfaces: surfaces.filter((surface) => projectRootEquals(surface.projectRoot, each.projectRoot)) }))
      .filter((group) => group.surfaces.length > 0);
  const openCount = groups.reduce((sum, group) => sum + group.surfaces.length, 0);
  const title = project ? projectName(project) : t("sidebar.allProjects");
  return (
    <div className="@container/home flex min-h-0 min-w-0 flex-1 flex-col gap-4" data-testid="project-home">
      <header className="flex min-w-0 flex-wrap items-end gap-x-4 gap-y-2" data-testid="project-home-header">
        {/* The name keeps a line of its own width before the controls beside it; on a narrow pane they wrap under it. */}
        <div className="min-w-0 flex-[1_1_12rem]">
          <h2 className="truncate text-body font-semibold" title={title} data-testid="project-home-title">{title}</h2>
          {project ? (
            <p className="truncate font-mono text-micro text-muted-foreground" title={project.projectRoot} data-testid="project-home-path">
              {project.projectRoot}
            </p>
          ) : (
            <p className="text-micro text-muted-foreground">{t("projectHome.allProjectsCount", { count: projects.length })}</p>
          )}
        </div>
        {onNewChat || onNewWorkItem ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2" data-testid="project-home-actions">
            {onNewChat ? (
              <Button type="button" variant="outline" size="sm" onClick={onNewChat} data-new-chat-launcher="" data-testid="project-home-new-chat">
                <MessageSquareText className="h-4 w-4" aria-hidden="true" />
                {t("mainToolbar.newChat")}
              </Button>
            ) : null}
            {onNewWorkItem && !remote ? (
              <Button type="button" size="sm" onClick={onNewWorkItem} data-testid="project-home-new-work">
                <Plus className="h-4 w-4" aria-hidden="true" />
                {t("workBoard.addItemButton")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </header>
      {/* Option A: the start band with the recent chats beside it; then 확인 필요, 자리 비운 사이 and 앞으로 24시간 side by side;
          then the routines; then what is open. A narrow pane stacks every plate in one column. */}
      {start || recentChats ? (
        <div className="grid min-w-0 grid-cols-1 gap-4 @3xl/home:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]" data-testid="project-home-row-start">
          {start ? <div className={PLANE} data-testid="project-home-start">{start}</div> : null}
          {recentChats ? <div className={PLANE} data-testid="project-home-recent">{recentChats}</div> : null}
        </div>
      ) : null}
      {!remote && (workApprovals || away || nextDay) ? (
        <div className="grid min-w-0 grid-cols-1 gap-4 @2xl/home:grid-cols-2 @4xl/home:grid-cols-3" data-testid="project-home-planes">
          {workApprovals ? (
            <section aria-label={t("projectHome.workApprovalsLabel")} className={PLANE} data-testid="project-home-work-approvals">
              {workApprovals}
            </section>
          ) : null}
          {away ? <div className={PLANE} data-testid="project-home-away">{away}</div> : null}
          {nextDay ? <div className={PLANE} data-testid="project-home-next-day">{nextDay}</div> : null}
        </div>
      ) : null}
      {routines && !remote ? <div className={PLANE} data-testid="project-home-routines">{routines}</div> : null}
      <section aria-labelledby="project-home-open" className={PLANE} data-testid="project-home-surfaces">
        <h3 id="project-home-open" className="mb-2 text-micro font-medium text-muted-foreground">
          {t("projectHome.openSurfaces", { count: openCount })}
        </h3>
        {openCount === 0 ? (
          <p className="text-body-sm text-muted-foreground">{t(project ? "projectHome.noOpenSurfaces" : "projectHome.noOpenSurfacesAll")}</p>
        ) : groups.map((group) => (
          <div key={group.project.projectRoot} className="min-w-0">
            {project ? null : (
              <p className="mt-2 truncate text-dense font-medium text-muted-foreground first:mt-0">{projectName(group.project)}</p>
            )}
            <ul className="min-w-0">
              {group.surfaces.map((surface) => (
                <li key={surface.tabId} className="min-w-0">
                  <button
                    type="button"
                    className="flex w-full min-w-0 items-center rounded-md px-2 py-1.5 text-left text-body-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() => onOpenSurface(surface.tabId)}
                    data-testid={`project-home-surface-${surface.tabId}`}
                  >
                    <span className="min-w-0 flex-1 truncate" title={surface.label}>{surface.label}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
        {remote ? null : <nav aria-label={t("projectHome.linksLabel")} className="mt-3 flex flex-col gap-1 border-t border-border pt-3">
          {([
            { view: "work-board", label: t("mainToolbar.workBoard"), Icon: KanbanSquare },
            { view: "memory", label: t("mainToolbar.memory"), Icon: Brain },
          ] as const).map(({ view, label, Icon }) => (
            <button
              key={view}
              type="button"
              className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-body-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => onOpenView(view)}
              data-testid={`project-home-open-${view}`}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{label}</span>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>
          ))}
        </nav>}
      </section>
    </div>
  );
}
