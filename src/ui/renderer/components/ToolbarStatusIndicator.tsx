import { useEffect, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Loader } from "../../../components/ui/loader.js";
import { useTranslation } from "../../../i18n/react.js";
import { useCopyFlash } from "../hooks/use-copy-flash.js";
import { ToolbarStatusPill, type ToolbarStatusPillTone } from "./ToolbarStatusPill.js";

interface ToolbarStatusItemAction {
  label: string;
  /** Names the subject where `label` alone does not. */
  ariaLabel?: string;
  title?: string;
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
  /** What the state asks for. */
  actions?: ToolbarStatusItemAction[];
  /** Let the state go without acting on it: skip an update, clear a report. */
  dismiss?: ToolbarStatusItemAction;
}

const SEVERITY: Record<ToolbarStatusPillTone, number> = { destructive: 0, warning: 1, success: 2, info: 3, muted: 4 };
const ICON_TONE: Record<ToolbarStatusPillTone, string> = {
  destructive: "ave-mark-destructive", warning: "ave-mark-warning", success: "ave-mark-success", info: "ave-mark-info", muted: "text-muted-foreground",
};

/** The title band's one place for the app's own state: the most serious item in front, all of them in its list. */
export function ToolbarStatusIndicator({ items, iconOnly = false, onEmptied, testId = "toolbar-status-indicator" }: {
  items: readonly ToolbarStatusItem[];
  iconOnly?: boolean;
  /** The indicator left the band while it or its explanation held focus. */
  onEmptied?: () => void;
  testId?: string;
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
      trailing={items.length > 1 && <span className="tabular-nums" data-testid="toolbar-status-more">+{items.length - 1}</span>}
      ariaLabel={items.length === 1 ? status : t("toolbarStatus.withMore", { status, count: items.length - 1 })}
      iconOnly={iconOnly}
      testId={testId}
      onFocusChange={(focused) => { if (focused || document.hasFocus()) heldFocus.current = focused; }}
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
            {ordered.map((item) => <StatusRow key={item.id} item={item} lead={item === lead} run={run} />)}
          </ul>
        ),
      }}
    />
  );
}

function StatusRow({ item, lead, run }: { item: ToolbarStatusItem; lead: boolean; run: (action: () => void) => void }) {
  const { t } = useTranslation();
  // The text the user opened: another one starts closed, while a repeat of the same state stays as it is.
  const [openedDetail, setOpenedDetail] = useState<string | null>(null);
  const { copied, copy } = useCopyFlash();
  const Icon = item.icon;
  const { detail, actions = [], dismiss } = item;
  const expanded = detail !== undefined && openedDetail === detail.text;
  const button = (action: ToolbarStatusItemAction, variant: "default" | "outline" | "ghost") => (
    <Button key={action.testId} type="button" size="sm" variant={variant} className={action === dismiss ? "text-muted-foreground" : undefined}
      disabled={action.disabled} aria-label={action.ariaLabel} title={action.title} data-testid={action.testId} onClick={() => run(action.onClick)}>{action.label}</Button>
  );
  return (
    <li className="flex items-start gap-2 p-3" data-testid="toolbar-status-row" data-status={item.id}>
      <span aria-hidden="true" className={`mt-0.5 shrink-0 ${ICON_TONE[item.tone]}`}>
        {item.busy ? <Loader size={14} icon={Icon} /> : <Icon className="h-3.5 w-3.5" />}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <p className="text-body-sm break-keep [overflow-wrap:anywhere]">{item.message}</p>
        {(actions.length > 0 || detail || dismiss) && <div className="flex flex-wrap gap-1.5">
          {actions.map((action) => button(action, lead ? "default" : "outline"))}
          {detail && <Button type="button" size="sm" variant="outline" aria-expanded={expanded} data-testid="toolbar-status-details"
            onClick={() => setOpenedDetail(expanded ? null : detail.text)}>{t("toolbarStatus.details")}</Button>}
          {dismiss && button(dismiss, "ghost")}
        </div>}
        {detail && expanded && (detail.raw
          ? <div className="relative rounded-sm border bg-background">
              <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap p-2 pt-7 font-mono text-micro [overflow-wrap:anywhere] select-text" data-testid="toolbar-status-detail">{detail.text}</pre>
              <Button type="button" size="sm" variant="ghost" className="absolute right-0.5 top-0.5" data-testid="toolbar-status-copy"
                onClick={() => copy(detail.text)}>{copied ? t("toolbarStatus.copied") : t("toolbarStatus.copy")}</Button>
            </div>
          : <p className="text-micro break-keep text-muted-foreground" data-testid="toolbar-status-detail">{detail.text}</p>)}
      </div>
    </li>
  );
}
