/** IPC channel name constants; single source of truth. All main-process handlers, preload
 * bridges, and renderer callers reference these constants so hardcoded channel strings are eliminated. */

/** Overlay IPC channels for main→renderer overlay state sync. main → renderer: show / update / dismiss (pushed from plugin-runtime overlay runner) */
export const OVERLAY_V1 = {
  /** main → renderer: push a new OverlayItem into the renderer queue */
  show: "ave:overlay:show",

  /** main → renderer: remove an item by id */
  dismiss: "ave:overlay:dismiss",
} as const;

/**
 * Host-renderer alert Settings and card lifecycle. The cards travel on
 * {@link OVERLAY_V1}; a window that appeared late can pull staged cards.
 */
export const ALERTS = {
  listKinds: "ave:alerts:list-kinds",
  removePredecessor: "ave:alerts:remove-predecessor",
  setKind: "ave:alerts:set-kind",
  setOsNotificationsEnabled: "ave:alerts:set-os-notifications-enabled",
  /** main → renderer: re-read registered kinds and alert settings. */
  kindsChanged: "ave:alerts:kinds-changed",
  /** invoke `(alertId, "accepted" | "dismissed")`: the identity stays closed for its lifetime. */
  cardClosed: "ave:alerts:card-closed",
  /** invoke → every staged alert card. */
  listOpen: "ave:alerts:list-open",
} as const;

export const ROUTINES = {
  list: "ave:routines:list",
  listChatRecords: "ave:routines:list-chat-records",
  add: "ave:routines:add",

  remove: "ave:routines:remove",
  triggerNow: "ave:routines:trigger-now",
  fired: "ave:routines:fired",
  pendingResults: "ave:routines:pending-results",
  acknowledgeResult: "ave:routines:ack-result",
  acknowledgeFailure: "ave:routines:ack-failure",

  // Schedule panel: user edit, reversible pause, and projected occurrences plus past runs for the grids.
  update: "ave:routines:update",
  pause: "ave:routines:pause",
  resume: "ave:routines:resume",
  listOccurrences: "ave:routines:list-occurrences",
  changed: "ave:routines:changed",
  // Running indicator events (renderer reflects LLM session progress)
  runningStarted: "ave:routines:running-started",
  runningFinished: "ave:routines:running-finished",
  // Emitted when an LLM session errors out so renderer can clear running state
  failed: "ave:routines:failed",
} as const;

export const WORK_BOARD = {
  templateList: "ave:work-board:template-list",
  templateGet: "ave:work-board:template-get",
  templateProposalGet: "ave:work-board:template-proposal-get",
  templateDraft: "ave:work-board:template-draft",
  templateConfirm: "ave:work-board:template-confirm",
  templateAttachSchedule: "ave:work-board:template-attach-schedule",
  templateDetachSchedule: "ave:work-board:template-detach-schedule",
  templateArchive: "ave:work-board:template-archive",
  templatesChanged: "ave:work-board:templates-changed",
  list: "ave:work-board:list",
  get: "ave:work-board:get",
  setProjectScope: "ave:work-board:set-project-scope",
  add: "ave:work-board:add",
  update: "ave:work-board:update",
  transition: "ave:work-board:transition",
  complete: "ave:work-board:complete",
  reopen: "ave:work-board:reopen",
  remove: "ave:work-board:remove",
  // Renderer → main: the user's clear of a row whose template run has no record (WorkItemResolved.templateRunError).
  clearRun: "ave:work-board:clear-run",
  // Emitted by the work-board IPC domain after any successful mutation
  // (created/updated/transitioned/completed/reopened/removed) so the renderer board view re-lists without polling.
  itemChanged: "ave:work-board:item-changed",
  // Renderer → main: kick off a plan→approve→execute run for one item. Fire-and-forget; the renderer
  // tracks completion via the run-progress events below (mirroring the ROUTINES running-* pattern).
  run: "ave:work-board:run",
  // Main → renderer: per-phase liveness for an in-flight run (WorkBoardRunEvent).
  runProgress: "ave:work-board:run-progress",
  // Main → renderer: terminal markers so the renderer can clear running state.
  runStarted: "ave:work-board:run-started",
  runFinished: "ave:work-board:run-finished",
  runFailed: "ave:work-board:run-failed",
  // Renderer → main: generate a daily / weekly personal work report from the board state + activity log + learned memory. Returns the markdown.
  generateReport: "ave:work-board:generate-report",
  // Renderer → main: run the daily / weekly briefing; a read-only sub-agent survey of the user's work whose findings are filed
  // back onto the board as proposals. The opposite direction from generateReport, which summarizes what the board already holds.
  runBriefing: "ave:work-board:run-briefing",
  // Renderer → main: send the user's text to the item's running execute child (next round boundary), or stop that child. Internal,
  // sender-validated, board-owner frame, CHANNEL_GESTURE "required"; the engine resolves the child, the renderer never names it.
  steerRun: "ave:work-board:steer-run",
  cancelRun: "ave:work-board:cancel-run",
  // Renderer → main: the user's decision at a stage gate or on a join of a template run, and a retry of a failed stage. The same
  // work-approval boundary as decide-plan; CHANNEL_GESTURE "required".
  decideStage: "ave:work-board:decide-stage",
  decideJoin: "ave:work-board:decide-join",
  openJoin: "ave:work-board:open-join",
  captureDecisionIntent: "ave:work-board:capture-decision-intent",
  retryStage: "ave:work-board:retry-stage",
  retryOutput: "ave:work-board:retry-output",
  // Renderer → main: the user's work approval of a stored plan (approve / request changes / reject). Internal, sender-validated,
  // board-owner frame, CHANNEL_GESTURE "required"; bound to the run id and the hash of the stored plan (permission-decision-tree.md
  // "Work approvals").
  decidePlan: "ave:work-board:decide-plan",
  // Renderer → main: read a past run's persisted transcript (sessions/<itemId>/<runId>.jsonl) for the run-history view.
  runTranscript: "ave:work-board:run-transcript",

  acceptProposal: "ave:work-board:accept-proposal",
  dismissProposal: "ave:work-board:dismiss-proposal",

} as const;

// Work-level decisions ("확인 필요"), kept apart from tool-execution approvals (the chat ApprovalDock). A read-only projection over the stores
// that own each decision; every action still goes through that store's own channel.
export const WORK_APPROVALS = {
  // Renderer → main: the decisions visible for one project, plus the total across every authorized project for the title-bar badge.
  list: "ave:work-approvals:list",
  // Main → renderer: a source store changed. No payload; the renderer re-lists.
  changed: "ave:work-approvals:changed",
} as const;

export const PERMISSIONS = {
  getMode: "ave:permission:get-mode",
  setMode: "ave:permission:set-mode",
  modeChanged: "ave:permissions:mode-changed",
  listRules: "ave:permission:list-rules",
  listScopedRules: "ave:permission:list-scoped-rules",
  removeScopedRule: "ave:permission:remove-scoped-rule",
  addRule: "ave:permission:add-rule",
  removeRule: "ave:permission:remove-rule",
  approvalRespond: "ave:approval:respond",
  approvalPending: "ave:approval:pending",
  policyGet: "ave:policy:get",
  policySet: "ave:policy:set",
  dirDispatch: "ave:permissions:dir-dispatch",
  reviewerDispatch: "ave:permissions:reviewer-dispatch",
  judgeGet: "ave:permissions:judge-get",
  judgeSet: "ave:permissions:judge-set",
  recentlyDeniedList: "ave:permissions:recently-denied-list",
  recentlyDeniedRerun: "ave:permissions:recently-denied-rerun",
  recentlyDeniedChanged: "ave:permissions:recently-denied-changed",
  hookTrustList: "ave:permissions:hook-trust-list",
  hookTrustReview: "ave:permissions:hook-trust-review",
  manifestViolation: "ave:permissions:manifest-violation",
  // Read-only: OS sandbox capability for the current platform; drives the

  getConversationShellRoute: "ave:permissions:get-conversation-shell-route",
  setConversationShellRoute: "ave:permissions:set-conversation-shell-route",
  conversationShellRouteChanged: "ave:permissions:conversation-shell-route-changed",
  sandboxCapability: "ave:permissions:sandbox-capability",
  // Main → renderer hint: the sandbox status snapshot changed (for example the Windows MXC start probe settled after boot).
  // Payload-less; listeners re-read `sandboxCapability` rather than trusting a pushed copy.
  sandboxCapabilityChanged: "ave:permissions:sandbox-capability-changed",
  // Read-only (sender-frame-guarded): the shell egress grants that outlive a conversation ("This workspace" and "Always"). Drives Settings → Permissions → Network "Allowed hosts".
  egressGrantsList: "ave:permissions:egress-grants-list",
  // MUTATING (sender-frame-guarded + user-keyboard intent): revoke one of those grants.
  windowsExtensionTrustRevoke: "ave:permissions:windows-extension-trust-revoke",
  egressGrantRevoke: "ave:permissions:egress-grant-revoke",
  // Read-only (sender-frame-guarded): protected paths a contained process created that Ave moved to quarantine.
  watchedQuarantineList: "ave:permissions:watched-quarantine-list",
  // MUTATING (sender-frame-guarded + user-keyboard intent): move one quarantined entry back.
  watchedQuarantineRestore: "ave:permissions:watched-quarantine-restore",
  // Read-only (sender-frame-guarded): the main-owned upstream proxy setting (no credential values), whether manual credentials are
  // stored, and the effective upstream for https://example.com. Drives Settings → Permissions → OS Tool Sandbox "Upstream proxy".
  upstreamProxyGet: "ave:permissions:upstream-proxy-get",
  // MUTATING (sender-frame-guarded + user-gesture intent): change it. The only writer of `upstreamProxy`; `settings:update` refuses the key.
  upstreamProxySet: "ave:permissions:upstream-proxy-set",
  updateSecuritySettings: "ave:permissions:update-security-settings",
  // Home content review: the read serves one snapshot; approve and remove act only on its rows and need a user gesture.
  homeTrustReview: "ave:permissions:home-trust-review",
  // Hint event: the review changed without a review action (a scan that finished after boot); listeners re-read it.
  homeTrustReviewChanged: "ave:permissions:home-trust-review-changed",
  homeTrustApprove: "ave:permissions:home-trust-approve",
  homeTrustRemove: "ave:permissions:home-trust-remove",
  homeTrustRepairAccess: "ave:permissions:home-trust-repair-access",
  // `/allow <sentence>`; resolve a user sentence onto one of the PENDING approval's own scopes. Gesture-gated because only a keyboard-origin submission
  // may speak for the user, but it grants nothing on its own: the reply names a button the card already renders, and that button still has to be pressed.
  approvalSentenceSelect: "ave:permissions:approval-sentence-select",
  // User-approval store
  userApprovalRecord: "ave:permissions:user-approval-record",
  userApprovalRevoke: "ave:permissions:user-approval-revoke",
  userApprovalList: "ave:permissions:user-approval-list",
  // 4.1: memory-hit auto-approve disclosure (main → renderer)
  userApprovalHit: "ave:permissions:user-approval-hit",
  // Default-mode approval pattern hint (main → renderer)
  reviewSuggestion: "ave:permissions:review-suggestion",
  // Broadcast: directory config changed (main → all renderers). Emitted when allowed-directories list mutates (session-add, slash-allow,
  // PermissionsTab dirDispatch). Multi-window PermissionsTab subscribes to refresh its "session additions" view without manual reload.
  configChanged: "ave:permissions:config-changed",
} as const;

export const SETTINGS = {
  defaults: "ave:settings:defaults",
  openFile: "ave:settings:open-file",
  pickDirectory: "ave:settings:pick-directory",
  updated: "ave:settings:updated",
  // The decision models the user added. Adding, testing and removing need a user gesture; `settings:update` refuses the key.
  decisionModels: "ave:settings:decision-models",
  decisionModelAdd: "ave:settings:decision-model-add",
  decisionModelCheck: "ave:settings:decision-model-check",
  decisionModelRemove: "ave:settings:decision-model-remove",
  orchestrator: "ave:settings:orchestrator",
  orchestratorSet: "ave:settings:orchestrator-set",
  safetyFilter: "ave:settings:safety-filter",
  safetyFilterSet: "ave:settings:safety-filter-set",
  // The agent setup as a file. The person picks where; neither call changes a setting.
  agentSetupExport: "ave:settings:agent-setup-export",
  agentSetupImport: "ave:settings:agent-setup-import",
  // What the safety filter held back: the person reads it, and showing it to the model needs their gesture.
  heldResult: "ave:settings:held-result",
  heldResultAnswer: "ave:settings:held-result-answer",
  chatRoute: "ave:settings:chat-route",
} as const;

/** Models for the model server on this computer. What changes something there needs a user gesture. */
export const LOCAL_MODELS = {
  status: "ave:local-models:status",
  offers: "ave:local-models:offers",
  download: "ave:local-models:download",
  cancel: "ave:local-models:cancel",
  remove: "ave:local-models:remove",
} as const;

export const MARKETPLACE = {
  announcements: "ave:marketplace:announcements",
} as const;

export const UI = {
  nativeContextMenu: "ave:ui:native-context-menu",
  nativeContextAction: "ave:ui:native-context-action",
  dynamicMenu: "ave:ui:dynamic-menu",
  dynamicMenuAction: "ave:ui:dynamic-menu-action",
} as const;
