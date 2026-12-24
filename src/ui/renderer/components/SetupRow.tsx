import type { ReactNode } from "react";
import { Badge } from "../../../components/ui/badge.js";
import { Label } from "../../../components/ui/label.js";
import { SettingsHelpPopover } from "./PageShell.js";

/** The rows of one section, with a line between them. Rows stack where the container is narrow. */
export const SETUP_ROWS_CLASS = "@container divide-y divide-border/(--opacity-medium) rounded-lg border bg-card";

/** One job and the model or switch that belongs to it: beside each other, or stacked in a narrow place. */
export function SetupRow({ labelFor, label, badge, detail, detailId, help, inline = false, children }: {
  /** The control the label belongs to; a control that names itself has none. */
  labelFor?: string;
  label: string;
  badge?: string | undefined;
  detail?: ReactNode;
  detailId?: string;
  help?: string;
  /** A switch or a button: it stays beside the label. */
  inline?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={inline ? "flex min-w-0 items-center justify-between gap-6" : "grid min-w-0 gap-x-6 gap-y-1.5 @lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] @lg:items-start"}>
      <div className="min-w-0 space-y-0.5">
        <div className="flex min-w-0 items-center gap-2">
          {labelFor ? <Label htmlFor={labelFor}>{label}</Label> : <p className="text-body-sm font-medium">{label}</p>}
          {badge ? <Badge variant="outline" className="text-tiny uppercase">{badge}</Badge> : null}
          {help ? <SettingsHelpPopover ariaLabel={label}>{help}</SettingsHelpPopover> : null}
        </div>
        {detail ? <p id={detailId} className="text-micro text-muted-foreground wrap-anywhere">{detail}</p> : null}
      </div>
      <div className={inline ? "shrink-0" : "min-w-0 space-y-2"}>{children}</div>
    </div>
  );
}
