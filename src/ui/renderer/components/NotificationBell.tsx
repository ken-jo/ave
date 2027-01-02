import { useEffect, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { Inbox, X } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Badge } from "../../../components/ui/badge.js";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover.js";
import { useTranslation } from "../../../i18n/react.js";
import { noticeOpensPlace } from "../../../shared/notification-types.js";
import { formatIpcError } from "../format-ipc-error.js";
import { createNotificationHistory, notificationCounts, type NotificationHistory, type NoticeRecord } from "../notification-history.js";
import { useWorkApprovals, type WorkApprovalsRequest } from "../hooks/use-work-approvals.js";
import { WorkApprovalsList, type WorkApprovalsProps } from "./work-approvals/WorkApprovalsList.js";
import { approvalAge } from "./work-approvals/WorkApprovalStack.js";

const ALL_PROJECTS: WorkApprovalsRequest = { allProjects: true };
const EMPTY_APPROVALS_API: WorkApprovalsProps["api"] = {};
const SEVERITY_DOT = { info: "bg-info-fill", success: "bg-success-fill", warning: "bg-warning-fill", error: "bg-destructive-fill" };

export function NotificationBell({ history: suppliedHistory, workApprovals, onOpenNotification, triggerRef }: {
  history?: NotificationHistory;
  workApprovals?: WorkApprovalsProps;
  onOpenNotification?: (notice: NoticeRecord) => void;
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  const { t } = useTranslation();
  const [localHistory] = useState(createNotificationHistory);
  const history = suppliedHistory ?? localHistory;
  const records = useSyncExternalStore(history.subscribe, history.getSnapshot);
  const { state } = useWorkApprovals(workApprovals?.api ?? EMPTY_APPROVALS_API, ALL_PROJECTS);
  const approvalState = workApprovals ? state : { status: "ready" as const, items: [], projects: [], total: 0, requestKey: "all" };
  const approvals = approvalState.status === "ready" ? approvalState.total : 0;
  const counts = notificationCounts(records);
  const [open, setOpen] = useState(false);
  const [clock, setClock] = useState(Date.now);
  const pendingAction = useRef<(() => void) | null>(null);
  const handleOpenChange = (value: boolean) => { history.setOpen(value); setOpen(value); };
  useEffect(() => {
    if (!open) return;
    setClock(Date.now());
    const timer = setInterval(() => setClock(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [open]);
  useEffect(() => () => history.setOpen(false), [history]);
  const navigate = (action: () => void) => { pendingAction.current = action; handleOpenChange(false); };
  const listFailed = approvalState.status === "error";
  const failed = counts.error || listFailed;
  return <Popover open={open} onOpenChange={handleOpenChange}>
    <PopoverTrigger asChild>
      <Button ref={triggerRef} type="button" variant="ghost" size="icon" className="relative h-(--chrome-control-height) w-(--chrome-control-height) shrink-0"
        data-testid="notification-bell" aria-label={t("notificationCenter.label", { approvals, unread: counts.unread })}
        title={listFailed ? formatIpcError(approvalState.error, undefined) : t("notificationCenter.title")}>
        <Inbox className="h-4 w-4" aria-hidden="true" />
        {approvals > 0 && <Badge aria-hidden="true" data-testid="notification-bell-count" className="pointer-events-none absolute -right-1 top-0 h-3.5 min-w-3.5 justify-center p-0 text-tiny leading-none">{approvals}</Badge>}
        {(counts.unread > 0 || listFailed) && <span data-testid={failed ? "notification-bell-error" : "notification-bell-unread"} aria-hidden="true" className={`pointer-events-none absolute bottom-1 right-1 h-2 w-2 rounded-full ${failed ? "bg-destructive-fill" : "bg-info-fill"}`} />}
      </Button>
    </PopoverTrigger>
    <PopoverContent align="end" data-testid="notification-center" aria-label={t("notificationCenter.title")}
      className="w-96 max-w-[calc(100vw-1rem)] max-h-(--radix-popover-content-available-height) overflow-y-auto p-0"
      onOpenAutoFocus={(event) => {
        // The first control clears the list; a second Enter after opening by keyboard must not reach it.
        event.preventDefault();
        (event.currentTarget as HTMLElement).focus();
      }}
      onCloseAutoFocus={() => {
        const action = pendingAction.current;
        if (!action) return;
        pendingAction.current = null;
        queueMicrotask(action);
      }}>
      <WorkApprovalsList state={approvalState} projectRoot={workApprovals?.projectRoot} now={() => clock}
        onOpenItem={(key, root) => navigate(() => workApprovals?.onOpenItem(key, root))}
        onOpenAll={() => { handleOpenChange(false); workApprovals?.onOpenAll(); }} />
      <section data-testid="notification-history">
        <header className="flex items-baseline justify-between gap-2 border-y px-3 py-2">
          <h2 className="text-body-sm font-semibold">{t("notificationCenter.notices")}</h2>
          <button type="button" disabled={records.length === 0} className="text-micro text-muted-foreground disabled:opacity-50 hover:underline"
            data-testid="notification-history-clear-all" onClick={history.clearAll}>{t("notificationCenter.clearAll")}</button>
        </header>
        {records.length === 0 && <p className="px-3 py-4 text-body-sm text-muted-foreground">{t("notificationCenter.empty")}</p>}
        <ul className="divide-y">
          {records.map((notice) => <li key={notice.id} data-testid="notification-history-row" data-notice-id={notice.id} data-severity={notice.severity} className="flex items-start gap-2 px-3 py-3">
            <span aria-hidden="true" className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${SEVERITY_DOT[notice.severity]}`} />
            <div className="min-w-0 flex-1 space-y-1">
              {notice.title && <p className="break-keep text-body-sm font-medium [overflow-wrap:anywhere]">{notice.title}</p>}
              <p className="max-h-40 overflow-y-auto break-keep text-body-sm [overflow-wrap:anywhere]">{notice.detail ?? notice.message}</p>
              <p className="text-micro text-muted-foreground">{t(`notificationCenter.source.${notice.source}`)} · <time dateTime={new Date(notice.createdAt).toISOString()}>{approvalAge(new Date(notice.createdAt).toISOString(), clock)}</time></p>
              <div className="flex flex-wrap gap-2 empty:hidden">
                {notice.notification && noticeOpensPlace(notice.notification) && onOpenNotification && <button type="button" className="text-micro underline" onClick={() => navigate(() => onOpenNotification(notice))}>{t("statusBar.toastDetailsAction")}</button>}
                {(notice.actions ?? (notice.action ? [notice.action] : [])).map((action) => <button key={action.key ?? action.label} type="button" disabled={action.disabled}
                  className="text-micro underline disabled:opacity-50" onClick={() => navigate(action.run)}>{action.label}</button>)}
              </div>
            </div>
            <Button type="button" variant="ghost" size="icon-sm" data-testid="notification-history-clear"
              aria-label={t("notificationCenter.clear", { message: notice.message })} onClick={() => history.clear(notice.id)}><X aria-hidden="true" /></Button>
          </li>)}
        </ul>
      </section>
    </PopoverContent>
  </Popover>;
}
