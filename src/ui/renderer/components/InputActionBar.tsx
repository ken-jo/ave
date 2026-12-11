/** Main composer actions and session controls share one line. */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Kbd } from "../../../components/ui/kbd.js";
import { ArrowUp, Brain, Check, ChevronRight, HelpCircle, Lightbulb, Paperclip, Square } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { useApprovalSurfaceNotice } from "../hooks/use-approval.js";
import { Checkbox } from "../../../components/ui/checkbox.js";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover.js";
import { SandboxRestartDialog } from "./SandboxRestartDialog.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip.js";
import { t } from "../../../i18n/runtime.js";
import { useTranslation } from "../../../i18n/react.js";
import { resolveActiveChatModel } from "../../../shared/active-chat-model.js";
import { isSubscriptionRuntimeId, subscriptionRuntimeDescriptor } from "../../../shared/subscription-runtime.js";
import type { PluginEntry } from "../types.js";
import { SandboxStatusBadge } from "./SandboxStatusBadge.js";
import { SlashPicker } from "./SlashPicker.js";
import { ReasoningLevelControl, useReasoningLevel } from "./ReasoningSlider.js";
import type { ReasoningLevel } from "./ReasoningSlider.js";
import { getApi } from "../api-client.js";
import { formatIpcError } from "../format-ipc-error.js";
import { isIpcErrorResult } from "../types.js";
import { modelCardChoices, type ModelCardChoice } from "../hooks/use-settings.js";
import type { AppSettings } from "../types.js";
import type { RolePreset } from "../../../data/role-presets.js";
import type { McpPromptEntry } from "./slash-picker-data.js";
import type { AgentPluginTemplatePrompt } from "../../../shared/agent-plugin-prompt.js";
import type { CustomCommandEntry } from "../../../shared/custom-command.js";
import type { InputStatusRow } from "../hooks/use-input-status-row.js";
import type { ExecutionMode, ExecutionModeDisplay } from "../../../shared/permission-mode.js";
import { EXEC_MODE_OPTIONS } from "../constants.js";
import type {
  ShellSandboxStatusInfo,
  ShellSandboxUnavailableCause,
} from "../../../shared/sandbox-capability-info.js";
import { EnvForcedNotice } from "./EnvForcedNotice.js";
import { PlanUsageComposerControls } from "./PlanUsageComposerControls.js";
import { errorMessage } from "../../../shared/error-message.js";
import { useShortcutHint } from "../hooks/use-shortcuts.js";
import type { ShortcutId } from "../../../shared/shortcuts.js";
import { useConversationShellRoute } from "../hooks/use-conversation-shell-route.js";
import { ShellTaskCommands, ShellTasksScope, useShellTasks } from "./ShellTasksPanel.js";
import { MODEL_CHOOSER_SECTION, MODEL_PROVIDERS_SECTION, requestSettingsSection } from "../utils/app-shell-requests.js";

export interface InputActionBarProps {
  helpSlot?: ReactNode;
  statusSlot?: ReactNode;
  // Leading; slash/command picker (folds plugins/mcp/skills inside its own categories, so
  // there is no separate plugin grid button: the sidebar already surfaces plugins + marketplace).
  plugins: PluginEntry[];
  onSelectPlugin: (viewKey: string) => void;
  onInsertSlashCommand: (cmd: string) => void;
  onRunMcpPrompt: (prompt: McpPromptEntry) => void;
  onRunPluginPrompt: (prompt: AgentPluginTemplatePrompt) => void;
  /** Lists this tile's custom slash commands; absent on surfaces without the channel. */
  loadCustomCommands?: () => Promise<{ commands: CustomCommandEntry[] }>;
  slashPickerOpen: boolean;
  onSlashPickerOpenChange: (open: boolean) => void;
  // Leading; attachment picker (single unified button, no count badge; count lives on the in-composer chip).
  onAttach: () => void | Promise<void>;
  attachDisabled: boolean;

  attachDisabledReason?: "limit" | "no-api-key" | "subscription-unsupported" | "runtime-pending";
  attachDisabledSubscriptionProvider?: string;
  // Leading; role preset (persona). Chosen inside the command menu, as its first submenu; there is no button of its own.
  rolePresets: RolePreset[];
  activePresetId: string;
  onSelectPreset: (id: string) => void;

  // Trailing; turn controls (merged from the former BottomActionRow).

  isBusy: boolean;

  isSendDisabled: boolean;
  /** Why Send is unavailable mid-turn, such as the draft being over the queue limit. Disables Send and is its tooltip. */
  sendDisabledReason?: string;
  /** Whether there is draft text or an attachment to show Send alongside Stop. */
  hasDraft: boolean;
  /** Send click (= Enter). intent capture lives in the caller. */
  onSend: () => void;
  /** A turn-parking approval is pending: stop would abort (or inject the queue into) the turn the approval is holding. */
  isStopDisabled?: boolean;

  onCancel: () => void;
  /** What Enter does while a turn runs: names Send and the guide's Enter and Alt+Enter rows. Absent when idle. */
  busyEnterMode?: "steer" | "queue";
}

function attachButtonLabel(
  disabled: boolean,
  reason: "limit" | "no-api-key" | "subscription-unsupported" | "runtime-pending",
  subscriptionProvider?: string,
): string {
  if (!disabled) return t("inputActionBar.attachEnabled");
  if (reason === "runtime-pending") {
    return t("subscriptionProvidersSection.statusChecking");
  }
  if (reason === "subscription-unsupported") {
    return t("app.subscriptionAttachmentUnsupported", {
      provider: subscriptionProvider ?? "subscription",
    });
  }
  if (reason === "no-api-key") return t("inputActionBar.attachDisabledNoApiKey");
  return t("inputActionBar.attachDisabledLimit");
}

const PERMISSION_LABEL_KEYS: Record<ExecutionModeDisplay, string> = {
  strict: "permissionModeBadge.labelStrict",
  auto: "permissionModeBadge.labelAuto",
  allow: "permissionModeBadge.labelAllow",
  unknown: "permissionModeBadge.labelUnknown",
};

// Per-mode TEXT color (no pill/outline); reuses the PermissionModeBadge color

const PERMISSION_TEXT_COLOR: Record<ExecutionModeDisplay, string> = {
  strict: "text-destructive",
  auto: "text-warning",
  allow: "text-success",
  unknown: "text-input-bar-placeholder",
};

export function InputActionBar({
  helpSlot,
  statusSlot,
  plugins,
  onSelectPlugin,
  onInsertSlashCommand,
  onRunMcpPrompt,
  onRunPluginPrompt,
  loadCustomCommands,
  slashPickerOpen,
  onSlashPickerOpenChange,
  onAttach,
  attachDisabled,
  attachDisabledReason = "limit",
  attachDisabledSubscriptionProvider,
  rolePresets,
  activePresetId,
  onSelectPreset,
  isBusy,
  isSendDisabled,
  sendDisabledReason,
  hasDraft,
  onSend,
  isStopDisabled,
  onCancel,
  busyEnterMode,
}: InputActionBarProps) {
  return (
    <div
      data-testid="input-action-bar"
      // SpotlightTour anchor. Step 2 of `first-boot-essentials` pins to this action-bar root, see `default-tour-scenarios.ts`.
      data-tour-anchor="input-action-bar"
      className="flex min-w-0 flex-nowrap items-center gap-1.5 px-3 py-2"
    >
      {/* The command menu includes the persona selector. */}
      {/* The same gap as between attach and the context ring, and inside the trailing cluster: one even row of controls. */}
      <div className="flex shrink-0 flex-nowrap items-center gap-1.5" data-testid="iab-leading">
        <SlashPicker
          personas={rolePresets}
          activePersonaId={activePresetId}
          onSelectPersona={onSelectPreset}
          plugins={plugins}
          onSelectPlugin={onSelectPlugin}
          onInsert={onInsertSlashCommand}
          onRunMcpPrompt={onRunMcpPrompt}
          onRunPluginPrompt={onRunPluginPrompt}
          {...(loadCustomCommands ? { loadCustomCommands } : {})}
          open={slashPickerOpen}
          onOpenChange={onSlashPickerOpenChange}
        />

        <AttachButton
          onAttach={onAttach}
          disabled={attachDisabled}
          disabledReason={attachDisabledReason}
          disabledSubscriptionProvider={attachDisabledSubscriptionProvider}
        />
      </div>

      {statusSlot}

      {/* Help and the turn control keep their width while the labels shrink. */}
      <div
        className="ml-auto flex shrink-0 flex-nowrap items-center gap-1.5 overflow-hidden pr-2"
        data-testid="iab-trailing"
      >
        {helpSlot ?? <ShortcutsButton busyEnterMode={busyEnterMode} />}
        <TurnControlButton
          isBusy={isBusy}
          hasDraft={hasDraft}
          isSendDisabled={isSendDisabled}
          {...(sendDisabledReason === undefined ? {} : { sendDisabledReason })}
          onSend={onSend}
          isStopDisabled={isStopDisabled}
          onCancel={onCancel}
          busyEnterMode={busyEnterMode}
        />
      </div>
    </div>
  );
}

interface TurnControlButtonProps {
  isBusy: boolean;
  /** See {@link InputActionBarProps.hasDraft}. */
  hasDraft: boolean;
  isSendDisabled: boolean;
  /** See {@link InputActionBarProps.sendDisabledReason}. */
  sendDisabledReason?: string;
  onSend: () => void;
  /** See {@link InputActionBarProps.isStopDisabled}. */
  isStopDisabled?: boolean;
  onCancel: () => void;
  busyEnterMode?: "steer" | "queue";
}

/** Share the host activity state across Stop and the draft send action. */
export function TurnControlButton({
  isBusy,
  hasDraft,
  isSendDisabled,
  sendDisabledReason,
  onSend,
  isStopDisabled = false,
  onCancel,
  busyEnterMode,
}: TurnControlButtonProps) {
  const { t } = useTranslation();
  const showStop = isBusy && !hasDraft;
  const stopLabel = t("bottomActionRow.cancelButton");
  const sendLabel = isBusy && busyEnterMode
    ? t(busyEnterMode === "steer" ? "composerBusyEnter.steerAction" : "composerBusyEnter.queueAction")
    : t("bottomActionRow.sendButton");
  return (
    <>
      {isBusy && hasDraft && (
        <TurnControl showStop disabled={isStopDisabled} onClick={onCancel} label={stopLabel} />
      )}
      <TurnControl
        showStop={showStop}
        disabled={showStop ? isStopDisabled : isSendDisabled || sendDisabledReason !== undefined}
        onClick={showStop ? onCancel : onSend}
        label={showStop ? stopLabel : sendLabel}
        {...(!showStop && sendDisabledReason !== undefined ? { disabledReason: sendDisabledReason } : {})}
      />
    </>
  );
}

function TurnControl({ showStop, disabled, onClick, label, disabledReason }: {
  showStop: boolean;
  disabled: boolean;
  onClick: () => void;
  label: string;
  disabledReason?: string;
}) {
  const button = (
    <Button
      type="button"
      /* Quiet whenever it cannot act: a disabled SOLID button is a near-black disc at 50% opacity, which reads as a broken grey blob rather than "waiting". Inert it borrows the leading cluster's outline treatment, so an idle composer shows one calm row of controls; it goes solid the instant the button can actually do something. */
      variant={disabled ? "outline" : "default"}
      size="icon-sm"
      onClick={onClick}
      disabled={disabled}
      data-testid={showStop ? "composer-cancel-button" : "composer-send-button"}
      title={label}
      aria-label={label}
      // Enter sends (or, while busy, takes the action the label names); the opposite busy action stays on the guide.
      aria-keyshortcuts={showStop ? undefined : "Enter"}
      aria-description={disabledReason}
      className={
        "rounded-full " +
        (disabled
          ? "text-input-bar-action"
          : "")
      }
    >
      {/* Keyed so the send↔stop swap is a crossfade on the SAME button,
          not an instant glyph substitution that reads as two buttons
          trading places. */}
      <span
        key={showStop ? "stop" : "send"}
        className="ave-turn-control-glyph inline-flex items-center justify-center"
      >
        {showStop
          ? <Square className="h-3 w-3 fill-current" strokeWidth={0} />
          : <ArrowUp className="h-3.5 w-3.5" strokeWidth={2.5} />}
      </span>
    </Button>
  );
  // A disabled button takes no pointer events, so the reason's tooltip sits on a wrapper that does. The wrapper is always
  // there: swapping it in would remount the button and replay the send/stop crossfade as the draft crosses the limit.
  return (
    <span className="inline-flex shrink-0" title={disabledReason}>
      {button}
    </span>
  );
}

interface AttachButtonProps {
  onAttach: () => void | Promise<void>;
  disabled: boolean;
  disabledReason?: "limit" | "no-api-key" | "subscription-unsupported" | "runtime-pending";
  disabledSubscriptionProvider?: string;
}

/** Single unified attach button; images, files, anything except the deny-listed dangerous extensions. The
 * chip count badge lives on the inline composer chip (n/5), not here. Shared by every composer surface. */
export function AttachButton({
  onAttach,
  disabled,
  disabledReason = "limit",
  disabledSubscriptionProvider,
}: AttachButtonProps) {
  const label = attachButtonLabel(disabled, disabledReason, disabledSubscriptionProvider);
  return (
    <Button
      variant="outline"
      size="icon-sm"
      onClick={() => void onAttach()}
      disabled={disabled}
      data-testid="iab-attach-button"
      className="text-input-bar-action hover:text-input-bar-action"
      title={label}
      aria-label={label}
    >
      <Paperclip className="h-3.5 w-3.5" />
    </Button>
  );
}

/** Session controls in the main composer's action row. */
export interface ComposerStatusRowProps {
  sessionId?: string;
  /** Resolved model / permission / active fields (from useInputStatusRow). */
  statusRow: InputStatusRow;
  /** Token progress ring, composed by the caller (ring + cost detail). Leftmost. */
  ringSlot: ReactNode;
  /** The session's tasks chip, drawn right after the ring; absent when the plan is empty. */
  tasksSlot?: ReactNode;
  /** The session's goal chip, drawn after the tasks chip; absent when there is no goal. */
  goalSlot?: ReactNode;
  /** Opens Settings → LLM; the model card's way to the full catalogue. */
  onOpenModelSettings: () => void;
  /** Opens Settings → Permissions when the permission cell is clicked. */
  onOpenPermissions?: () => void;
  /** Opens the deferred approval queue dialog. Separate from permission settings. */
  onOpenApprovalQueue?: () => void;
  /** Thinking (extended reasoning) toggle + depth. */
  enableThinkingChat: boolean;
  /** Whether the selected runtime accepts this app-controlled reasoning setting. */
  reasoningAvailable?: boolean;
  onToggleThinking: (next: boolean) => void | Promise<void>;
}

export function ComposerStatusRow({
  sessionId,
  statusRow,
  ringSlot,
  tasksSlot,
  goalSlot,
  onOpenModelSettings,
  onOpenPermissions,
  onOpenApprovalQueue,
  enableThinkingChat,
  reasoningAvailable = true,
  onToggleThinking,
}: ComposerStatusRowProps) {
  const { t } = useTranslation();
  const { vendorModel, activeChatModel, permissionMode, pendingApprovals } = statusRow;
  const shellRoute = useConversationShellRoute(sessionId);
  const isHostRoute = shellRoute.current?.route === "host";
  const routeErrorId = useId();
  const restoreError = isHostRoute && shellRoute.error !== undefined
    ? formatIpcError(shellRoute.error, undefined) : undefined;
  // No connected provider means no model: the row offers setup in the model's place instead of naming the vendor default
  // nobody chose. A retired provider keeps its picker; choosing a model there is how the retirement notice is resolved.
  const noActiveModel = activeChatModel?.kind === "none" && activeChatModel.reason === "no-connected-provider";
  // The row names the model only. Which vendor serves it is a detail of the route, not of the sentence the person is about to send; it belongs in the model card the cell opens, next to the models they can switch
  // to. One case survives the strip whole: before a model is chosen the label is the vendor alone (or "not configured"), with no " · " to cut at; and that is right, because there is no model name yet to show instead.
  const displayModel = stripVendorPrefix(vendorModel);

  return (
    <div
      data-testid="iab-status-row"
      className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto whitespace-nowrap py-0.5 text-caption text-muted-foreground [scrollbar-width:none]"
    >
      <span className="shrink-0" data-testid="iab-status-ring">
        {ringSlot}
      </span>
      {tasksSlot}
      {goalSlot}
      <span className="mr-auto" aria-hidden="true" />
      {pendingApprovals > 0 && (onOpenApprovalQueue ? (
        <button
          type="button"
          onClick={onOpenApprovalQueue}
          data-testid="iab-status-pending"
          className="min-w-5 truncate rounded-full border border-warning px-1.5 tabular-nums text-warning transition-opacity duration-(--motion-fast) ease-standard hover:opacity-80 focus:outline-none focus-visible:ring-1 focus-visible:ring-input-bar-focus motion-reduce:transition-none"
          title={t("permissionModeBadge.queueButtonLabel", {
            pendingText: t("permissionModeBadge.pendingTextCount", { count: pendingApprovals }),
          })}
        >
          <span data-testid="permission-pending-badge">
            {t("permissionModeBadge.queueLabelCount", { count: pendingApprovals })}
          </span>
        </button>
      ) : (
        <span
          data-testid="iab-status-pending"
          className="min-w-5 truncate rounded-full border border-warning px-1.5 tabular-nums text-warning"
          title={t("permissionModeBadge.pendingTextCount", { count: pendingApprovals })}
        >
          <span data-testid="permission-pending-badge">
            {t("permissionModeBadge.queueLabelCount", { count: pendingApprovals })}
          </span>
        </span>
      ))}

      {isHostRoute ? (
        <button
          type="button"
          className="shrink-0 rounded-full border border-warning px-1.5 text-caption text-warning focus-visible:ring-1"
          data-testid="composer-host-commands"
          aria-describedby={restoreError === undefined ? undefined : routeErrorId}
          title={t("inputActionBar.conversationIsolationRestore")}
          aria-label={t("inputActionBar.conversationIsolationRestore")}
          disabled={shellRoute.busy || shellRoute.current?.availability !== "available"}
          onClick={() => void shellRoute.change("contained")}
        >
          {t("inputActionBar.conversationHostCommands")}
        </button>
      ) : null}
      {restoreError === undefined ? null : (
        <span id={routeErrorId} role="alert" className="shrink-0 text-destructive">
          {restoreError}
        </span>
      )}
      <PermissionQuickPicker
        permissionMode={permissionMode}
        onOpenPermissions={onOpenPermissions}
        conversationRouteSlot={<ConversationShellRouteRow shellRoute={shellRoute} />}
      />
      {noActiveModel ? (
        <button
          type="button"
          data-testid="iab-status-model-setup"
          data-tour-anchor="model-picker"
          // A section link lands on the provider list even in a narrow pane, which opens Settings at its category list.
          onClick={() => { if (!requestSettingsSection({ tab: "llm", section: MODEL_PROVIDERS_SECTION })) onOpenModelSettings(); }}
          className="inline-flex min-w-4 shrink items-center gap-1 text-left text-input-bar-action transition-opacity duration-(--motion-fast) ease-standard hover:opacity-80 focus:outline-none focus-visible:ring-1 focus-visible:ring-input-bar-focus motion-reduce:transition-none"
        >
          <Brain className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">{t("bottomActionRow.setUpProvider")}</span>
        </button>
      ) : (
        <>
          <PlanUsageComposerControls />
          <ModelQuickPicker
            vendorModel={vendorModel}
            displayModel={displayModel}
            enableThinking={enableThinkingChat}
            reasoningAvailable={reasoningAvailable}
            onToggleThinking={onToggleThinking}
            onOpenModelSettings={onOpenModelSettings}
          />
        </>
      )}
    </div>
  );
}

export function ComposerSandboxRow({ statusRow }: Pick<ComposerStatusRowProps, "statusRow">) {
  return (
    <div
      data-testid="iab-sandbox-row"
      className="flex min-w-0 flex-nowrap items-center whitespace-nowrap px-3 pt-1 text-caption text-muted-foreground empty:hidden"
    >
      <SandboxStatusBadge
        showAllStates={statusRow.sandboxCapability?.platform === "win32"}
        capability={statusRow.sandboxCapability}
        statusQueryFailed={statusRow.sandboxStatusQueryFailed}
        onRetry={statusRow.refreshSandboxStatus}
      />
    </div>
  );
}

/** The permission card: what the status row's permission cell opens. The same four modes Settings → Permissions offers, in the same order, the current one marked; a pick persists through the same `setMode` the tab uses and then sends the tab's two
 * reviewer dispatches, so a mode chosen here leaves the reviewer exactly as the tab would. The row's own label follows the host's mode broadcast, so nothing here is optimistic. Settings is one more click away, not the first thing a permission click does. */
function PermissionQuickPicker({
  permissionMode,
  onOpenPermissions,
  conversationRouteSlot,
}: {
  permissionMode: ExecutionModeDisplay;
  onOpenPermissions?: () => void;
  conversationRouteSlot: ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [sandboxRestartOpen, setSandboxRestartOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const notice = useApprovalSurfaceNotice();
  const permissionLabel = t(PERMISSION_LABEL_KEYS[permissionMode]);

  const pick = async (mode: ExecutionMode) => {
    if (mode === permissionMode) {
      setOpen(false);
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      const perm = window.ave.permission;
      // The card closes only once the pick took. A refused or failed change leaves it open with the current mark unmoved; the honest state.
      const res = await perm.setMode(mode);
      if (!res.ok) {
        console.warn("[ave] permission mode pick was refused: %s", res.message ?? res.error);
        return;
      }
      // Main applies the mode and its reviewer configuration as one operation.
      if (res.notice !== undefined) notice?.(t("permissionsTab.homeFolderRefusedSessionOnly"));
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const title = t("inputActionBar.permissionPickerTitle");
  return (
    <>
    <SandboxRestartDialog open={sandboxRestartOpen} onOpenChange={setSandboxRestartOpen} />
    <Popover open={open} onOpenChange={(next) => { if (!sandboxRestartOpen) setOpen(next); }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="iab-status-permission"
          data-mode={permissionMode}
          className={`min-w-4 truncate transition-opacity duration-(--motion-fast) ease-standard hover:opacity-80 focus:outline-none focus-visible:ring-1 focus-visible:ring-input-bar-focus motion-reduce:transition-none ${PERMISSION_TEXT_COLOR[permissionMode]}`}
          title={permissionLabel}
        >
          {permissionLabel}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" side="top" sideOffset={6} className="w-72 p-0" data-testid="permission-quick-picker">
        <div className="px-3 pt-3 text-caption font-medium text-muted-foreground">{title}</div>
        <ul className="px-1 py-1" role="listbox" aria-label={title} aria-busy={busy}>
          {EXEC_MODE_OPTIONS.map((opt) => {
            const current = opt.value === permissionMode;
            return (
              <li key={opt.value} role="option" aria-selected={current}>
                <button
                  type="button"
                  onClick={() => void pick(opt.value)}
                  disabled={busy}
                  data-testid={`permission-quick-picker-option:${opt.value}`}
                  title={opt.description}
                  className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-body-sm hover:bg-accent focus:outline-none focus-visible:bg-accent disabled:opacity-50"
                >
                  <span className={`min-w-0 flex-1 truncate ${PERMISSION_TEXT_COLOR[opt.value]}`}>
                    {t(PERMISSION_LABEL_KEYS[opt.value])}
                  </span>
                  {current ? <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" /> : null}
                </button>
              </li>
            );
          })}
        </ul>
        {onOpenPermissions ? (
          <button
            type="button"
            onClick={() => { setOpen(false); onOpenPermissions(); }}
            data-testid="permission-quick-picker-more"
            className="flex w-full items-center justify-between border-t border-border/(--opacity-medium) px-3 py-2 text-body-sm hover:bg-accent focus:outline-none focus-visible:bg-accent"
          >
            <span>{t("inputActionBar.permissionPickerMore")}</span>
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          </button>
        ) : null}
        <SandboxCheckboxRow
          onRestartRequired={() => setSandboxRestartOpen(true)}
        />
        {conversationRouteSlot}
      </PopoverContent>
    </Popover>
    </>
  );
}

function ConversationShellRouteRow({ shellRoute }: { shellRoute: ReturnType<typeof useConversationShellRoute> }) {
  const { t } = useTranslation();
  const checkboxId = useId();
  const detailId = useId();
  const { current, busy, error, change } = shellRoute;
  if (!current || current.availability === "hidden") return null;
  const checked = current.route === "host";
  const detail = current.availability === "available"
    ? checked ? t("inputActionBar.conversationIsolationEffect") : undefined
    : formatIpcError(current.availability, undefined);
  return (
    <div className="border-t border-border/(--opacity-medium) px-3 py-2" data-testid="conversation-shell-route-row">
      <div className="flex items-center gap-2">
        <Checkbox
          id={checkboxId}
          checked={checked}
          disabled={busy || current.availability !== "available"}
          aria-describedby={detail === undefined ? undefined : detailId}
          onCheckedChange={(next) => void change(next === true ? "host" : "contained")}
        />
        <label htmlFor={checkboxId} className="text-body-sm">{t("inputActionBar.conversationIsolationLabel")}</label>
      </div>
      {detail === undefined ? null : <p id={detailId} className="mt-1 pl-6 text-caption text-muted-foreground">{detail}</p>}
      {checked || error === undefined ? null : (
        <p role="alert" className="mt-1 pl-6 text-caption text-destructive">
          {formatIpcError(error, undefined)}
        </p>
      )}
    </div>
  );
}

const SANDBOX_CAUSE_KEYS: Record<ShellSandboxUnavailableCause, string> = {
  "ave-home-privacy-failed": "permissionsTab.homePrivacyBootFailed",
  "missing-bwrap": "inputActionBar.sandboxCauseMissingBwrap",
  "dependency-check-failed": "inputActionBar.sandboxCauseDependencyCheckFailed",
  "linux-runtime-probe-failed": "inputActionBar.sandboxCauseLinuxRuntimeProbeFailed",
  "windows-deny-unenforceable": "inputActionBar.sandboxCauseWindowsDenyUnenforceable",
  "windows-deny-path-unenforceable": "inputActionBar.sandboxCauseWindowsDenyPathUnenforceable",
  "init-failed": "inputActionBar.sandboxCauseInitFailed",
  "platform-unsupported": "inputActionBar.sandboxCausePlatformUnsupported",
  "shell-not-contained": "inputActionBar.sandboxCauseShellNotContained",
};

function sandboxStatusText(status: ShellSandboxStatusInfo): string {
  switch (status.state) {
    case "on":
      return t("inputActionBar.sandboxStateOn");
    case "off":
      return t("inputActionBar.sandboxStateOff");
    case "starting":
      return t("inputActionBar.sandboxStateStarting");
    case "pending-on":
      return t("inputActionBar.sandboxStatePendingOn");
    case "pending-off":
      return t("inputActionBar.sandboxStatePendingOff");
    case "unknown":
      return t("inputActionBar.sandboxStateUnknown");
    case "error":
      return t("inputActionBar.sandboxStateError");
    case "unavailable":
    case "unsupported":
      return t("inputActionBar.sandboxStateUnavailable", {
        reason: status.causes.map((cause) => t(SANDBOX_CAUSE_KEYS[cause])).join(", "),
      });
  }
}

const SANDBOX_STATUS_TONE: Record<ShellSandboxStatusInfo["state"], string> = {
  on: "text-muted-foreground",
  off: "text-muted-foreground",
  starting: "text-info",
  "pending-on": "text-info",
  "pending-off": "text-info",
  unknown: "text-muted-foreground",
  unavailable: "text-warning",
  unsupported: "text-warning",
  error: "text-destructive",
};

/** The shell sandbox checkbox at the foot of the permission card (design I3: a silent off or a sandbox that did not start is visible here and one click away). The host decides the state; `sandboxCapability().shell`; and this row renders
 * it; a click writes `features.osToolSandbox` and nothing else, the same write Settings → Permissions makes for the shell toggle. The sandbox starts once at boot, so a change shows as pending until a restart instead of claiming it applied. */
function SandboxCheckboxRow({ onRestartRequired }: { onRestartRequired: () => void }) {
  const { t } = useTranslation();
  const checkboxId = useId();
  const statusId = useId();
  const [status, setStatus] = useState<ShellSandboxStatusInfo | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  // A settings change and a settle hint can both re-query; only the newest query may write state, so a slow
  // earlier answer cannot overwrite the settled one. Unmount bumps the generation so no answer lands after close.
  const mounted = useRef(false);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++generation.current;
    try {
      const info = await window.ave.permission.sandboxCapability();
      if (mounted.current && current === generation.current) {
        setStatus(info.shell);
        setLoadFailed(false);
      }
      return info.shell;
    } catch (error) {
      console.warn("[ave] sandbox status read failed: %s", errorMessage(error));
      if (mounted.current && current === generation.current) setLoadFailed(true);
    }
  }, []);

  // Mounted only while the card is open, so this reads on open and follows a change made in Settings while the card stays up.
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const offSettings = getApi().onSettingsUpdated(() => { void refresh(); });
    const offSandbox = window.ave.permission.onSandboxCapabilityChanged?.(() => { void refresh(); });
    return () => {
      mounted.current = false;
      generation.current += 1;
      offSettings();
      offSandbox?.();
    };
  }, [refresh]);

  const toggle = async () => {
    if (busy || status === null) return;
    setBusy(true);
    setSaveFailed(false);
    try {
      const res = await window.ave.permission.updateSecuritySettings({ features: { osToolSandbox: !status.setting } });
      if (isIpcErrorResult(res)) {
        console.warn("[ave] sandbox toggle was refused: %s", res.error);
        setSaveFailed(true);
        return;
      }
      const next = await refresh();
      if (next?.state === "pending-on" || next?.state === "pending-off") onRestartRequired();
    } catch (error) {
      console.warn("[ave] sandbox toggle failed: %s", errorMessage(error));
      setSaveFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const statusText = loadFailed
    ? t("inputActionBar.sandboxLoadFailed")
    : status === null
      ? ""
      : sandboxStatusText(status);
  const checked = status !== null && (status.setting || status.envForced);
  const disabled =
    busy || status === null || status.state === "unsupported" || status.envForced;

  return (
    <div
      className="border-t border-border/(--opacity-medium) px-3 py-2"
      data-testid="permission-quick-picker-sandbox"
      data-state={status?.state ?? (loadFailed ? "error" : "loading")}
    >
      <div className="flex items-center gap-2">
        <Checkbox
          id={checkboxId}
          checked={checked}
          disabled={disabled}
          aria-describedby={statusId}
          data-testid="permission-quick-picker-sandbox-checkbox"
          onCheckedChange={() => void toggle()}
        />
        <label htmlFor={checkboxId} className="text-body-sm">
          {t("inputActionBar.sandboxLabel")}
        </label>
      </div>
      <p
        id={statusId}
        role="status"
        aria-live="polite"
        data-testid="permission-quick-picker-sandbox-status"
        className={`mt-1 pl-6 text-caption ${loadFailed ? "text-destructive" : status ? SANDBOX_STATUS_TONE[status.state] : "text-muted-foreground"}`}
      >
        {statusText}
      </p>
      {saveFailed ? (
        <p role="alert" data-testid="permission-quick-picker-sandbox-error" className="mt-1 pl-6 text-caption text-destructive">
          {t("inputActionBar.sandboxToggleFailed")}
        </p>
      ) : null}
      {status?.envForced ? (
        <EnvForcedNotice
          settingsPath="features.osToolSandbox"
          forcedPaths={["features.osToolSandbox"]}
          messageKey="permissionsTab.osSandboxEnvForced"
          testId="permission-quick-picker-sandbox-forced"
          className="mt-1 pl-6"
        />
      ) : null}
    </div>
  );
}

/** The model and reasoning chips open one card backed by shared persisted pins.
 * Use yellow depth steps with an accessible level name; zero stays unlit. */
const REASONING_FILL: Record<Exclude<ReasoningLevel, 0>, string> = {
  1: "var(--reasoning-fill-1)",
  2: "var(--reasoning-fill-2)",
  3: "var(--reasoning-fill-3)",
  4: "var(--reasoning-fill-4)",
  5: "var(--reasoning-fill-5)",
};

function ReasoningGauge({ level }: { level: ReasoningLevel }): React.JSX.Element {
  return (
    <span
      className="relative inline-flex h-3 w-3 shrink-0"
      data-testid="iab-reasoning-gauge"
      data-level={level}
      aria-hidden="true"
    >
      {/* The fill goes BEHIND the glyph, and the glyph keeps the row's full
          contrast on top of it. Painted over the outline instead, a solid
          colour swallows the bulb's own lines and the control stops reading as
          a bulb at all — at 12px the silhouette is most of what identifies it.
          Level 0 draws this layer not at all, so the outline is the whole
          control and the "off" state is unmistakable. */}
      {level !== 0 && (
        <Lightbulb
          className="absolute inset-0 h-3 w-3 stroke-none transition-colors duration-(--motion-fast) ease-standard motion-reduce:transition-none"
          style={{ fill: REASONING_FILL[level] }}
        />
      )}
      <Lightbulb className="absolute inset-0 h-3 w-3" />
    </span>
  );
}

function ModelQuickPicker({
  vendorModel,
  displayModel,
  enableThinking,
  reasoningAvailable,
  onToggleThinking,
  onOpenModelSettings,
}: {
  vendorModel: string;
  displayModel: string;
  enableThinking: boolean;
  reasoningAvailable: boolean;
  onToggleThinking: (next: boolean) => void | Promise<void>;
  onOpenModelSettings: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  // The chip sits outside the card, so Radix would treat a click on it as "outside"; dismiss, then the click reopens: a flicker. The card is
  // told the chip is not outside, and the chip toggles like the trigger does. Whichever of the two opened the card gets focus back when it closes.
  const chipRef = useRef<HTMLButtonElement>(null);
  const openedByChipRef = useRef(false);
  const [choices, setChoices] = useState<ModelCardChoice[]>([]);
  const [anyPinned, setAnyPinned] = useState(true);
  const runtimeRef = useRef<string>("api");
  const setPickerOpen = (next: boolean) => {
    if (!next) setChoices([]);
    setOpen(next);
  };
  const { level, levelLabels, currentLabel, custom, apply } = useReasoningLevel({ enabled: enableThinking, onToggle: onToggleThinking });

  // Read on open and follow the broadcast while open: a pin added in Settings, or a pick made in another tile, shows up without reopening.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let opening = true;
    let latestUpdate: AppSettings | undefined;
    const take = (settings: AppSettings, activeChatModel = settings.activeChatModel) => {
      if (cancelled) return;
      const nextChoices = modelCardChoices(settings.llm, activeChatModel);
      setChoices(nextChoices);
      setAnyPinned((settings.llm.pinnedModels ?? []).length > 0);
      runtimeRef.current = settings.llm.activeChatRuntime?.kind ?? "api";
    };
    const api = getApi();
    const unsubscribe = api.onSettingsUpdated((settings) => {
      latestUpdate = settings;
      if (opening && settings.llm.activeChatRuntime?.kind === "subscription") {
        take(settings, resolveActiveChatModel(settings.llm, false));
      } else {
        take(settings);
      }
    });
    void api.getSettings().catch(() => undefined).then(async (initial) => {
      const settings = latestUpdate ?? initial;
      if (cancelled) return;
      const route = settings?.llm.activeChatRuntime;
      if (!settings || route?.kind !== "subscription") {
        opening = false;
        if (settings && !latestUpdate) take(settings);
        return;
      }
      take(settings, resolveActiveChatModel(settings.llm, false));
      const result = await api.subscriptionRuntimeStatus(route.provider, { refresh: true }).catch(() => null);
      opening = false;
      const latest = latestUpdate ?? settings;
      if (result?.superseded) {
        take(latest);
        return;
      }
      const current = latest.llm.activeChatRuntime;
      const connected = result?.ok === true && result.status.provider === route.provider && result.status.connection === "connected";
      take(latest, current?.kind === "subscription" && current.provider === route.provider
        ? resolveActiveChatModel(latest.llm, connected)
        : latest.activeChatModel);
    }).catch(() => {});
    return () => { cancelled = true; unsubscribe(); };
  }, [open]);

  const pick = async (choice: Extract<ModelCardChoice, { kind: "api" }>) => {
    if (choice.current) {
      setPickerOpen(false);
      return;
    }
    const api = getApi();
    // The card closes only once the pick took. A refused or failed save leaves it open with the current mark unmoved; the honest state.
    const saved = await api.updateSettings({
      llm: {
        provider: choice.vendor,
        vendors: { [choice.vendor]: { model: choice.modelId } },
      },
    });
    if (isIpcErrorResult(saved)) {
      console.warn("[ave] model pick was refused: %s", saved.error);
      return;
    }
    // A pinned model is an API model, so picking one is also choosing the API path when a subscription runtime was in use. That switch
    // has its own request; the settings patch refuses a runtime change on its own; and it is the same one the settings chooser sends.
    if (runtimeRef.current !== "api") await api.subscriptionUseApiForChat();
    setPickerOpen(false);
  };

  const reasoningLabel = t("bottomActionRow.reasoning");
  return (
    <Popover open={open} onOpenChange={setPickerOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="iab-status-model"
          // SpotlightTour anchor. Step 6 of `first-boot-essentials` points at the model in use, and this button is the control that changes it.
          data-tour-anchor="model-picker"
          // The visible text is the model alone, so the vendor would be lost to anyone who cannot hover for the tooltip. The accessible name
          // carries the whole route; it still contains the visible text, so name-in-label holds and voice control can still say the model.
          aria-label={vendorModel}
          onClick={() => { openedByChipRef.current = false; }}
          className="inline-flex min-w-4 shrink items-center gap-1 text-left transition-opacity duration-(--motion-fast) ease-standard hover:opacity-80 focus:outline-none focus-visible:ring-1 focus-visible:ring-input-bar-focus motion-reduce:transition-none"
          title={vendorModel}
        >
          <Brain className="h-3 w-3 shrink-0 text-input-bar-placeholder" aria-hidden="true" />
          <span className="min-w-0 truncate">{displayModel}</span>
        </button>
      </PopoverTrigger>
      {reasoningAvailable ? (
        <button
          type="button"
          ref={chipRef}
          data-testid="iab-status-reasoning"
          data-level={level}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={`${reasoningLabel}: ${currentLabel}`}
          title={`${reasoningLabel}: ${currentLabel}`}
          onClick={() => {
            openedByChipRef.current = !open;
            setPickerOpen(!open);
          }}
          className={`flex shrink-0 cursor-pointer items-center transition-colors duration-(--motion-fast) ease-standard hover:text-input-bar-action focus:outline-none focus-visible:ring-1 focus-visible:ring-input-bar-focus motion-reduce:transition-none ${level > 0 ? "text-input-bar-action" : "text-input-bar-placeholder"}`}
        >
          <ReasoningGauge level={level} />
        </button>
      ) : null}
      <PopoverContent
        align="end"
        side="top"
        sideOffset={6}
        className="w-72 p-0"
        data-testid="model-quick-picker"
        onInteractOutside={(event) => {
          if (chipRef.current?.contains(event.target as Node)) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          if (!openedByChipRef.current) return;
          event.preventDefault();
          chipRef.current?.focus();
        }}
      >
        <div className="px-3 pt-3 text-caption font-medium text-muted-foreground">
          {t("bottomActionRow.modelPickerModels")}
        </div>
        <ul className="max-h-56 overflow-y-auto px-1 py-1" role="listbox" aria-label={t("bottomActionRow.modelPickerModels")}>
          {choices.map((choice) => {
            const apiChoice = choice.kind === "api" ? choice : null;
            const subscriptionChoice = choice.kind === "subscription" ? choice : null;
            const key = apiChoice
              ? `${apiChoice.vendor}::${apiChoice.modelId}`
              : `subscription::${subscriptionChoice?.provider}`;
            const testId = apiChoice
              ? `model-quick-picker-option:${apiChoice.vendor}:${apiChoice.modelId}`
              : `model-quick-picker-option:${subscriptionChoice?.provider}`;
            // A subscription runtime with no model of its own (kimi-code, grok-build; `modelId` null) has nothing to put in the primary column, so the
            // provider label moves there instead of leaving it empty; the muted vendor column is then blank rather than repeating the same label twice.
            const modelLessSubscription = subscriptionChoice !== null && subscriptionChoice.modelId === null;
            // A CLI that runs its own default when nothing is chosen says so instead of leaving the model column to the label.
            const cliDefault = modelLessSubscription && isSubscriptionRuntimeId(subscriptionChoice.provider)
              && subscriptionRuntimeDescriptor(subscriptionChoice.provider).offersCliDefaultModel;
            const vendorText = modelLessSubscription && !cliDefault ? "" : choice.vendorLabel;
            const primaryText = cliDefault
              ? t("llmTab.cliDefaultModel")
              : modelLessSubscription ? choice.vendorLabel : (choice.modelId ?? "");
            return (
            <li key={key} role="option" aria-selected={choice.current}>
              <button
                type="button"
                onClick={apiChoice ? () => void pick(apiChoice) : undefined}
                disabled={!apiChoice}
                data-testid={testId}
                className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-body-sm hover:bg-accent focus:outline-none focus-visible:bg-accent disabled:cursor-default"
              >
                <span className="max-w-[7rem] shrink-0 truncate text-caption text-muted-foreground">{vendorText}</span>
                <span className="min-w-0 flex-1 truncate">{primaryText}</span>
                {choice.current ? <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" /> : null}
              </button>
            </li>
            );
          })}
        </ul>
        {anyPinned ? null : (
          <p className="px-3 pb-2 text-caption text-muted-foreground" data-testid="model-quick-picker-no-pins">
            {t("bottomActionRow.modelPickerNoPins")}
          </p>
        )}
        {reasoningAvailable ? (
          <div className="border-t border-border/(--opacity-medium) px-3 py-3" data-testid="model-quick-picker-reasoning">
            <div className="mb-2 text-caption font-medium text-muted-foreground">{reasoningLabel}</div>
            <ReasoningLevelControl level={level} levelLabels={levelLabels} currentLabel={currentLabel} custom={custom} apply={apply} label={reasoningLabel} />
          </div>
        ) : null}
        <button
          type="button"
          onClick={() => {
            setPickerOpen(false);
            // The full list is the Model settings chooser, opened; without a shell to route it, the page itself.
            if (!requestSettingsSection({ tab: "llm", section: MODEL_CHOOSER_SECTION })) onOpenModelSettings();
          }}
          data-testid="model-quick-picker-more"
          className="flex w-full items-center justify-between border-t border-border/(--opacity-medium) px-3 py-2 text-body-sm hover:bg-accent focus:outline-none focus-visible:bg-accent"
        >
          <span>{t("bottomActionRow.modelPickerMore")}</span>
          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        </button>
      </PopoverContent>
    </Popover>
  );
}

function stripVendorPrefix(vendorModel: string): string {
  const marker = " · ";
  const idx = vendorModel.indexOf(marker);
  if (idx < 0) return vendorModel;
  return vendorModel.slice(idx + marker.length);
}

/** The fixed-size help trigger shares its label with the tooltip. */
/** The guide names the concrete action of Enter and Alt+Enter. While a turn runs they follow the busy Enter mode, one
 * steering and the other queueing; while idle (`busyEnterMode` absent) the composer sends on both, so one Send row
 * lists both keys. */
export function ShortcutsButton({ open, onOpenChange, children, busyEnterMode }: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
  busyEnterMode?: "steer" | "queue" | undefined;
} = {}) {
  const { t } = useTranslation();
  const sendRows = busyEnterMode === undefined
    ? <ShortcutRow id="composer.send" alsoId="composer.sendOtherMode" label={t("bottomActionRow.shortcutSend")} />
    : <>
        <ShortcutRow id="composer.send"
          label={t(busyEnterMode === "steer" ? "composerBusyEnter.steerAction" : "composerBusyEnter.queueAction")} />
        <ShortcutRow id="composer.sendOtherMode"
          label={t(busyEnterMode === "steer" ? "composerBusyEnter.queueAction" : "composerBusyEnter.steerAction")} />
      </>;
  const label = t(children ? "bottomActionRow.shortcutsAndCommands" : "bottomActionRow.shortcuts");
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="composer-shortcuts-button"
              aria-label={label}
              className="text-input-bar-action hover:bg-input-bar-subtle hover:text-input-bar-action"
            >
              <HelpCircle className="h-3.5 w-3.5" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </Tooltip>

      <PopoverContent align="end" className="w-56 p-2" aria-label={label} data-testid="composer-shortcuts-popover">
        <div className="px-1 pb-1.5 text-caption font-medium text-muted-foreground">{label}</div>
        <div className="flex flex-col gap-0.5">
          {sendRows}
          <ShortcutRow id="composer.newline" label={t("bottomActionRow.shortcutNewline")} />
          <ShortcutRow id="composer.sendNow" label={t("bottomActionRow.shortcutSendNow")} />
          <ShortcutRow id="composer.stop" label={t("bottomActionRow.shortcutStop")} />
          <ShortcutRow id="app.commandPalette" label={t("bottomActionRow.shortcutPalette")} />
          {children}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ComposerShellTasksHelp({ busyEnterMode, ...props }: Parameters<typeof useShellTasks>[0] & {
  busyEnterMode?: "steer" | "queue" | undefined;
}) {
  const { t } = useTranslation();
  const { open, handleOpenChange, list, actionError, working, handleAction, refresh, loadOutput } = useShellTasks(props);
  const tasks = list && list.status !== "failed" ? list.tasks : null;
  const backgroundCount = tasks?.filter((task) => task.status === "running" && task.backgrounded).length ?? 0;
  let status = t("shellTasks.listLoading");
  if (list?.status === "failed") status = t("shellTasks.listFailed");
  if (tasks) {
    const runningCount = tasks.filter((task) => task.status === "running").length;
    status = runningCount > 0 ? t("shellTasks.runningCount", { count: runningCount }) : t("shellTasks.noneRunning");
    if (list?.status === "stale") status = `${status} ${t("shellTasks.listStale")}`;
  }
  return (
    <>
    {props.api.shellTasks && backgroundCount > 0 && <Button variant="ghost" size="sm"
      aria-expanded={open} onClick={() => handleOpenChange(!open)}>{t("shellTasks.runningCount", { count: backgroundCount })}</Button>}
    <ShortcutsButton open={open} onOpenChange={handleOpenChange} busyEnterMode={busyEnterMode}>
      <div className="mt-1 min-w-0 border-t border-border pt-1">
        <ShortcutRow id="composer.backgroundCommand" label={t("shellTasks.moveBackground")} />
        <ComposerCommandDisclosure status={status}>
          {props.api.shellTasks
            ? <ShellTasksScope api={props.api.shellTasks} sessionId={props.sessionId} open={open}
                tasks={tasks ?? []} working={working} handleAction={handleAction} refresh={refresh} loadOutput={loadOutput} />
            : tasks && <ShellTaskCommands tasks={tasks} working={working} handleAction={handleAction} loadOutput={loadOutput} />}
        </ComposerCommandDisclosure>
        {actionError && <p role="alert" className="px-1 text-caption text-destructive">{t("shellTasks.unavailable")}</p>}
      </div>
    </ShortcutsButton>
    </>
  );
}

function ComposerCommandDisclosure({ status, children }: { status: string; children: ReactNode }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const statusId = useId();
  const contentId = useId();
  const title = t("shellTasks.title");
  return (
    <div className="space-y-2 px-1 text-caption">
      <button type="button" className="group flex w-full items-center gap-1 rounded text-left focus-visible:ring-1 focus-visible:ring-input-bar-focus"
        aria-expanded={expanded} aria-controls={contentId} aria-label={title} aria-describedby={statusId}
        onClick={() => setExpanded(!expanded)}>
        <ChevronRight className="size-3 shrink-0 group-aria-expanded:rotate-90" aria-hidden="true" />
        <span>{title} · <span id={statusId} aria-live="polite">{status}</span></span>
      </button>
      <div id={contentId} hidden={!expanded}>{children}</div>
    </div>
  );
}

/** One composer key, read from the shortcut registry so a rebind shows here too. */
/** One guide row: an action and its key, or two keys when both do the same thing. */
function ShortcutRow({ id, alsoId, label }: { id: ShortcutId; alsoId?: ShortcutId; label: string }) {
  const hint = useShortcutHint(id);
  const alsoHint = useShortcutHint(alsoId ?? id);
  const keys = [hint, alsoId === undefined ? null : alsoHint].filter((key): key is string => key !== null);
  return (
    <div className="flex items-center justify-between gap-3 rounded px-1 py-0.5 text-caption"
      data-shortcut-ids={alsoId === undefined ? id : `${id} ${alsoId}`}>
      <span className="text-foreground" data-testid="composer-shortcut-label">{label}</span>
      <span className="inline-flex items-center gap-1">
        {keys.map((k) => (
          <Kbd key={k}>{k}</Kbd>
        ))}
      </span>
    </div>
  );
}
