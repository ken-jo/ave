import { useEffect, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { X } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Loader } from "../../../components/ui/loader.js";
import { useTranslation } from "../../../i18n/react.js";
import { useCopyFlash } from "../hooks/use-copy-flash.js";
import { ToolbarStatusPill, type ToolbarStatusPillTone } from "./ToolbarStatusPill.js";

interface ToolbarStatusItemAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  testId: string;
}

/** One state the app reports about itself. */
export interface ToolbarStatusItem {
  id: string;
  tone: ToolbarStatusPillTone;
  icon: LucideIcon;
  /** Work is in flight: the icon spins. */
  busy?: boolean;
  /** The pill's visible text. */
  label: string;
  /** One sentence for the user; raw error text belongs in `detail`. */
  message: string;
  /** Shown only on request; `raw` is program output, copyable and set in the code face. */
  detail?: { text: string; raw: boolean };
  /** The first one is what the state asks for. */
  actions?: ToolbarStatusItemAction[];
  /** Close the report without solving it. */
  dismiss?: ToolbarStatusItemAction;
}

const SEVERITY: Record<ToolbarStatusPillTone, number> = { destructive: 0, warning: 1, success: 2, info: 3, muted: 4 };
const ICON_TONE: Record<ToolbarStatusPillTone, string> = {
  destructive: "text-destructive", warning: "text-warning", success: "text-success", info: "text-info", muted: "text-muted-foreground",
};

/** The title band's one place for the app's own state: the most serious item in front, all of them in its list. */
export function ToolbarStatusIndicator({ items, iconOnly = false, onEmptied }: {
  items: readonly ToolbarStatusItem[];
  iconOnly?: boolean;
  /** The indicator left the band while it held focus. */
  onEmptied?: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const pendingAction = useRef<(() => void) | null>(null);
  const heldFocus = useRef(false);
  const empty = items.length === 0;
  useEffect(() => {
    if (!empty) return;
    setOpen(false);
    if (!heldFocus.current) return;
    heldFocus.current = false;
    if (document.activeElement === null || document.activeElement === document.body) onEmptied?.();
  }, [empty, onEmptied]);

  const ordered = [...items].sort((left, right) => SEVERITY[left.tone] - SEVERITY[right.tone]);
  const lead = ordered[0];
  if (!lead) return null;
  const status = `${lead.label}: ${lead.message}`;
  const run = (action: () => void) => { pendingAction.current = action; setOpen(false); };

  return (
    <ToolbarStatusPill
      tone={lead.tone}
      icon={lead.icon}
      busy={lead.busy}
      label={lead.label}
      title={lead.message}
      ariaLabel={items.length === 1 ? status : t("toolbarStatus.withMore", { status, count: items.length - 1 })}
      iconOnly={iconOnly}
      testId="toolbar-status-indicator"
      onFocusChange={(focused) => { if (focused) heldFocus.current = true; else if (document.hasFocus()) heldFocus.current = false; }}
      popover={{
        open,
        onOpenChange: setOpen,
        label: t("toolbarStatus.title"),
        // The action runs once the popover is closed, so a destination it opens keeps the focus.
        onCloseAutoFocus: () => {
          const action = pendingAction.current;
          if (!action) return;
          pendingAction.current = null;
          queueMicrotask(action);
        },
        content: (
          <ul className="divide-y">
            {ordered.map((item) => <StatusRow key={`${item.id}:${item.message}`} item={item} run={run} />)}
          </ul>
        ),
      }}
    />
  );
}

function StatusRow({ item, run }: { item: ToolbarStatusItem; run: (action: () => void) => void }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const { copied, copy } = useCopyFlash();
  const Icon = item.icon;
  const { detail, actions = [], dismiss } = item;
  return (
    <li className="flex items-start gap-2 p-3" data-testid="toolbar-status-row" data-status={item.id}>
      <span aria-hidden="true" className={`mt-0.5 shrink-0 ${ICON_TONE[item.tone]}`}>
        {item.busy ? <Loader size={14} icon={Icon} /> : <Icon className="h-3.5 w-3.5" />}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <p className="text-body-sm break-keep [overflow-wrap:anywhere]">{item.message}</p>
        {(actions.length > 0 || detail) && <div className="flex flex-wrap gap-1.5">
          {actions.map((action, index) => <Button key={action.testId} type="button" size="compact" variant={index === 0 ? "default" : "outline"}
            disabled={action.disabled} data-testid={action.testId} onClick={() => run(action.onClick)}>{action.label}</Button>)}
          {detail && <Button type="button" size="compact" variant="outline" aria-expanded={expanded} data-testid="toolbar-status-details"
            onClick={() => setExpanded((value) => !value)}>{t("toolbarStatus.details")}</Button>}
          {detail?.raw && expanded && <Button type="button" size="compact" variant="ghost" data-testid="toolbar-status-copy"
            onClick={() => copy(detail.text)}>{copied ? t("toolbarStatus.copied") : t("toolbarStatus.copy")}</Button>}
        </div>}
        {detail && expanded && (detail.raw
          ? <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-sm border bg-background p-2 font-mono text-micro [overflow-wrap:anywhere] select-text" data-testid="toolbar-status-detail">{detail.text}</pre>
          : <p className="text-micro break-keep text-muted-foreground" data-testid="toolbar-status-detail">{detail.text}</p>)}
      </div>
      {dismiss && <Button type="button" variant="ghost" size="icon-xs" className="shrink-0 text-muted-foreground" aria-label={dismiss.label} title={dismiss.label}
        disabled={dismiss.disabled} data-testid={dismiss.testId} onClick={() => run(dismiss.onClick)}><X className="h-3.5 w-3.5" aria-hidden="true" /></Button>}
    </li>
  );
}
