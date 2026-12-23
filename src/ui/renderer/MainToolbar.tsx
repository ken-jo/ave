import { useCallback, useRef, useState, type ReactNode } from "react";
import { Kbd } from "../../components/ui/kbd.js";
import { ArrowDownToLine, Download, RefreshCw, Wrench, X, MoreHorizontal } from "lucide-react";
import { Button } from "../../components/ui/button.js";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent } from "../../components/ui/dropdown-menu.js";
import { ToolbarStatusMenuContext } from "./components/toolbar-status-menu.js";
import { useContainerNarrow } from "./hooks/use-container-narrow.js";
import { useZoomLevel, ZoomIndicator } from "./components/ZoomControls.js";
import { ViewHistoryNav, ViewPathBreadcrumb, type ViewPathNavProps } from "./components/ViewPathNav.js";
import { useTranslation } from "../../i18n/react.js";
import { RemoteA2AActionButton, useRemoteA2ATargets } from "./components/RemoteA2AActionButton.js";
import { ToolbarStatusPill } from "./components/ToolbarStatusPill.js";
import { ToolbarStatusIndicator, type ToolbarStatusItem } from "./components/ToolbarStatusIndicator.js";
import { bootstrapStatusItem, type BootstrapStatusProps } from "./components/bootstrap-status-item.js";
import { PluginUpdatesPill, pluginUpdatesItem, type PluginUpdatesPillProps } from "./components/PluginUpdatesPill.js";
import type { WorkApprovalsProps } from "./components/work-approvals/WorkApprovalsList.js";
import { NotificationBell } from "./components/NotificationBell.js";
import type { NoticeRecord, NotificationHistory } from "./notification-history.js";

const STATUS_OVERFLOW_WIDTH = 768;

/** Every toolbar control must opt out of the title band's drag region to remain clickable. */
function NoDrag({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span
      className={className}
      style={{
        // @ts-expect-error — Electron-specific CSS extension
        WebkitAppRegion: "no-drag",
      }}
    >
      {children}
    </span>
  );
}

import type { UpdateState } from "../../shared/update-state.js";
export type AppUpdateBadgeState = UpdateState;

function isDevMode(): boolean {
  return (window as unknown as { __aveDevMode?: boolean }).__aveDevMode === true;
}

export interface MainToolbarProps {
  notificationHistory?: NotificationHistory;
  onOpenNotification?: (notice: NoticeRecord) => void;
  /** Current location path. Rendered on the band's leading edge, immediately after the sidebar-clearance reserve. */
  viewNav: ViewPathNavProps;
  streaming: boolean;
  hasApiKey: boolean | null;
  onOpenDevTools?: () => void;
  /** Latest app-update state from the main process. */
  appUpdateState?: AppUpdateBadgeState;
  /** When true, the user-initiated download/install IPC is in flight — disables the badge to prevent rapid double-clicks
   * during the IPC round-trip window. */
  appUpdateInFlight?: boolean;
  /** Triggered when the badge is in "available" state and clicked. */
  onDownloadAppUpdate?: () => void | Promise<void>;
  /** Triggered when the badge is in "downloaded" state and clicked. */
  onInstallAppUpdate?: () => void | Promise<void>;
  /** Hide the current available/downloaded app update until a newer version exists. */
  onSkipAppUpdate?: () => void | Promise<void>;
  /** Plugin-update pill wiring. Omitted where no marketplace detector runs. */
  pluginUpdates?: PluginUpdatesPillProps;
  /** Managed-plugin bootstrap pill wiring. Omitted where no bootstrap runs. */
  bootstrapStatus?: BootstrapStatusProps;
  /** Work-level approvals share the notification centre. */
  workApprovals?: WorkApprovalsProps;
  releaseBadge?: ReactNode;
}

export function MainToolbar({
  notificationHistory,
  onOpenNotification,
  viewNav,
  streaming: _streaming,
  hasApiKey: _hasApiKey,
  onOpenDevTools,
  appUpdateState = { kind: "idle" },
  appUpdateInFlight = false,
  onDownloadAppUpdate,
  onInstallAppUpdate,
  onSkipAppUpdate,
  pluginUpdates,
  bootstrapStatus,
  workApprovals,
  releaseBadge,
}: MainToolbarProps) {
  const { t } = useTranslation();
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const { isNarrow: overflow } = useContainerNarrow(toolbar, { enter: STATUS_OVERFLOW_WIDTH, exit: STATUS_OVERFLOW_WIDTH });
  const inboxRef = useRef<HTMLButtonElement>(null);
  const focusInbox = useCallback(() => inboxRef.current?.focus(), []);
  const remoteTargets = useRemoteA2ATargets();
  const hasDevTools = isDevMode() && onOpenDevTools !== undefined;
  const zoomLevel = useZoomLevel();
  const hasCommands = hasDevTools || zoomLevel !== 0 || (remoteTargets?.length ?? 0) > 0;
  const appUpdate: AppUpdateProps = { state: appUpdateState, inFlight: appUpdateInFlight, onDownload: onDownloadAppUpdate, onInstall: onInstallAppUpdate, onSkip: onSkipAppUpdate };
  // A wide band has room for each update beside the indicator; a narrow one folds them into it, never into the command menu.
  const statusItems = [
    bootstrapStatus ? bootstrapStatusItem(t, bootstrapStatus) : null,
    overflow ? appUpdateItem(t, appUpdate) : null,
    overflow && pluginUpdates ? pluginUpdatesItem(t, pluginUpdates) : null,
  ].filter((item): item is ToolbarStatusItem => item !== null);
  const devControl = (<>
      {hasDevTools && (
        <NoDrag className="shrink-0">
          <ToolbarStatusPill
            tone="warning"
            icon={Wrench}
            label="Dev"
            title={t("mainToolbar.devToolsTooltip")}
            ariaLabel={t("mainToolbar.devToolsTitle")}
            trailing={
              <Kbd tone="inherit">⇧⌘D</Kbd>
            }
            onClick={onOpenDevTools}
            testId="dev-tools-toggle"
          />
        </NoDrag>
      )}
  </>);
  // Commands only: a state never hides in the narrow band's menu.
  const commandControls = (<>
      <NoDrag className="shrink-0 empty:hidden">
        <ZoomIndicator />
      </NoDrag>
      <NoDrag className="shrink-0 empty:hidden">
        <RemoteA2AActionButton targets={remoteTargets} />
      </NoDrag>
  </>);
  // The toolbar content lives IN the window-control band (CustomTitleBar): back / forward and the location path on the
  // leading edge, then a spacer (it stays a drag region) that pushes the status controls to the far-right edge. Each control
  // is wrapped `no-drag` so the surrounding band stays draggable.
  return (
    <div
      ref={setToolbar}
      data-testid="main-toolbar"
      className="flex min-w-min flex-1 items-center gap-(--chrome-gap-tight) max-[300px]:gap-(--chrome-gap-hair) sm:gap-(--chrome-gap)"
    >
      {/* ── Location path, on the band's LEADING edge. The band itself reserves
          the sidebar card's width (CustomTitleBar's `leadClearance`), so this
          starts exactly where that card ends. Width-capped so a long path
          truncates rather than eating the drag region the user grabs to move
          the window. */}
      {/* Back / forward move between routes, across projects too (case 10). */}
      <NoDrag className="flex shrink-0 items-center">
        <ViewHistoryNav
          canGoBack={viewNav.canGoBack}
          canGoForward={viewNav.canGoForward}
          backLabel={viewNav.backLabel}
          forwardLabel={viewNav.forwardLabel}
          onBack={viewNav.onBack}
          onForward={viewNav.onForward}
        />
      </NoDrag>
      <NoDrag className="hidden min-w-0 max-w-[45%] shrink items-center overflow-hidden md:flex">
        <ViewPathBreadcrumb segments={viewNav.segments} onSelectSegment={viewNav.onSelectSegment} />
      </NoDrag>

      <div className="@container/toolbar-spare flex min-w-0 flex-1 items-center justify-end" data-testid="main-toolbar-drag-band">
        {releaseBadge}
      </div>

      {!overflow && <>
        <NoDrag className="shrink-0 empty:hidden"><AppUpdateBadge {...appUpdate} /></NoDrag>
        {pluginUpdates && <NoDrag className="shrink-0 empty:hidden"><PluginUpdatesPill {...pluginUpdates} /></NoDrag>}
        {commandControls}
      </>}
      <NoDrag className="shrink-0 empty:hidden">
        <ToolbarStatusIndicator items={statusItems} iconOnly={overflow} onEmptied={focusInbox} />
      </NoDrag>
      {overflow && hasCommands && (
        <NoDrag className="shrink-0">
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon" className="h-(--chrome-control-height) w-(--chrome-control-height) shrink-0" aria-label={t("mainToolbar.moreMenu")} title={t("mainToolbar.moreMenu")} data-testid="toolbar-more-menu-trigger">
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-w-[calc(100vw-1rem)] max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto" data-testid="toolbar-more-menu">
              <ToolbarStatusMenuContext.Provider value={true}>
                {commandControls}
                {devControl}
              </ToolbarStatusMenuContext.Provider>
            </DropdownMenuContent>
          </DropdownMenu>
        </NoDrag>
      )}
      <NoDrag className="shrink-0">
        <NotificationBell triggerRef={inboxRef} history={notificationHistory} workApprovals={workApprovals} onOpenNotification={onOpenNotification} />
      </NoDrag>
      {!overflow && devControl}

      {/* The work-panel toggle used to sit here. It moved into the chat
          group's own header: the panel shows what THAT conversation is doing,
          and one window-level button cannot mean the right thing once more
          than one conversation is on screen. */}
    </div>
  );
}

interface AppUpdateProps {
  state: AppUpdateBadgeState;
  inFlight: boolean;
  onDownload?: () => void | Promise<void>;
  onInstall?: () => void | Promise<void>;
  onSkip?: () => void | Promise<void>;
}

/** The app update as the band's status slot and the wide band's badge both show it. */
function appUpdateItem(t: ReturnType<typeof useTranslation>["t"], { state, inFlight, onDownload, onInstall, onSkip }: AppUpdateProps): ToolbarStatusItem | null {
  if (state.kind === "idle") return null;
  const id = "app-update";
  const { version } = state;
  if (state.kind === "downloading") {
    return { id, tone: "muted", icon: RefreshCw, busy: true, label: `${state.percent}%`, message: t("mainToolbar.downloadingTitle", { version, percent: state.percent }) };
  }
  const available = state.kind === "available";
  return {
    id,
    tone: available ? "info" : "success",
    icon: available ? ArrowDownToLine : Download,
    label: available ? `v${version}` : t("mainToolbar.applyUpdate", { version }),
    message: t(available ? "mainToolbar.updateAvailableTitle" : "mainToolbar.downloadedTitle", { version }),
    actions: [
      available
        ? { label: t("mainToolbar.updateDownload"), onClick: () => void onDownload?.(), disabled: inFlight, testId: "app-update-badge-available" }
        : { label: t("mainToolbar.updateRestart"), onClick: () => void onInstall?.(), disabled: inFlight, testId: "app-update-badge-downloaded" },
      ...(onSkip ? [{ label: t("mainToolbar.updateSkip"), onClick: () => void onSkip(), disabled: inFlight, testId: "app-update-skip" }] : []),
    ],
  };
}

function AppUpdateBadge(props: AppUpdateProps) {
  const { t } = useTranslation();
  const { state } = props;
  const item = appUpdateItem(t, props);
  if (state.kind === "idle" || !item) return null;
  const { version } = state;
  const [act, skip] = item.actions ?? [];
  return (
    <ToolbarStatusPill
      tone={item.tone}
      icon={item.icon}
      busy={item.busy}
      label={item.label}
      title={item.message}
      ariaLabel={state.kind === "downloading"
        ? t("mainToolbar.downloadingAriaLabel", { percent: state.percent })
        : t(state.kind === "available" ? "mainToolbar.updateDownloadAriaLabel" : "mainToolbar.updateInstallAriaLabel", { version })}
      onClick={act?.onClick}
      disabled={act ? act.disabled : true}
      testId={act?.testId ?? "app-update-badge-downloading"}
      secondaryAction={skip && {
        icon: X,
        title: t("mainToolbar.skipUpdateTitle", { version }),
        ariaLabel: t("mainToolbar.skipUpdateAriaLabel", { version }),
        onClick: skip.onClick,
        disabled: skip.disabled,
        testId: skip.testId,
      }}
    />
  );
}
