import { useState } from "react";
import { ChevronDown, Folder, FolderPlus } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu.js";
import { useTranslation } from "../../../i18n/react.js";
import type { ProjectIdentity } from "../../../shared/project-identity.js";
import { projectRootEquals } from "../../../shared/project-identity.js";
import {
  useAddProjectFolder,
  addedRootDisplayName,
  type AddProjectFolderOutcome,
  type ProjectErrorReporter,
} from "../hooks/use-add-project-folder.js";

export interface ComposerProjectSelectorProps {
  /** Currently active project — drives the trigger label. */
  activeProject?: ProjectIdentity;
  /** Full known project list — the SAME source the sidebar's project group renders from (App-level `workspaceProjects`), so
   * this selector never drifts from the sidebar's list. */
  projects: ProjectIdentity[];
  /** Switch the active project — the SAME handler wired to the sidebar's project rows (`onNewChatForProject`), so selecting
   * here behaves identically to clicking a project in the sidebar. */
  onSelectProject: (project: { projectRoot?: string; projectName?: string }) => void | Promise<void>;
  /** The name every project surface shows (App's `projectDisplayName`: user label, else 기본 프로젝트, else the folder name). */
  projectName?: (project: ProjectIdentity) => string;
  /** Surface a refused add — the same App-level toast the sidebar's project context menu reports its own failures through. */
  onProjectError?: ProjectErrorReporter;
  /** Controls the dropdown's open state so the caller (ChatView) can force-close it when the conversation stops being empty
   * (first message sent) and the trigger unmounts. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Reuse App's project state and mutations; the bottom-docked composer opens its selector upward into available space. */
export function ComposerProjectSelector({
  activeProject,
  projects,
  onSelectProject,
  projectName,
  onProjectError,
  open,
  onOpenChange,
}: ComposerProjectSelectorProps) {
  const { t } = useTranslation();
  const { pendingWarning, addFolder, confirmPendingFolder, cancelPendingFolder } = useAddProjectFolder();
  const [busy, setBusy] = useState(false);

  // Project-first shell (owner pick, 2026-11-03): every chat belongs to a project, and the sidebar shows the default one as
  // 기본 프로젝트. The chip and its menu name and list projects exactly as the sidebar does; the placeholder remains only
  // while the project list has not resolved an active project.
  const nameOf = (project: ProjectIdentity) =>
    projectName?.(project) ?? (project.isDefault ? t("sidebar.defaultProject") : project.projectName);
  const hasSelection = Boolean(activeProject);
  const label = activeProject ? nameOf(activeProject) : t("composerProjectSelector.selectProjectPlaceholder");

  const handleSelect = (project: ProjectIdentity) => {
    onOpenChange(false);
    void onSelectProject({
      ...(project.projectRoot ? { projectRoot: project.projectRoot } : {}),
      projectName: project.projectName,
    });
  };

  // A refused pick reaches the user as an error rather than as the dropdown
  // simply closing: the native dialog dismissing itself looks the same whether
  // the folder was persisted or rejected. `needs-acknowledgement` is answered
  // by the warning block below, and `canceled` is the user's own decision.
  const applyAddOutcome = async (outcome: AddProjectFolderOutcome) => {
    if (outcome.status === "failed") {
      onProjectError?.("add", outcome.error);
      return;
    }
    if (outcome.status !== "added") return;
    const addedRoot = outcome.added;
    onOpenChange(false);
    void onSelectProject({ projectRoot: addedRoot, projectName: addedRootDisplayName(addedRoot) });
  };

  const handleAddProject = async () => {
    setBusy(true);
    try {
      await applyAddOutcome(await addFolder());
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmPending = async () => {
    setBusy(true);
    try {
      await applyAddOutcome(await confirmPendingFolder());
    } finally {
      setBusy(false);
    }
  };

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 rounded-full px-2 text-caption text-input-bar-placeholder transition-colors duration-(--motion-fast) ease-standard hover:bg-input-bar-subtle hover:text-input-bar-action focus-visible:ring-input-bar-focus motion-reduce:transition-none"
          aria-label={t("composerProjectSelector.triggerAriaLabel")}
          data-new-chat-launcher=""
          data-testid="composer-project-selector-trigger"
          data-selected={hasSelection ? "true" : "false"}
        >
          <Folder className={`h-3 w-3 shrink-0 ${hasSelection ? "text-input-bar-action" : "text-input-bar-placeholder"}`} />
          <span
            className={[
              "max-w-[12rem] truncate",
              hasSelection ? "text-input-bar-foreground" : "italic text-input-bar-placeholder",
            ].join(" ")}
          >
            {label}
          </span>
          <ChevronDown className="h-3 w-3 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      {/* side="top" — the composer is bottom-docked, so the panel opens
          UPWARD into the empty conversation above it.
          forceMount + data-state transition: Radix keeps the panel mounted
          through its close so the fade/scale-out plays instead of the content
          vanishing instantly. */}
      <DropdownMenuContent
        side="top"
        align="start"
        sideOffset={6}
        forceMount
        className="w-64 origin-bottom"
        data-new-chat-launcher=""
        data-testid="composer-project-selector-menu"
      >
        {projects.length > 0 ? (
          <div className="px-2 py-1.5 text-caption font-semibold uppercase tracking-wider text-muted-foreground">
            {t("composerProjectSelector.projectsHeading")}
          </div>
        ) : null}
        {projects.map((project) => {
          const isActive = hasSelection && projectRootEquals(project.projectRoot, activeProject?.projectRoot);
          return (
            <DropdownMenuItem
              key={project.projectRoot}
              data-testid="composer-project-selector-item"
              data-project-root={project.projectRoot}
              className={isActive ? "bg-primary/(--opacity-subtle) text-primary" : undefined}
              onSelect={() => handleSelect(project)}
            >
              <Folder className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{nameOf(project)}</span>
            </DropdownMenuItem>
          );
        })}
        {projects.length > 0 ? <DropdownMenuSeparator /> : null}
        {pendingWarning ? (
          <div
            data-testid="composer-project-selector-root-warning"
            className="space-y-2 rounded-md border border-destructive bg-destructive/(--opacity-muted) p-2 text-caption"
          >
            <div className="font-medium text-destructive">{t("composerProjectSelector.rootWarningTitle")}</div>
            <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground [overflow-wrap:anywhere]">
              {pendingWarning.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={busy}
                data-testid="composer-project-selector-root-warning-confirm"
                onClick={() => void handleConfirmPending()}
              >
                {t("composerProjectSelector.rootWarningConfirm")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                data-testid="composer-project-selector-root-warning-cancel"
                onClick={cancelPendingFolder}
              >
                {t("composerProjectSelector.cancelButton")}
              </Button>
            </div>
          </div>
        ) : (
          <DropdownMenuItem
            data-testid="composer-project-selector-add"
            disabled={busy}
            onSelect={(event) => {
              // Keep the menu open across the async picker round trip — Radix closes on select by default, which would race the native
              // dialog. We close explicitly once the flow resolves.
              event.preventDefault();
              void handleAddProject();
            }}
          >
            <FolderPlus className="h-3.5 w-3.5" />
            {t("composerProjectSelector.addProject")}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
