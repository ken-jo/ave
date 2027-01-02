import { chatSurface } from "./chat-surface.js";
import type React from "react";
import { useRef, useState } from "react";
import { Brain, CircleAlert, KeyRound, ShieldQuestion, Store } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { imageInputRecoveryMessage } from "../../../shared/model-capability-settings.js";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover.js";
import { useCallback, type RefObject } from "react";
import { SessionTasksPanel } from "./SessionTasksPanel.js";
import { SessionGoalPanel } from "./SessionGoalPanel.js";
import { LatestTurnSummary } from "./LatestTurnSummary.js";
import type { WorkspaceChanges } from "../preview/workspace-changes.js";
import { MessageQueuePanel } from "./MessageQueuePanel.js";
import { NoticeLiveRegion, NoticeToast, StatusBar, type StatusBarProps } from "./StatusBar.js";
import { Composer, ComposerFrame, type ComposerHandle, type ComposerProps } from "./Composer.js";
import { ComposerSandboxRow, ComposerShellTasksHelp, ComposerStatusRow, InputActionBar } from "./InputActionBar.js";
import { QuestionOverlay } from "./QuestionOverlay.js";
import { enterOpensSetup, openChatSetup, settingsNotRead, type ChatSetup } from "../utils/chat-setup.js";
import { computeComposerPlaceholder } from "../utils/composer-placeholder.js";
import { attachmentSlotsFull, type Attachment } from "../types/attachments.js";
import type { RefusedConversationDraft } from "../state/refused-conversation-drafts.js";
import type { MessageQueueItem, MessageQueueView } from "../state/message-queue-store.js";
import type { ApprovalRequest, AveApi } from "../types.js";
import type { UserKeyboardIntentSnapshot } from "../../../shared/chat-origin.js";
import type { SuggestedReplies } from "../hooks/use-suggested-replies.js";
import type { QueueDraftOverLimit } from "../hooks/use-conversation-input.js";
import type { QuickAction } from "./command-actions.js";
import type { PluginEntry } from "../types.js";
import type { ViewModeState } from "./ViewModeBanner.js";
import type { RolePreset } from "../../../data/role-presets.js";
import type { AskUserQuestionRequest } from "./AskUserQuestionCard.js";
import { ComposerProjectSelector } from "./ComposerProjectSelector.js";
import type { ProjectErrorReporter } from "../hooks/use-add-project-folder.js";
import type { ProjectIdentity } from "../../../shared/project-identity.js";
import type { McpPromptEntry } from "./slash-picker-data.js";
import type { AgentPluginTemplatePrompt } from "../../../shared/agent-plugin-prompt.js";

import { subscriptionImageAttachmentLimitViolation, type SubscriptionRuntimeUiPolicy } from "../utils/subscription-runtime-ui-policy.js";
import { supportsVision } from "../../../engine/llm/vendor-capabilities.js";
import type { LLMVendor } from "../../../shared/llm-vendor-defaults.js";
import type { RouteInputModalities } from "../../../shared/context-budget.js";
type InputStatusRow = React.ComponentProps<typeof ComposerStatusRow>["statusRow"];

const attachmentActions: Pick<ComposerProps, "saveClipboardImage" | "discardClipboardImage" | "openExternal"> = {
  saveClipboardImage: (b64) => window.ave.attach.saveClipboardImage(b64),
  discardClipboardImage: (filePath) => window.ave.attach.release([filePath]),
  openExternal: (path) => window.ave.attach.openExternal(path),
};

export interface ChatComposerDockProps {
  dockColumnClass: string;
  /** Next-send notices belong inside the composer's reading column, above its frame. */
  notices?: React.ReactNode;
  /** Who does the work: this computer, or another one that takes it. */
  workerChoice?: React.ReactNode;
  /** Another computer does the next message, so the model chosen here has no say in it. */
  givesWork?: boolean;
  /** Empty conversation: offer the new-chat project selector. The composer itself stays bottom-docked whether or
   * not the conversation is empty — there is no centered placement and no descent on first send. */
  emptyConversation?: boolean;
  workflowApi: AveApi;
  api: AveApi;
  currentSessionId: string;
  workspaceChanges: WorkspaceChanges;
  onRevealChangedFile: (path: string) => void;
  messageQueueStore: MessageQueueView;
  queueHeld?: boolean;
  queuePaused?: boolean;
  queueNotice?: string;
  /** Mid-turn draft over the queue row limit: its live count, and the reason that disables the queue actions. */
  queueDraftOverLimit?: QueueDraftOverLimit | undefined;
  refusedDrafts?: readonly RefusedConversationDraft[];
  canRestoreDraft?: boolean;
  onRestoreDraft?: (id: number) => void;
  onQueueResume?: () => void;
  onMessageQueueSendNow: (item: MessageQueueItem) => void;
  onMessageQueueShortcut: (event: KeyboardEvent) => boolean;
  /** Main chat: what Enter does while a turn runs, and the opposite action (Alt+Enter), both named in the shortcut guide. */
  busyEnterMode?: "steer" | "queue";
  onSendOtherMode?: () => void;
  question: string;
  /** Prompts typed earlier in this session, oldest first (Up-arrow recall). */
  promptHistory?: readonly string[];
  statusBar?: StatusBarProps;
  composerRef: RefObject<ComposerHandle | null>;
  setQuestion: React.Dispatch<React.SetStateAction<string>>;
  attachments: Attachment[];
  setAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>;
  attachmentNCounter: { current: number };
  onComposerSend: (intent: UserKeyboardIntentSnapshot) => void;
  sessionChangePending: boolean;
  acceptsPendingDraft?: boolean;
  departurePending?: boolean;
  isInputLocked?: () => boolean;
  isAttachmentLocked?: () => boolean;
  trackStaging?: import("../hooks/use-attachment-picker.js").TrackAttachmentStaging;
  newChatNotice?: Pick<StatusBarProps, "visibleToast" | "onToastDismiss">;
  composerSubmitBlocked: boolean;
  suggestedReplies: SuggestedReplies;
  commandActions: QuickAction[];
  plugins: PluginEntry[];
  onSelectPlugin: (viewKey: string) => void;
  hasApiKey: boolean | null;
  setup: ChatSetup | null;
  onChooseModel?: (() => void) | undefined;
  /** Opens the settings window on a tab. Used by the no-key chip. */
  onOpenSettings: (tab?: string) => void;
  viewMode: ViewModeState | null;
  streaming: boolean;
  onInsertSlashCommand: (cmd: string) => void;
  onRunMcpPrompt: (prompt: McpPromptEntry) => void;
  onRunPluginPrompt: (prompt: AgentPluginTemplatePrompt) => void;
  slashPickerOpen: boolean;
  onSlashPickerOpenChange: (open: boolean) => void;
  ringSlot: React.ReactNode;
  onAttach: () => Promise<void> | void;
  /** Files dropped on the composer (resolved and registered through the preload). */
  onDropFiles?: (files: FileList | readonly File[]) => void;
  /** Shows a composer refusal (attachment limit, clipboard image that could not be saved) to the user. */
  onComposerWarning?: (message: string) => void;
  /** App-owned warning for a verified image-capability refusal only. */
  onImageAttachmentUnavailable?: () => void;
  /** Canonical selected subscription runtime policy; legacy markers are fallback-only. */
  subscriptionRuntimePolicy?: SubscriptionRuntimeUiPolicy;
  /** App-owned warning for a supported image that exceeds the runtime budget. */
  onImageAttachmentLimitExceeded?: () => void;
  /** Selected subscription runtime has not verified original local image input. */
  subscriptionImageAttachmentProvider?: string;
  /** Selected subscription runtime has not verified file-marker attachment support. */
  subscriptionFileAttachmentProvider?: string;
  /** False until the persisted active runtime selection is authoritative. */
  settingsLoaded?: boolean;
  subscriptionUnavailableProvider?: string;
  subscriptionPendingProvider?: string;
  /** The API-key model the draft would go to — read for the image capability gate. */
  llmVendor: LLMVendor;
  llmModel: string;
  /** That route's input modalities, as its endpoint or the catalog states them; `undefined` until settings have resolved. */
  llmRouteModalities: RouteInputModalities | undefined;
  rolePresets: RolePreset[];
  activePresetId: string;
  onSelectPreset: (id: string) => void;
  onBottomSend: () => void;
  onCancel: () => void;
  enableThinkingChat: boolean;
  reasoningAvailable?: boolean;
  onToggleThinking: (v: boolean) => Promise<void> | void;
  inputStatusRow: InputStatusRow;
  onOpenModelSettings: () => void;
  onOpenPermissions: () => void;
  onOpenApprovalQueue?: () => void;
  /** Approvals this conversation's turn is parked on; the band above the queue names them. */
  pendingApprovals: readonly ApprovalRequest[];
  /** A card for this conversation waits at the computer that is opened here. */
  waitsAtComputer?: boolean;
  askQuestions: AskUserQuestionRequest[];
  onResolveAskQuestion: (id: string) => void;
  /** Active project — drives the empty-state project selector trigger label. */
  activeProject?: ProjectIdentity;
  /** Full known project list — same SOT the sidebar's project group reads from. */
  workspaceProjects?: ProjectIdentity[];
  projectName?: (project: ProjectIdentity) => string;
  /** Switch the active project — the same handler wired to the sidebar's project rows. */
  onNewChatForProject?: (project: { projectRoot?: string; projectName?: string }) => void | Promise<void>;
  onProjectError?: ProjectErrorReporter;
  /** Controlled open state for the project selector dropdown — owned by ChatView so it can be force-closed when the
   * conversation stops being empty. */
  projectSelectorOpen: boolean;
  onProjectSelectorOpenChange: (open: boolean) => void;
}

interface ComposerRuntimeGateInput {
  /** Canonical selected subscription runtime policy; legacy markers are fallback-only. */
  subscriptionRuntimePolicy?: SubscriptionRuntimeUiPolicy;
  subscriptionImageAttachmentProvider?: string;
  subscriptionFileAttachmentProvider?: string;
  settingsLoaded?: boolean;
  subscriptionUnavailableProvider?: string;
  subscriptionPendingProvider?: string;
  /** The draft's current attachments — checked against the selected runtime. */
  attachments: Attachment[];
  /** The API-key model the draft would go to. Only consulted when no subscription runtime is selected — a selected runtime
   * owns its own image capability and the API-key model is not in the path at all. */
  llmVendor?: LLMVendor;
  llmModel?: string;
  /** That route's input modalities; `undefined` until settings have resolved. */
  llmRouteModalities?: RouteInputModalities;
}

interface ComposerRuntimeGates {
  runtimeImageAttachmentProvider: string | undefined;
  runtimeFileAttachmentProvider: string | undefined;
  runtimeUnavailable: boolean;
  runtimePending: boolean;
  attachmentInputsReady: boolean;
  imagesEnabled: boolean;
  filesEnabled: boolean;
  /**
   * A runtime may be switched after a draft has accumulated attachments. Keep
   * the draft editable so the user can remove or preserve markers, but do not
   * leave either visual send path enabled for an attachment type the newly
   * selected runtime has not verified.
   */
  draftHasUnsupportedAttachment: boolean;
  /** The unsupported attachment is an image the API-key model cannot read. It is the one cause the user can clear from inside
   * the composer — by removing the images or switching models — so it is the one that earns a written hint. */
  draftImagesRejectedByModel: boolean;
}

/**
 * What the selected runtime lets a composer accept and send. One resolver for
 * every composer surface: the main dock and the side chat read the same
 * readiness contract, so the answer to "may this draft go out" is computed
 * once, here, rather than once per surface.
 */
export function resolveComposerRuntimeGates({
  subscriptionRuntimePolicy,
  subscriptionImageAttachmentProvider,
  subscriptionFileAttachmentProvider,
  settingsLoaded,
  subscriptionUnavailableProvider,
  subscriptionPendingProvider,
  attachments,
  llmVendor,
  llmModel,
  llmRouteModalities,
}: ComposerRuntimeGateInput): ComposerRuntimeGates {
  const runtimeImageAttachmentProvider = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.imageAttachmentProvider
    : subscriptionImageAttachmentProvider;
  const runtimeFileAttachmentProvider = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.fileAttachmentProvider
    : subscriptionFileAttachmentProvider;
  const runtimeUnavailable = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.chatUnavailable
    : subscriptionUnavailableProvider !== undefined;
  const runtimePending = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.chatPending
    : subscriptionPendingProvider !== undefined;
  const attachmentInputsReady = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.attachmentInputsReady
    : settingsLoaded !== false && !runtimePending;
  const imagesEnabled = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.imagesEnabled
    : attachmentInputsReady && runtimeImageAttachmentProvider === undefined;
  const filesEnabled = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.filesEnabled
    : attachmentInputsReady && runtimeFileAttachmentProvider === undefined;
  // Disable image sends only for resolved text-only API routes; subscription runtimes own their image capability.
  const draftImagesRejectedByModel =
    subscriptionRuntimePolicy?.subscriptionSelected !== true
    && llmVendor !== undefined
    && llmModel !== undefined
    && attachments.some((attachment) => attachment.kind === "image")
    && !supportsVision(llmVendor, llmModel, llmRouteModalities);
  const draftHasUnsupportedAttachment =
    (runtimeImageAttachmentProvider !== undefined
      && attachments.some((attachment) => attachment.kind === "image"))
    || (runtimeFileAttachmentProvider !== undefined
      && attachments.some((attachment) => attachment.kind === "file"))
    || draftImagesRejectedByModel
    || subscriptionImageAttachmentLimitViolation(
      subscriptionRuntimePolicy?.imageAttachmentLimits,
      attachments
        .filter((attachment) => attachment.kind === "image")
        .map((attachment) => ({ bytes: attachment.bytes })),
    ) !== null;
  return {
    runtimeImageAttachmentProvider,
    runtimeFileAttachmentProvider,
    runtimeUnavailable,
    runtimePending,
    attachmentInputsReady,
    imagesEnabled,
    filesEnabled,
    draftHasUnsupportedAttachment,
    draftImagesRejectedByModel,
  };
}

/**
 * Presentational composer dock: the tasks/queue panels, the deferred-approval
 * chip, the composer toast surface, the unified input box (Composer +
 * InputActionBar), and the ask-user question overlay. Moved verbatim from
 * ChatView so every data-testid + i18n key + gating expression is unchanged;
 * all stateful logic stays in ChatView's hooks and is threaded in via props.
 */
export function ChatComposerDock({
  dockColumnClass,
  notices,
  workerChoice,
  givesWork = false,
  emptyConversation = false,
  workflowApi,
  api,
  currentSessionId,
  messageQueueStore,
  queueHeld,
  queuePaused,
  queueNotice,
  queueDraftOverLimit,
  refusedDrafts,
  canRestoreDraft,
  onRestoreDraft,
  onQueueResume,
  onMessageQueueSendNow,
  onMessageQueueShortcut,
  busyEnterMode,
  onSendOtherMode,
  question,
  promptHistory,
  statusBar,
  composerRef,
  setQuestion,
  attachments,
  setAttachments,
  attachmentNCounter,
  onComposerSend,
  sessionChangePending,
  acceptsPendingDraft,
  departurePending,
  isInputLocked,
  isAttachmentLocked,
  trackStaging,
  newChatNotice,
  composerSubmitBlocked,
  suggestedReplies,
  commandActions,
  plugins,
  onSelectPlugin,
  hasApiKey,
  setup,
  onChooseModel,
  onOpenSettings,
  viewMode,
  streaming,
  onInsertSlashCommand,
  onRunMcpPrompt,
  onRunPluginPrompt,
  slashPickerOpen,
  onSlashPickerOpenChange,
  onImageAttachmentUnavailable,
  onImageAttachmentLimitExceeded,
  ringSlot,
  onAttach,
  onDropFiles,
  onComposerWarning,
  subscriptionRuntimePolicy,
  subscriptionImageAttachmentProvider,
  subscriptionFileAttachmentProvider,
  settingsLoaded,
  subscriptionUnavailableProvider,
  subscriptionPendingProvider,
  llmVendor,
  llmModel,
  llmRouteModalities,
  rolePresets,
  activePresetId,
  onSelectPreset,
  onBottomSend,
  onCancel,
  enableThinkingChat,
  reasoningAvailable,
  onToggleThinking,
  inputStatusRow,
  onOpenModelSettings,
  onOpenPermissions,
  onOpenApprovalQueue,
  pendingApprovals,
  waitsAtComputer = false,
  askQuestions,
  onResolveAskQuestion,
  activeProject,
  workspaceProjects,
  projectName,
  onNewChatForProject,
  onProjectError,
  projectSelectorOpen,
  onProjectSelectorOpenChange,
  workspaceChanges,
  onRevealChangedFile,
}: ChatComposerDockProps) {
  const { t } = useTranslation();
  const unreadSettings = settingsNotRead(setup);
  // Keep allocateN stable so mention acceptance and memoized keyboard handlers do not rebuild on every render.
  const allocateN = useCallback(() => ++attachmentNCounter.current, [attachmentNCounter]);
  const {
    runtimeImageAttachmentProvider,
    runtimeFileAttachmentProvider,
    runtimeUnavailable,
    runtimePending,
    attachmentInputsReady,
    imagesEnabled,
    filesEnabled,
    draftHasUnsupportedAttachment,
    draftImagesRejectedByModel,
  } = resolveComposerRuntimeGates({
    subscriptionRuntimePolicy,
    subscriptionImageAttachmentProvider,
    subscriptionFileAttachmentProvider,
    settingsLoaded,
    subscriptionUnavailableProvider,
    subscriptionPendingProvider,
    attachments,
    llmVendor,
    llmModel,
    llmRouteModalities,
  });
  const composerInputDisabled = sessionChangePending || viewMode !== null || (!givesWork && hasApiKey === false && (
    runtimeUnavailable
    || runtimePending
    || !question.trimStart().startsWith("/")
  ));
  const composerSendDisabled = composerSubmitBlocked
    || composerInputDisabled
    || (!givesWork && (!attachmentInputsReady || draftHasUnsupportedAttachment));
  // The Enter mode applies only while a turn runs and the opposite action is wired; otherwise Enter and Alt+Enter both send.
  const busyEnterModeNow = streaming && onSendOtherMode ? busyEnterMode : undefined;
  const composerReadOnly = sessionChangePending && !acceptsPendingDraft;
  return (
    <>
      {newChatNotice?.visibleToast ? (
        <div data-testid="new-chat-notice-dock" className={`${dockColumnClass} relative z-50 px-6`}>
          <NoticeToast toast={newChatNotice.visibleToast} onDismiss={(toast) => {
            newChatNotice.onToastDismiss(toast);
            composerRef.current?.focus();
          }} wrap />
        </div>
      ) : null}
    <div
      className="relative z-30 w-full max-w-full min-w-0 overflow-visible"
      // The composer-dock anchor QuestionOverlay and ApprovalDock look up. The composer has one placement (bottom-docked); the
      // value is kept for them.
      data-composer-placement="bottom"
      // Which surface this whole dock subtree serves. The Composer's textarea
      // carries the same attribute for the field itself; here it covers the
      // queue panel and action bar too, so a test (or a stylesheet) can address
      // "the main dock's send button" without matching the side chat's, which
      // renders the very same test ids.
      data-composer-surface="main"
    >
      <div className={`${dockColumnClass} px-3`} data-testid="composer-queue-dock">
        {waitsAtComputer ? <WaitsAtComputer /> : null}
        {unreadSettings ? <SettingsNotReadNotice path={unreadSettings.path} /> : null}
        <MessageQueuePanel
          store={messageQueueStore}
          onSendNow={onMessageQueueSendNow}
          onQueueShortcut={onMessageQueueShortcut}
          heldByApproval={queueHeld || pendingApprovals.length > 0}
          onResume={onQueueResume}
          paused={queuePaused}
          running={streaming}
          notice={queueNotice}
          {...(queueDraftOverLimit === undefined ? {} : { draftCount: queueDraftOverLimit.count })}
          refusedDrafts={refusedDrafts}
          canRestoreDraft={canRestoreDraft}
          onRestoreDraft={onRestoreDraft}
          isFocusHeld={isInputLocked}
        />
        {notices}
        <LatestTurnSummary changes={workspaceChanges} onReveal={onRevealChangedFile} />
      </div>
      {statusBar ? (
        <div className={`${dockColumnClass} relative px-6`} data-testid="composer-toast-dock">
          <NoticeLiveRegion toast={statusBar.visibleToast} />
          <StatusBar {...statusBar} toastInFlow={Boolean(refusedDrafts?.length)} />
        </div>
      ) : null}
      <div className={`${dockColumnClass} flex flex-col overflow-x-hidden pb-1`}>
        {/* The frame contains the draft and its single action row.
            The shared surface paints the edge as an inset hairline so
            the dock's overflow handling cannot clip the composer edge. */}
        {/* The column clips (`overflow-x-hidden` makes its y `auto`), so the frame keeps its focus outline's reach
            (2px plus a 2px offset) inside it on every side: `mx-3` and `mb-2` at the sides and bottom, `pt-1` on top. */}
        <div className={`relative mx-3 mb-2 ${(setup !== null && !unreadSettings) || (emptyConversation && onNewChatForProject) ? "pt-9" : "pt-1"}`}>
          {/* Empty-state project selector — attached directly above the
              composer card, in the reserved strip it shares with the no-key
              chip. Offered only while the conversation is empty: a project is
              chosen before the first message. */}
          {emptyConversation && onNewChatForProject ? (
            <div
              className="absolute left-0 top-0 z-20"
              data-testid="composer-project-selector-slot"
            >
              <ComposerProjectSelector
                activeProject={activeProject}
                projects={workspaceProjects ?? (activeProject ? [activeProject] : [])}
                onSelectProject={onNewChatForProject}
                projectName={projectName}
                onProjectError={onProjectError}
                open={projectSelectorOpen}
                onOpenChange={onProjectSelectorOpenChange}
              />
            </div>
          ) : null}
          {/* No-key affordance — mirrored across the same reserved strip the
              project selector occupies. Absolutely positioned + popover-based,
              so it adds no layout height (it replaced a transcript card that
              did claim height).
              `chatSetup` stays silent for a keyless-ready session and while the
              probe is unresolved. */}
          {setup !== null && typeof setup !== "object" ? (
            <div
              className="absolute right-0 top-0 z-20"
              data-testid="composer-api-key-chip-slot"
            >
              <ComposerApiKeyChip
                setup={setup}
                onChooseModel={onChooseModel}
                onOpenSettings={onOpenSettings}
                subscriptionRuntimePolicy={subscriptionRuntimePolicy}
                subscriptionUnavailableProvider={subscriptionUnavailableProvider}
                subscriptionPendingProvider={subscriptionPendingProvider}
                hasModelCell={Boolean(inputStatusRow)}
              />
            </div>
          ) : null}
          <ComposerFrame>
        <Composer
          ref={composerRef}
          surface="main"
          text={question}
          onTextChange={setQuestion}
          conversationId={currentSessionId}
          promptHistory={promptHistory}
          attachments={attachments}
          onAttachmentsChange={setAttachments}
          allocateN={allocateN}
          {...attachmentActions}
          imagesEnabled={imagesEnabled}
          filesEnabled={filesEnabled}
          onDropFiles={onDropFiles}
          imageAttachmentLimits={subscriptionRuntimePolicy?.imageAttachmentLimits}
          onSend={onComposerSend}
          onSendOtherMode={streaming ? onSendOtherMode : undefined}
          suggestedReplies={suggestedReplies}
          commandActions={commandActions}
          inlinePlugins={plugins}
          onSelectPlugin={onSelectPlugin}
          disabled={composerInputDisabled}
          {...(enterOpensSetup(setup) && !sessionChangePending && viewMode === null && !runtimeUnavailable && !runtimePending
            ? { onEnterWhileDisabled: () => { openChatSetup(setup, { onChooseModel, onOpenSettings }); } } : {})}
          covered={pendingApprovals.length > 0}
          textareaDisabled={sessionChangePending && !departurePending && !currentSessionId && !acceptsPendingDraft}
          readOnly={composerReadOnly}
          isInputLocked={isInputLocked}
          isAttachmentLocked={isAttachmentLocked}
          trackStaging={trackStaging}
          sendDisabled={composerSendDisabled}
          onWarning={onComposerWarning}
          onImageAttachmentUnavailable={onImageAttachmentUnavailable}
          onImageAttachmentLimitExceeded={onImageAttachmentLimitExceeded}
          placeholder={departurePending && composerReadOnly ? t("composerPlaceholder.openingConversation") : givesWork ? t("givenWork.placeholder") : computeComposerPlaceholder({
            setup,
            streaming,
            suggestedReplies,
            subscriptionUnavailable: runtimeUnavailable,
            subscriptionPending: runtimePending,
          })}
        />
        {draftImagesRejectedByModel && <ComposerVisionUnsupportedHint llmModel={llmModel} />}
        {workerChoice}
        <InputActionBar
          {...(givesWork ? { sendLabel: t("givenWork.give") } : {})}
          // The running shell count comes and goes during a turn. It has a place of its own in the row that is always there, so
          // neither the box nor the cells beside it move when it does.
          trailingSlot={<>
            <span className="inline-flex min-w-[5rem] shrink-0 justify-end" data-testid="iab-shell-tasks-slot">
              {currentSessionId && <ComposerShellTasksHelp api={api} sessionId={currentSessionId} composerRef={composerRef} />}
            </span>
            {ringSlot}
          </>}
          statusSlot={
            <ComposerStatusRow
              key={currentSessionId}
              sessionId={currentSessionId}
              statusRow={inputStatusRow}
              tasksSlot={<SessionTasksPanel api={workflowApi} sessionId={currentSessionId} />}
              goalSlot={<SessionGoalPanel api={workflowApi} sessionId={currentSessionId} />}
              onOpenModelSettings={onOpenModelSettings}
              onOpenPermissions={onOpenPermissions}
              onOpenApprovalQueue={onOpenApprovalQueue}
              enableThinkingChat={enableThinkingChat}
              reasoningAvailable={reasoningAvailable}
              onToggleThinking={onToggleThinking}
            />
          }
          plugins={plugins}
          onSelectPlugin={onSelectPlugin}
          onInsertSlashCommand={onInsertSlashCommand}
          onRunMcpPrompt={onRunMcpPrompt}
          onRunPluginPrompt={onRunPluginPrompt}
          loadCustomCommands={api.chatListCustomCommands}
          slashPickerOpen={slashPickerOpen}
          onSlashPickerOpenChange={onSlashPickerOpenChange}
          attachDisabled={
            sessionChangePending ||
            attachmentSlotsFull(attachments) ||
            !attachmentInputsReady ||
            hasApiKey === false ||
            (!imagesEnabled && !filesEnabled)
          }
          attachDisabledReason={!attachmentInputsReady
            ? "runtime-pending"
            : (!imagesEnabled && !filesEnabled)
            ? "subscription-unsupported"
            : hasApiKey === false && setup !== null ? setup : "limit"}
          attachDisabledSubscriptionProvider={
            runtimeImageAttachmentProvider ?? runtimeFileAttachmentProvider
          }
          attachLimitReached={attachmentSlotsFull(attachments)}
          onAttach={onAttach}
          rolePresets={rolePresets}
          activePresetId={activePresetId}
          onSelectPreset={onSelectPreset}
          isBusy={streaming}
          hasDraft={question.trim().length > 0 || attachments.length > 0}
          isSendDisabled={
            composerSendDisabled || (question.trim().length === 0 && attachments.length === 0)
          }
          {...(queueDraftOverLimit === undefined ? {} : { sendDisabledReason: queueDraftOverLimit.reason })}
          onSend={onBottomSend}
          busyEnterMode={busyEnterModeNow}
          isStopDisabled={pendingApprovals.length > 0}
          onCancel={onCancel}
        />
          </ComposerFrame>
          <ComposerSandboxRow statusRow={inputStatusRow} />
        </div>
      </div>
      <QuestionOverlay
        api={api}
        requests={askQuestions}
        onResolved={onResolveAskQuestion}
      />
    </div>
    </>
  );
}

export function ComposerVisionUnsupportedHint({ llmModel }: { llmModel: string }) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-live="polite"
      className="mx-4 mt-1 text-micro ave-mark-warning"
      data-testid="composer-vision-unsupported-hint"
    >
      {t("app.visionNotSupported", { llmModel })} {imageInputRecoveryMessage(t)}
    </div>
  );
}

/** On the screen of an opened computer: the turn waits for an answer that is given only there, so no card stands here. */
function WaitsAtComputer() {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-live="polite"
      className={`${chatSurface()} mb-2 flex min-w-0 items-center gap-2 px-3 py-2 text-micro text-foreground`}
      data-testid="waits-at-computer"
      data-signal="approval"
    >
      <ShieldQuestion className="h-3 w-3 shrink-0 text-signal" aria-hidden="true" />
      <span className="min-w-0 truncate">{t("chatView.waitsAtComputer")}</span>
    </div>
  );
}

/** Stands above the composer while the settings file cannot be read, in place of what only a read file can say. */
export function SettingsNotReadNotice({ path }: { path: string }) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-live="polite"
      className={`${chatSurface()} mb-2 flex min-w-0 items-start gap-2 px-3 py-2 text-dense text-foreground`}
      data-testid="settings-not-read"
    >
      <CircleAlert className="mt-0.5 h-3 w-3 shrink-0 text-signal" aria-hidden="true" />
      <span className="min-w-0 break-words [overflow-wrap:anywhere]">{t("be_conversationLoop.settingsNotRead", { path })}</span>
    </div>
  );
}

interface ComposerApiKeyChipProps {
  setup: Exclude<ChatSetup, object>;
  onChooseModel?: (() => void) | undefined;
  subscriptionPendingProvider?: string;
  subscriptionRuntimePolicy?: SubscriptionRuntimeUiPolicy;
  onOpenSettings: (tab?: string) => void;
  subscriptionUnavailableProvider?: string;
  /** The composer has a model cell of its own in its status row: it asks for the model there, so no chip repeats it. */
  hasModelCell?: boolean;
}

/** Names what is missing before a message can be sent (`chatSetup`) and leads to where it is set right. */
export function ComposerApiKeyChip({
  setup,
  onChooseModel,
  onOpenSettings,
  subscriptionUnavailableProvider,
  subscriptionRuntimePolicy,
  subscriptionPendingProvider,
  hasModelCell = false,
}: ComposerApiKeyChipProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const leaving = useRef(false);
  /** The page these buttons open hides the chip, so the popover closes first and focus does not go back to the chip. */
  const leave = (go: () => void) => {
    leaving.current = true;
    setOpen(false);
    go();
  };
  const subscriptionUnavailable = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.chatUnavailable
    : subscriptionUnavailableProvider !== undefined;
  const subscriptionPending = subscriptionRuntimePolicy ? subscriptionRuntimePolicy.chatPending : subscriptionPendingProvider !== undefined;
  const subscriptionIssue = subscriptionUnavailable || subscriptionPending;
  const chipClass = "inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-secondary px-2.5 py-1 text-dense text-secondary-foreground transition-colors hover:bg-muted";
  if (setup === "model" && !subscriptionIssue) {
    if (hasModelCell) return null;
    return (
      <button
        type="button"
        data-testid="composer-model-needed-chip"
        className={chipClass}
        onClick={() => { openChatSetup(setup, { onChooseModel, onOpenSettings }); }}
      >
        <Brain className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        {t("chatView.modelNeededTitle")}
      </button>
    );
  }
  const withheld = setup === "provider-withheld" && !subscriptionIssue;
  const ChipIcon = withheld ? CircleAlert : KeyRound;
  const title = subscriptionPending
    ? t("subscriptionProvidersSection.statusChecking")
    : subscriptionUnavailable
    ? t("formatIpcError.subscriptionChatUnavailable")
    : t(withheld ? "chatView.providerWithheldTitle" : "chatView.noApiKeyTitle");

  return (
    <Popover open={open} onOpenChange={(next) => { leaving.current = false; setOpen(next); }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid={subscriptionIssue ? "composer-subscription-runtime-chip" : withheld ? "composer-provider-withheld-chip" : "composer-api-key-chip"}
          className={chipClass}
        >
          <ChipIcon className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          {title}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={6}
        className="w-[17rem] p-1"
        onCloseAutoFocus={(event) => { if (leaving.current) event.preventDefault(); }}
        data-testid="composer-api-key-popover"
      >
        <p className="px-2 pb-1 pt-1.5 text-dense leading-snug text-muted-foreground">
          {subscriptionIssue ? title : t(withheld ? "gitMarketplace.state.withheld" : "chatView.noApiKeyDescription")}
        </p>
        {withheld ? null : <button
          type="button"
          data-testid="composer-api-key-chip:settings"
          onClick={() => { leave(() => { onOpenSettings("llm"); }); }}
          className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-body-sm text-secondary-foreground transition-colors hover:bg-muted"
        >
          <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          {t("chatView.openSettingsButton")}
        </button>}
        {!subscriptionIssue ? <button
          type="button"
          data-testid="composer-api-key-chip:marketplace"
          onClick={() => {
            leave(() => { if (withheld) openChatSetup(setup, { onOpenSettings }); else onOpenSettings("marketplace"); });
          }}
          className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-body-sm text-secondary-foreground transition-colors hover:bg-muted"
        >
          <Store className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          {t(withheld ? "chatView.checkInMarketplaceButton" : "chatView.openMarketplaceButton")}
        </button> : null}
      </PopoverContent>
    </Popover>
  );
}
