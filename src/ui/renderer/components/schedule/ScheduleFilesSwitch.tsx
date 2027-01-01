// The person's answer whether the runs of a schedule may change files in its project: one switch for 스케줄 추가, the template dialog and
// the card of a schedule an agent proposes.
import { useId } from "react";
import { useTranslation } from "../../../../i18n/react.js";
import { Switch } from "../../../../components/ui/switch.js";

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
        <p id={`${id}-hint`} className="break-words text-dense text-muted-foreground">{t("scheduleFiles.hint", { project })}</p>
      </div>
    </div>
  );
}
