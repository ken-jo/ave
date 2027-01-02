// The person's answer whether the runs of a schedule may change files in its project: one switch for 스케줄 추가, the template dialog and
// the card of a schedule an agent proposes.
import { useId } from "react";
import { useTranslation } from "../../../../i18n/react.js";
import { isolationClosesSecretFiles } from "../../../../shared/container-platform.js";
import { projectRootEquals, type ProjectIdentity } from "../../../../shared/project-identity.js";
import { Switch } from "../../../../components/ui/switch.js";
import { hostPlatform } from "../../utils/host-platform.js";
import { pathBasename } from "../../utils/insights-project-groups.js";
import { projectLabel } from "../work-board/workflow-projects.js";

/** A project as the sidebar names it, when it is the one the person is in; its folder otherwise. */
export function scheduleProjectName(projectRoot: string | undefined, current: ProjectIdentity | undefined, t: Parameters<typeof projectLabel>[1]): string | undefined {
  return current && projectRootEquals(current.projectRoot, projectRoot) ? projectLabel(current, t) : pathBasename(projectRoot);
}

export function ScheduleFilesSwitch({ project, checked, onChange, disabled }: {
  /** The project's name as the person knows it. */
  project: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <div className="flex items-center gap-3 rounded-md border px-3 py-2">
      <Switch id={id} className="shrink-0" checked={checked} disabled={disabled} onCheckedChange={(next) => onChange(next === true)}
        aria-describedby={`${id}-hint`} data-testid="schedule-files-switch" />
      <div className="min-w-0 space-y-0.5">
        <label htmlFor={id} className="text-body-sm font-medium">{t("scheduleFiles.label")}</label>
        <p id={`${id}-hint`} className="break-words text-dense text-muted-foreground">{t(isolationClosesSecretFiles(hostPlatform()) ? "scheduleFiles.hintWithBuilds" : "scheduleFiles.hint", { project })}</p>
      </div>
    </div>
  );
}
