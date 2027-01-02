

import { ENDED_NOT_SAVED } from "../../shared/ended-not-saved.js";
import { t } from "../../i18n/runtime.js";
import { MCP_GOVERNANCE_UNAPPROVED_SERVER, stripMcpErrorCode } from "../../shared/mcp-error-code.js";
import type { AttachmentRejection, AttachmentRejectReason } from "../../shared/attachment-rejection.js";
import { MAX_COMPOSER_ATTACHMENT_COUNT, MAX_COMPOSER_IMAGE_BYTES } from "../../shared/composer-image-input.js";
import { displaySafeLabel } from "../../shared/display-safe-text.js";

/** Read a leading machine code after the invoke rejection wrapper, independent of localized detail. */
export function invokeErrorCode(error: unknown): typeof MCP_GOVERNANCE_UNAPPROVED_SERVER | undefined {
  const message = invokeErrorMessage(error);
  return message !== undefined && stripMcpErrorCode(message) !== message
    ? MCP_GOVERNANCE_UNAPPROVED_SERVER : undefined;
}

/** Preserve ordinary errors; recognized refusals display only their localized detail. */
export function invokeErrorDetail(error: unknown): string | undefined {
  const message = invokeErrorMessage(error);
  return message !== undefined && invokeErrorCode(error) !== undefined
    ? stripMcpErrorCode(message) : undefined;
}

function invokeErrorMessage(error: unknown): string | undefined {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, "") : undefined;
}

export const COMMON_IPC_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  "helper-unavailable": "permissionsTab.homePrivacyFixHelperUnavailable",
  "conversation-shell-route-unavailable": "inputActionBar.conversationIsolationUpdateFailed",
  "invalid-conversation-shell-route": "formatIpcError.invalidRequest",
  "workload-broker-active": "inputActionBar.conversationIsolationWorkloadBroker",
  "environment-forced": "inputActionBar.conversationIsolationEnvironmentForced",
  "home-trust-pending": "inputActionBar.conversationIsolationHomeTrustPending",
  "session-authority-withheld": "inputActionBar.conversationIsolationWithheld",
  "invalid-shell-action": "formatIpcError.invalidRequest",
  "invalid-token": "formatIpcError.invalidRequest",
  "session-changed": "shellTasks.sessionChanged",
  "shell-not-found": "shellTasks.unavailable",
  "background-unavailable": "shellTasks.unavailable",
  "code-checkpoint-unavailable": "codeRewind.unavailable",
  "code-restore-failed": "codeRewind.failed",
  "code-restore-conflict": "codeRewind.conflict",
  "invalid-rewind-mode": "codeRewind.invalidMode",
  "turn-review-unavailable": "fileEditDiff.reviewUnavailable",
  "turn-review-stale": "fileEditDiff.reviewStale",
  "turn-review-failed": "fileEditDiff.reviewFailed",
  "file-reference-invalid": "fileEditDiff.referenceInvalid",
  "file-reference-stale": "fileEditDiff.reviewStale",
  "file-reference-origin-restricted": "fileEditDiff.referenceReadDenied",
  "file-reference-read-denied": "fileEditDiff.referenceReadDenied",
  "file-reference-read-unverified": "fileEditDiff.referenceReadDenied",
  "file-reference-too-large": "fileEditDiff.referenceTooLarge",
  "file-reference-while-running": "fileEditDiff.referenceWhileRunning",
  // ── Trust / intent gate ──
  "invalid-telemetry-level": "diagnosticsTab.telemetryInvalidLevel",
  "invalid-telemetry-endpoint": "diagnosticsTab.telemetryInvalidEndpoint",
  "invalid-security-settings": "formatIpcError.invalidInput",
  "security-settings-main-owned": "formatIpcError.userKeyboardRequired",
  "input-attestation-refused": "formatIpcError.inputAttestationRefused",
  "user-keyboard-required": "formatIpcError.userKeyboardRequired",
  "invalid-hook-review": "formatIpcError.invalidRequest",
  "hook-review-unavailable": "permissionsTab.hookReviewFailed",
  "hook-review-failed": "permissionsTab.hookReviewFailed",
  "invalid-watched-quarantine-entry": "formatIpcError.invalidRequest",
  "watched-quarantine-restore-failed": "sandboxPolicy.watchedQuarantineRestoreFailed",
  "watched-quarantine-unreadable": "sandboxPolicy.watchedQuarantineUnreadable",
  "hook-review-stale": "permissionsTab.hookReviewStale",
  "managed-hook-policy": "permissionsTab.hookReviewManaged",
  "hook-project-untrusted": "permissionsTab.hookProjectUntrusted",
  "transfer-failed": "transcriptContent.failed",
  "unauthorized": "formatIpcError.unauthorized",
  "event-target-forbidden": "formatIpcError.eventTargetForbidden",
  "process-entry-unconfined": "formatIpcError.processEntryUnconfined",
  "process-entry-requires-pinned-artifact": "formatIpcError.processEntryRequiresPinnedArtifact",
  // "unauthorized-frame" lives below in the frame-trust gate section with a

  "missing-input-origin": "formatIpcError.missingInputOrigin",
  "cross-plugin-call-denied": "formatIpcError.crossPluginCallDenied",
  "missing-plugin-envelope": "formatIpcError.missingPluginEnvelope",
  // Every staged origin returns its own missing-envelope code (see
  // shared/staged-origins.ts) — all of them are reachable from `chat:send`, so
  // all of them need a message rather than leaking the kebab-case code.
  "missing-app-envelope": "formatIpcError.missingAppEnvelope",
  "missing-mcp-prompt-envelope": "formatIpcError.missingMcpPromptEnvelope",
  "missing-plugin-prompt-envelope": "formatIpcError.missingPluginPromptEnvelope",
  // The mirror case: the text CARRIES a staged envelope while the send claims a
  // non-staged origin.
  "origin-envelope-mismatch": "formatIpcError.originEnvelopeMismatch",
  "assistant-context-origin-restricted": "formatIpcError.assistantContextOriginRestricted",
  "role-prompt-origin-restricted": "formatIpcError.rolePromptOriginRestricted",
  "persona-prompt-origin-restricted": "formatIpcError.personaPromptOriginRestricted",

  // ── `/allow <sentence>` (issue #1940) ──
  // Every outcome other than a proposal lands here. None of these may read as
  // a grant, a partial grant, or "try again and it might work": each one says
  // plainly that nothing happened and points back at the card's buttons, which
  // are the only thing that can actually approve.
  "allow-parse-error": "formatIpcError.allowParseError",
  "allow-no-pending-request": "formatIpcError.allowNoPendingRequest",
  "allow-selector-unavailable": "formatIpcError.allowSelectorUnavailable",
  "allow-no-match": "formatIpcError.allowNoMatch",
  "allow-selection-failed": "formatIpcError.allowSelectionFailed",

  // ── Permission manager / audit state ──
  "approval-already-resolved": "reasonCodes.approval-already-resolved",
  "remote-controller-revoked": "reasonCodes.remote-controller-revoked",
  "no-permission-manager": "formatIpcError.noPermissionManager",
  "rerun-unavailable": "recentlyDenied.unavailable",
  "rerun-failed": "recentlyDenied.error",
  "rerun-in-progress": "recentlyDenied.error",
  "managed": "formatIpcError.managed",
  "durable-mode-denied": "formatIpcError.durableModeDenied",
  "windows-extension-trust-unavailable": "permissionsTab.windowsExtensionTrustRevokeError",
  "approval-gate-unavailable": "be_permissionModeApply.approvalGateUnavailable",
  "approval-rejected": "be_executor.approvalHostRejectedReason",
  "approval-expired": "formatIpcError.approvalExpired",
  "approval-cancelled": "formatIpcError.approvalCancelled",
  "one-shot-not-recordable": "formatIpcError.oneShotNotRecordable",
  "readjudication-unavailable": "formatIpcError.readjudicationUnavailable",
  "session-only-scope": "formatIpcError.sessionOnlyScope",
  // ── Browser tabs (agent browser tools) ──
  "bad-request": "formatIpcError.invalidRequest",
  "no-such-tab": "formatIpcError.notFound",
  "guest-not-hosted": "formatIpcError.browserPageUnavailable",
  "native-surface-unavailable": "formatIpcError.browserPageUnavailable",
  "stale-surface": "formatIpcError.browserPageChanged",
  "invalid-native-browser-surface": "formatIpcError.browserPageInvalidResponse",
  "not-resumable": "formatIpcError.notResumable",
  "a2a-remote-disabled": "formatIpcError.remoteA2aDisabled",
  "a2a-remote-start-failed": "formatIpcError.remoteA2aStartFailed",
  "tailnet-sharing-disabled": "formatIpcError.tailnetSharingDisabled",
  "tailnet-sharing-input-invalid": "formatIpcError.tailnetSharingInputInvalid",
  "tailnet-sharing-operation-rejected": "formatIpcError.tailnetSharingOperationRejected",
  "tailnet-sharing-unavailable": "formatIpcError.tailnetSharingUnavailable",
  "work-approvals-source-unavailable": "formatIpcError.workApprovalsSourceUnavailable",
  "tailnet-observer-input-invalid": "formatIpcError.invalidInput",
  "tailnet-observer-unavailable": "formatIpcError.tailnetObserverUnavailable",
  "tailnet-observer-write-failed": "formatIpcError.tailnetObserverWriteFailed",
  "own-computers-unavailable": "connections.unavailable",
  "own-computers-rejected": "ownComputers.changeFailed",
  "bad-key": "ownComputers.changeFailed",
  "no-answer": "formatIpcError.ownComputerNoAnswer",
  "not-available": "formatIpcError.ownComputerNotAvailable",
  refused: "formatIpcError.ownComputerRefused",
  [ENDED_NOT_SAVED]: "formatIpcError.endedNotSaved",
  "telegram-connection-disabled": "formatIpcError.telegramConnectionDisabled",
  "telegram-connection-unavailable": "formatIpcError.telegramConnectionUnavailable",
  "telegram-connection-input-invalid": "formatIpcError.invalidInput",
  "telegram-owner-id-required": "formatIpcError.telegramOwnerIdRequired",
  "telegram-connection-operation-rejected": "formatIpcError.telegramConnectionOperationRejected",
  "telegram-encryption-unavailable": "formatIpcError.telegramEncryptionUnavailable",
  "telegram-bot-token-rejected": "formatIpcError.telegramBotTokenRejected",
  "telegram-bot-token-unreadable": "formatIpcError.telegramBotTokenUnreadable",
  "telegram-connection-state-unwritable": "formatIpcError.telegramConnectionStateUnwritable",
  "telegram-provider-unreachable": "formatIpcError.telegramProviderUnreachable",
  "telegram-webhook-conflict": "formatIpcError.telegramWebhookConflict",
  "telegram-poll-conflict": "formatIpcError.telegramPollConflict",
  "a2a-remote-input-invalid": "formatIpcError.invalidInput",
  "a2a-remote-operation-rejected": "formatIpcError.remoteA2aOperationRejected",
  "a2a-remote-settings-main-owned": "formatIpcError.managed",
  "applied-migrations-main-owned": "formatIpcError.managed",
  "decision-model-settings-main-owned": "formatIpcError.managed",
  "orchestrator-settings-main-owned": "formatIpcError.managed",
  "safety-filter-settings-main-owned": "formatIpcError.managed",
  "legacy-marketplace-lists-main-owned": "formatIpcError.managed",
  "model-list-cache-main-owned": "formatIpcError.modelListCacheMainOwned",
  "missing-durable-confirm": "formatIpcError.missingDurableConfirm",
  "not-applicable": "formatIpcError.notApplicable",

  // ── Payload / validation ──
  "directory-picker-empty-result": "settingsEditor.pickFolderFailed",
  "duplicate-rule": "permissionsTab.ruleDuplicate",
  "invalid-subagent-max-rounds": "formatIpcError.invalidInput",
  "plugin-config-settings-main-owned": "formatIpcError.invalidInput",
  "settings-file-open-failed": "settingsEditor.openFileFailed",
  "invalid-payload": "formatIpcError.invalidPayload",
  "drop-token-invalid": "formatIpcError.dropTokenInvalid",
  "drop-token-expired": "formatIpcError.dropTokenExpired",
  "nothing-attachable": "formatIpcError.nothingAttachable",
  "invalid-query": "formatIpcError.invalidQuery",
  // A dynamic menu whose payload held nothing drawable — same class of fault as
  // an invalid payload, and the user's recourse is the same: try again.
  "invalid-dynamic-menu": "formatIpcError.invalidPayload",
  "invalid-params": "formatIpcError.invalidParams",
  "invalid-input": "formatIpcError.invalidInput",
  "input-invalid": "formatIpcError.invalidInput",
  "invalid-decision-model": "formatIpcError.invalidInput",
  "invalid-orchestrator": "formatIpcError.invalidInput",
  "invalid-safety-filter": "formatIpcError.invalidInput",
  "agent-setup-invalid": "agentPresets.fileInvalid",
  "agent-setup-newer": "agentPresets.fileNewer",
  "agent-setup-read-failed": "agentPresets.fileUnread",
  "agent-setup-write-failed": "agentPresets.fileUnwritten",
  "held-result-gone": "safetyFilter.card.gone",
  "decision-model-check-failed": "formatIpcError.decisionModelCheckFailed",
  "decision-model-consent-required": "formatIpcError.decisionModelConsentRequired",
  "decision-model-limit": "formatIpcError.decisionModelLimit",
  "invalid-id": "formatIpcError.invalidRequestId",
  "invalid-unanswered-card-close": "formatIpcError.invalidInput",
  "invalid-shortcut-binding": "formatIpcError.invalidInput",
  "invalid-send-request-id": "formatIpcError.invalidInput",
  "invalid-surface": "formatIpcError.invalidInput",
  "invalid-arguments": "formatIpcError.invalidInput",
  "invalid-answer": "formatIpcError.invalidInput",
  "invalid-proposal-key": "formatIpcError.invalidInput",
  "proposal-not-found": "formatIpcError.proposalNotFound",
  "invalid-disposition": "formatIpcError.invalidValue",
  "invalid-operation-input": "formatIpcError.invalidInput",
  "invalid-plugin-id": "formatIpcError.invalidInput",
  "invalid-contribution-trust-request": "formatIpcError.invalidInput",
  "invalid-native-context-menu": "formatIpcError.invalidInput",
  "invalid-value": "formatIpcError.invalidValue",
  "invalid-format": "formatIpcError.invalidFormat",
  "invalid-session": "formatIpcError.invalidSession",
  "invalid-title": "formatIpcError.invalidTitle",
  "empty-title": "formatIpcError.emptyTitle",
  "invalid-archived": "formatIpcError.invalidArchived",
  "suggestions-not-archivable": "formatIpcError.suggestionsNotArchivable",
  "invalid-unread": "formatIpcError.invalidUnread",
  "no-fields": "formatIpcError.noFields",
  "invalid-method": "formatIpcError.invalidMethod",
  "invalid-event-type": "formatIpcError.invalidEventType",
  "invalid-index": "formatIpcError.invalidIndex",
  "index-out-of-range": "formatIpcError.indexOutOfRange",
  "not-a-user-message": "formatIpcError.notAUserMessage",
  "message-not-found": "formatIpcError.messageNotFound",
  "invalid-message-id": "formatIpcError.invalidMessageId",
  "attachment-not-restorable": "formatIpcError.attachmentNotRestorable",
  "invalid-session-id": "formatIpcError.invalidSessionId",
  "invalid-origin-session-id": "formatIpcError.invalidOriginSessionId",
  "invalid-read-scope": "formatIpcError.invalidRequest",
  "origin-session-not-active": "formatIpcError.originSessionNotActive",
  "invalid-child-session-id": "formatIpcError.invalidChildSessionId",
  "sub-agent-reference-not-found": "formatIpcError.subAgentReferenceNotFound",
  "sub-agent-runner-unavailable": "formatIpcError.subAgentRunnerUnavailable",
  "sub-agent-transcript-not-found": "formatIpcError.subAgentTranscriptNotFound",
  "session-not-found": "formatIpcError.sessionNotFound",
  "block-not-found": "formatIpcError.blockNotFound",
  "side-chat-unavailable": "formatIpcError.sideChatUnavailable",
  "project-not-allowed": "formatIpcError.projectNotAllowed",
  "invalid-text": "formatIpcError.invalidText",
  "empty-text": "formatIpcError.emptyText",
  "empty": "formatIpcError.empty",
  "content-too-large": "formatIpcError.contentTooLarge",
  "invalid-content": "formatIpcError.invalidContent",
  "missing-tokens": "formatIpcError.missingTokens",

  // ── Subscription runtime ──
  "acp-provider-not-supported": "formatIpcError.acpSubscriptionProviderNotSupported",
  "active-chat-runtime-requires-subscription-selection": "formatIpcError.activeChatRuntimeRequiresSubscriptionSelection",
  "codex-login-failed": "formatIpcError.codexLoginFailed",
  "subscription-operation-failed": "formatIpcError.subscriptionChatUnavailable",
  "subscription-chat-unavailable": "formatIpcError.subscriptionChatUnavailable",
  "subscription-runtime-native-required": "formatIpcError.subscriptionRuntimeNativeRequired",
  "subscription-runtime-unauthenticated": "formatIpcError.subscriptionRuntimeUnauthenticated",
  "subscription-runtime-release-metadata-unavailable": "formatIpcError.subscriptionRuntimeReleaseMetadataUnavailable",
  "subscription-proxy-unusable": "formatIpcError.subscriptionProxyUnusable",
  "subscription-model-not-supported": "formatIpcError.subscriptionModelNotSupported",
  "subscription-sign-in-rejected": "be_streamCollector.subscriptionSignInRejected",
  "subscription-usage-limit": "be_streamCollector.subscriptionUsageLimit",
  "subscription-model-changed": "be_streamCollector.subscriptionModelChanged",
  "subscription-request-declined": "be_streamCollector.providerRefusal",
  "subscription-input-too-long": "be_errorClassifier.contextLengthExceeded",
  "subscription-logout-not-supported": "formatIpcError.subscriptionLogoutNotSupported",
  "subscription-provider-not-supported": "formatIpcError.subscriptionProviderNotSupported",

  // ── ~/.ave reference docs (home-docs.ts) ──
  // A marker path is a handle the surface received from the host and handed
  // straight back, so a rejected one means the offer was answered elsewhere —
  // not that the user typed something wrong. Both codes therefore say the same
  // thing to the reader.
  "agents-doc-too-large": "formatIpcError.agentsDocTooLarge",
  "agents-doc-blocked": "formatIpcError.agentsDocBlocked",
  "agents-doc-invalid-markers": "formatIpcError.agentsDocInvalidMarkers",
  "agents-doc-read-only": "formatIpcError.agentsDocReadOnly",
  "agents-doc-changed": "formatIpcError.agentsDocChanged",

  // ── Preview / workspace file-read (preview.ts, workspace.ts) ──
  "not-a-file": "formatIpcError.notAFile",
  "not-a-dir": "formatIpcError.notADirectory",
  "binary-file": "formatIpcError.binaryFile",
  "too-large": "formatIpcError.contentTooLarge",
  "read-failed": "formatIpcError.notFound",
  // Table-document preview (preview.ts readDocument / table-document-reader.ts).
  "unsupported-format": "formatIpcError.unsupportedFormat",
  "sheet-not-found": "formatIpcError.sheetNotFound",
  "archive-too-large": "formatIpcError.archiveTooLarge",
  "corrupt-document": "formatIpcError.corruptDocument",
  "parse-limit": "chatPreviewRail.tableErrorParseLimit",
  "parse-timeout": "chatPreviewRail.tableErrorParseTimeout",
  "busy": "chatPreviewRail.tableErrorBusy",
  "encrypted": "formatIpcError.encryptedDocument",
  "unsupported-encoding": "formatIpcError.unsupportedEncoding",
  // Workspace pick-root acknowledgement token (workspace.ts): the one-time ack
  // token was never issued / already consumed / past its TTL.
  "ack-unknown": "formatIpcError.ackUnknown",
  "ack-expired": "formatIpcError.ackExpired",
  // Workspace root remove (workspace.ts): removeRoot.
  "invalid-path": "formatIpcError.invalidPath",
  // Layer-0 directory denial. `directoryDenyCode` (ipc/domains/workspace.ts)
  // and preview.ts emit these precisely so the raw reason string — which names
  // the matched sensitive pattern — never reaches the UI. They belonged here
  // from the start: while they were known only to two local renderer tables,
  // every OTHER surface fell through to the `${raw}${errorSuffix}` branch and
  // rendered the kebab-case code, which is the leak the codes exist to prevent.
  "path-not-allowed": "chatPreviewRail.fileErrorNotAllowed",
  "sensitive-path": "chatPreviewRail.fileErrorNotAllowed",
  // Extension folder read grants.
  "plugin-read-root-changed": "pluginDirectoryRead.plugin-read-root-changed",
  "plugin-read-root-holder-unavailable": "pluginDirectoryRead.plugin-read-root-holder-unavailable",
  "plugin-read-root-not-fixed": "pluginDirectoryRead.plugin-read-root-not-fixed",
  "plugin-read-root-protected": "pluginDirectoryRead.plugin-read-root-protected",
  "plugin-read-root-reparse": "pluginDirectoryRead.plugin-read-root-reparse",
  "plugin-read-root-revocation-pending": "pluginDirectoryRead.plugin-read-root-revocation-pending",
  "plugin-read-root-unapproved": "pluginDirectoryRead.plugin-read-root-unapproved",
  "plugin-read-root-unverified": "pluginDirectoryRead.plugin-read-root-unverified",
  "plugin-read-root-worker-ineligible": "pluginDirectoryRead.plugin-read-root-worker-ineligible",
  // Folder view (workspace.listDir / workspace.openPath).
  "permission-denied": "folderView.lockedBody",
  "root-not-registered": "folderView.openRefusedScope",
  // Folder view search (workspace.searchFiles with a folder).
  "folder-not-allowed": "folderView.readFailedNotAllowed",
  // Open in editor (workspace.openInEditor).
  "not-configured": "folderView.editorNotConfigured",
  "invalid-command": "folderView.editorInvalidCommand",
  "launch-failed": "folderView.editorLaunchFailed",
  // In-app edit (workspace.saveEdit): the file no longer holds what the edit started from.
  "changed": "folderView.editChanged",
  "type-not-allowed": "folderView.openRefusedType",
  "network-target": "folderView.openRefusedOutside",
  "executable": "folderView.openRefusedExecutable",
  "cannot-remove-default": "formatIpcError.cannotRemoveDefaultRoot",
  "not-an-additional-root": "formatIpcError.notAnAdditionalRoot",
  // Workspace root removal preview (workspace.ts): a store could not be asked, so nothing was removed.
  "preview-failed": "formatIpcError.removalPreviewFailed",
  "persist-failed": "formatIpcError.writeFailed",
  // Settings-file conditions (permission-settings-store.ts). Separate from
  // `persist-failed` because neither is about the folder the user picked and
  // neither clears by retrying the pick.
  "settings-unreadable": "formatIpcError.settingsUnreadable",
  "settings-not-read": "formatIpcError.settingsNotRead",
  "ave-home-permissions-unverified": "formatIpcError.aveHomePermissionsUnverified",
  "pending-removals-malformed": "formatIpcError.settingsPendingRemovalsMalformed",
  "lifecycle-failed": "formatIpcError.writeFailed",

  // ── Args / canonicalization ──
  "args-not-object": "formatIpcError.argsNotObject",
  "args-not-json": "formatIpcError.argsNotJson",
  "invalid-args": "formatIpcError.invalidArgs",

  // ── Permission rule / approval validation ──
  "invalid-pattern": "formatIpcError.invalidPattern",
  "invalid-action": "formatIpcError.invalidAction",
  "invalid-mode": "formatIpcError.invalidMode",
  "invalid-patch": "formatIpcError.invalidPatch",
  "invalid-key": "formatIpcError.invalidKey",
  "invalid-shell": "formatIpcError.invalidShell",
  "invalid-slug": "formatIpcError.invalidSlug",
  "parse-error": "formatIpcError.parseError",
  "high-is-one-shot": "formatIpcError.highIsOneShot",
  "deny-requires-persistent-scope": "formatIpcError.denyRequiresPersistentScope",
  "verdict-mismatch": "formatIpcError.verdictMismatch",
  "invalid-rule": "formatIpcError.invalidRule",
  "command-rule-required": "formatIpcError.commandRuleRequired",
  "missing-session": "formatIpcError.missingSession",
  "run-scope-unavailable": "formatIpcError.runScopeUnavailable",
  "project-scope-changed": "formatIpcError.projectScopeChanged",
  "rule-save-failed": "formatIpcError.ruleSaveFailed",
  "rule-does-not-match": "formatIpcError.ruleDoesNotMatch",
  "rule-required": "formatIpcError.ruleRequired",
  "scope-not-offered": "formatIpcError.scopeNotOffered",
  "not-request-owner": "formatIpcError.notRequestOwner",
  "only-at-this-computer": "formatIpcError.onlyAtThisComputer",
  "add-failed": "formatIpcError.addFailed",
  "remove-failed": "formatIpcError.removeFailed",

  // ── Recently denied history ──
  "not-found": "formatIpcError.notFound",
  // ── Shell egress grants (ave:permissions:egress-grant*) ──
  "egress-grant-store-unreadable": "formatIpcError.egressGrantStoreUnreadable",
  "invalid-egress-grant-scope": "formatIpcError.invalidEgressGrantScope",
  "invalid-egress-grant-destination": "formatIpcError.invalidEgressGrantDestination",
  "invalid-egress-grant-project": "formatIpcError.invalidEgressGrantProject",
  "invalid-egress-grant-session": "formatIpcError.invalidEgressGrantSession",
  "invalid-egress-grant-tab": "formatIpcError.invalidEgressGrantTab",
  "invalid-egress-grant-origin": "formatIpcError.invalidEgressGrantOrigin",
  // ── Upstream proxy (ave:permissions:upstream-proxy-*, settings:update) ──
  "invalid-upstream-proxy-mode": "formatIpcError.invalidUpstreamProxyMode",
  "invalid-upstream-proxy-resolves-names": "formatIpcError.invalidUpstreamProxyResolvesNames",
  "invalid-upstream-proxy-bypass": "formatIpcError.invalidUpstreamProxyBypass",
  "invalid-upstream-proxy-url": "formatIpcError.invalidUpstreamProxyUrl",
  "upstream-proxy-socks-unsupported": "formatIpcError.upstreamProxySocksUnsupported",
  "invalid-proxy-credentials": "formatIpcError.invalidProxyCredentials",
  "proxy-password-rejected": "formatIpcError.proxyPasswordRejected",
  "upstream-proxy-url-required": "formatIpcError.upstreamProxyUrlRequired",
  "upstream-proxy-settings-main-owned": "formatIpcError.upstreamProxySettingsMainOwned",
  // A terminal tab driven from a window other than the one that started its shell.
  "not-owner": "formatIpcError.notOwner",
  "stale-terminal-session": "formatIpcError.staleTerminalSession",
  "no-such-request": "formatIpcError.noSuchRequest",
  "not-registered": "formatIpcError.notRegistered",
  "already-resolved": "formatIpcError.alreadyResolved",
  "already-resolving": "formatIpcError.alreadyResolving",
  "no-grant-available": "formatIpcError.noGrantAvailable",
  "grant-failed": "formatIpcError.grantFailed",

  // ── Assistant context / role / memory / routine ──
  "invalid-assistant-context": "formatIpcError.invalidAssistantContext",
  "invalid-assistant-agent": "formatIpcError.invalidAssistantAgent",
  "invalid-assistant-skill": "formatIpcError.invalidAssistantSkill",
  "invalid-assistant-skills": "formatIpcError.invalidAssistantSkills",
  "invalid-role-prompt": "formatIpcError.invalidRolePrompt",
  "invalid-persona-prompt": "formatIpcError.invalidPersonaPrompt",
  "invalid-persona-prompt-id": "formatIpcError.invalidPersonaPromptId",
  "persona-prompt-not-found": "formatIpcError.personaPromptNotFound",
  "invalid-memory-sections": "formatIpcError.invalidMemorySections",
  "memory-consolidation-service-unavailable": "rolesTab.errorLongTermMemoryConsolidationUnavailable",
  "memory-consolidation-failed": "rolesTab.errorLongTermMemoryConsolidationFailed",
  "routine-not-found": "formatIpcError.routineNotFound",
  "routine-failure-stale": "formatIpcError.routineFailureStale",
  "plugins-missing": "formatIpcError.pluginsMissing",
  "paused": "formatIpcError.routinePaused",
  "orphaned": "formatIpcError.routineOrphaned",
  "chat-not-found": "formatIpcError.routineChatNotFound",
  "chat-other-project": "formatIpcError.routineChatOtherProject",
  "project-required": "formatIpcError.routineProjectRequired",
  "invalid-range": "formatIpcError.routineInvalidRange",
  "no-user-message": "formatIpcError.noUserMessage",
  "last-message-not-user": "formatIpcError.lastMessageNotUser",
  "no-scheduler": "formatIpcError.noScheduler",

  // ── Plugin / marketplace / bundle ──
  "plugin-not-loaded": "formatIpcError.pluginNotLoaded",
  "plugin-bundle-lifecycle-unavailable": "formatIpcError.noEngine",
  "contribution-trust-update-failed": "formatIpcError.writeFailed",
  "contribution-trust-review-stale": "formatIpcError.contributionReviewStale",
  "unknown-plugin-id": "formatIpcError.unknownPluginId",
  "no-such-plugin": "formatIpcError.unknownPluginId",
  "plugin-start-awaiting-answer": "formatIpcError.pluginStartAwaitingAnswer",
  "invalid-background-effects-request": "formatIpcError.invalidRequest",
  "background-effects-review-stale": "formatIpcError.contributionReviewStale",
  "background-effects-update-failed": "backgroundWork.saveFailed",
  "background-effects-unavailable": "formatIpcError.backgroundEffectsUnavailable",
  // The target Electron webview was already destroyed or is not registered
  // as a live plugin panel. Reuse the established not-registered wording.
  "webview-not-live": "formatIpcError.notRegistered",
  "installed-content-unavailable": "formatIpcError.installedContentUnavailable",
  "invalid-bundle-id": "formatIpcError.invalidBundleId",
  "invalid-entry-url": "formatIpcError.invalidEntryUrl",
  "entry-url-outside-install-root": "formatIpcError.entryUrlOutsideInstallRoot",
  "install-failed": "formatIpcError.installFailed",
  "linux-socket-filter-unavailable": "documentEngine.linuxSocketFilterUnavailable",
  "unsupported-platform": "documentEngine.unsupported",
  "cli-command-unsupported": "localApiSurfaces.cliErrorUnsupported",
  "path-record-failed": "localApiSurfaces.cliErrorPathRecord",
  "uninstall-failed": "formatIpcError.uninstallFailed",
  // Uninstall refusals from the `ave://` deep link (#1967). Both used to be
  // broadcast as English sentences with no `message` half, so the toast fell
  // through to `${error}` and printed them verbatim in a localized UI.
  // See `shared/plugin-install-result.ts` for why neither reuses `not-found`
  // or `managed`.
  "package-not-installed": "formatIpcError.packageNotInstalled",
  "admin-plugin-uninstall-denied": "formatIpcError.adminPluginUninstallDenied",
  "invalid-provider": "formatIpcError.invalidValue",
  "invalid-provider-preset-id": "formatIpcError.invalidValue",
  "marketplace-provider-preset-install-failed": "formatIpcError.installFailed",
  "marketplace-provider-preset-uninstall-failed": "formatIpcError.uninstallFailed",
  // Plugin↔app minimum-version gate (install + load). The English IPC message
  // carries the concrete versions ("plugin requires Ave >= X, current Y");
  // callsites that have the structured {required,current} fields render the

  // their own formatter. This generic key is the fallback for callers that
  // surface the bare code.
  "incompatible-app-version": "formatIpcError.incompatibleAppVersion",
  // A plugin webview that survived a runtime replacement no longer owns the
  // active binding. The existing frame-trust message gives the correct user
  // remediation (refresh the window or restart the app) without exposing the
  // internal revision counter.
  "stale-runtime-revision": "formatIpcError.unauthorizedFrame",
  // Frame-trust gate (used by chat.ts + plugins.ts pluginConfigError helper).

  // "unauthorized-frame" carries a distinct semantic (the *frame/window* failed
  // the trust check, not the user's role) that the user can act on differently:
  // refresh the window or restart the app. Keep both keys with distinct
  // wording so the surfaced Korean message preserves that signal.
  "unauthorized-frame": "formatIpcError.unauthorizedFrame",
  // ave:llm:get-model-catalog asked before main installed a catalog — a
  // startup-order defect main has logged; a restart is the remedy.
  "catalog-unavailable": "formatIpcError.catalogUnavailable",
  // ── Legacy snake_case codes (src/ipc/domains/attach.ts) ──
  // These predate the kebab-case convention. New code MUST use kebab-case
  // (#803 IPC convention). The snake_case shape is grandfathered until the
  // attach.ts handlers are rewritten (tracked in follow-up).
  "path_not_authorized": "formatIpcError.pathNotAuthorized",
  "not_image": "formatIpcError.notImage",
  "image_too_large": "formatIpcError.imageTooLarge",
  "clipboard_too_large": "formatIpcError.imageTooLarge",
  "invalid_payload": "formatIpcError.invalidPayloadSnake",
  "denied_extension": "formatIpcError.deniedExtension",
  "no-store": "formatIpcError.noStore",
  // Work-board agent-orchestration engine not constructed at boot
  // (ave:work-board:run). Sibling of "no-store" — the run channel is gated on
  // the engine the way CRUD channels are gated on the store.
  "no-engine": "formatIpcError.noEngine",
  // Work-board reporter not constructed at boot (ave:work-board:generate-report).
  // Sibling of "no-engine" — the report channel is gated on the reporter.
  "no-reporter": "formatIpcError.noReporter",
  "no-starred-store": "formatIpcError.noStarredStore",
  "no-session-tasks-store": "formatIpcError.noSessionTasksStore",
  "no-session-goal-store": "formatIpcError.noSessionGoalStore",
  // Not the same as a missing store: the store answered, this session just has no goal.
  "no-session-goal": "formatIpcError.noSessionGoal",
  "provider-not-installed": "formatIpcError.providerNotInstalled",
  "unknown-provider": "formatIpcError.unknownProvider",
  "reviewer-rewire-failed": "formatIpcError.reviewerRewireFailed",
  // Judge settings save (ave:permissions:judge-set); same text as the Settings section.
  "invalid-judge-settings": "permissionJudge.invalidSettings",
  "judge-save-failed": "permissionJudge.saveFailed",
  "judge-rewire-failed": "permissionJudge.rewireFailed",
  "judge-rollback-failed": "permissionJudge.rollbackFailed",
  // The preset change is saved; the provider refresh that applies it failed.
  "provider-preset-refresh-failed": "formatIpcError.providerPresetRefreshFailed",
  // ── Onboarding ──
  "invalid-scenario-id": "formatIpcError.invalidScenarioId",
  "invalid-auto-tip-token": "formatIpcError.invalidAutoTipToken",
  "start-failed": "formatIpcError.tourStartFailed",
  "write-failed": "formatIpcError.writeFailed",
  // ── Audit sample throttle (pre-existing in audit.ts) ──
  "rate-limited": "formatIpcError.rateLimited",

  // ── MCP Apps — the card's own IPCs (mcp.callTool / mcp.uiMessage) ──
  // A card's `oncalltool` may only run a tool its OWN server owns, and the host may
  // deny (or the tool may fail) at the risk/consent gate. `onmessage` needs the
  // notification service to be running for its popup path.
  "cross-server-call-denied": "formatIpcError.crossServerCallDenied",
  "invalid-server-id": "formatIpcError.invalidServerId",
  // ── MCP server prompts (mcp.getPrompt) ──
  // A server prompt the user picked can fail on a malformed request, on a server
  // that returned nothing renderable, or on the server itself; the server's own
  // error text is never forwarded (it can carry host paths).
  "invalid-request": "formatIpcError.invalidRequest",
  "empty-prompt": "formatIpcError.emptyPrompt",
  "prompt-failed": "formatIpcError.promptFailed",
  // ── MCP resource attachment (mcp.attachResource, mcp.attachResourceTemplate) ──
  // Both channels return the same codes on purpose: to the user, filling a template in
  // and picking a listed resource are the same act with the same failure modes, and a
  // second vocabulary for one of them would be a second table to keep in sync.
  "empty-resource": "formatIpcError.emptyResource",
  "resource-failed": "formatIpcError.resourceFailed",
  // Raised by `runStreamedTurn`, so it arrives as a rejected `invoke` message rather
  // than an `{ ok: false }` result — which `resolveIpcErrorKey` handles, and which is
  // why the turn refuses instead of trimming: the user has to be told.
  "too-many-resource-attachments": "formatIpcError.tooManyResourceAttachments",
  // `onupdatemodelcontext` — the renderer binds serverId + session + cardId; a malformed
  // binding is a host bug, and the card cannot be identified.
  "invalid-binding": "formatIpcError.invalidBinding",
  "invalid-tool-name": "formatIpcError.invalidToolName",
  "tool-call-failed": "formatIpcError.toolCallFailed",
  "notification-unavailable": "formatIpcError.notificationUnavailable",
  "no-alerts-service": "formatIpcError.notificationUnavailable",
  "kind-not-registered": "alerts.kindNotRegistered",
  "predecessor-not-removable": "alerts.predecessorNotRemovable",
  "predecessor-policy-locked": "alerts.predecessorPolicyLocked",
  "predecessor-removal-failed": "alerts.predecessorRemovalFailed",

  // ── Misc IO / system ──
  "no-window": "formatIpcError.noWindow",
  "invalid-request-id": "formatIpcError.invalidRequestId",
  "invalid-webcontents-id": "formatIpcError.invalidWebcontentsId",
  "invalid-foundry-endpoint": "formatIpcError.invalidFoundryEndpoint",
  "invalid-processing-display-level": "formatIpcError.invalidValue",
  "open-failed": "formatIpcError.openFailed",
  "checkpoint-not-found": "formatIpcError.checkpointNotFound",
  "session-mismatch": "formatIpcError.sessionMismatch",
  "session-owner-retry": "formatIpcError.sessionOwnerRetry",
  "session-owner-unavailable": "formatIpcError.sessionOwnerUnavailable",
  "session-owner-paused": "reasonCodes.session-owner-paused",
  "turn-cancelled-before-start": "formatIpcError.turnStoppedBeforeStart",
  "session-delete-failed": "sidebar.deleteConversationFailed",
  "queue-not-empty": "formatIpcError.queueNotEmpty",
  "streaming-active": "formatIpcError.streamingActive",
  "queue-blocked": "formatIpcError.queueBlocked",
  "stale-row": "messageQueuePanel.staleRow",
  "session-open-in-pane": "formatIpcError.sessionOpenInPane",
  "session-unreadable": "formatIpcError.sessionUnreadable",
  "session-damaged": "formatIpcError.sessionDamaged",
  "pane-chat-ended": "formatIpcError.paneChatEnded",
  // ── Tiled chat groups ──
  "chat-group-limit-reached": "formatIpcError.chatGroupLimitReached",
  "chat-group-closed": "formatIpcError.chatGroupClosed",
  "invalid-chat-new-options": "formatIpcError.invalidChatNewOptions",
  "chat-groups-unavailable": "formatIpcError.chatGroupsUnavailable",
  "chat-group-required": "formatIpcError.chatGroupRequired",
  "session-id-required": "formatIpcError.sessionIdRequired",
  "preference-refresh-service-unavailable": "formatIpcError.preferenceRefreshServiceUnavailable",
  "production-disabled": "formatIpcError.productionDisabled",
  // ── Diagnostics bundle + log tail + crash list ──
  "export-failed": "formatIpcError.exportFailed",
  "crash-list-failed": "formatIpcError.crashListFailed",
  "logs-tail-failed": "formatIpcError.logsTailFailed",
  // ── Conversation import (ave:chat:import) ──
  "file-not-found": "formatIpcError.importFileNotFound",
  "file-too-large": "formatIpcError.importFileTooLarge",
  "invalid-json": "formatIpcError.importInvalidJson",
  "invalid-file-shape": "formatIpcError.importInvalidFileShape",
  "empty-messages": "formatIpcError.importEmptyMessages",
  "invalid-message-shape": "formatIpcError.importInvalidMessageShape",
  "too-many-messages": "formatIpcError.importTooManyMessages",
};

export interface FormatIpcErrorOptions {

  codeMap?: Record<string, string>;

  fallbackContext?: string;
}

/**
 * Resolve a code to its i18n key, or `undefined` when the table does not know it.
 *
 * Split out of {@link formatIpcError} because that function always returns a
 * string: a caller that wants its OWN fallback phrasing (the send path keeps a
 * localized wrapper for unmapped errors) otherwise has to re-implement the lookup,
 * and then this table has two guarded readers instead of one.
 *
 * `Object.hasOwn` because callers may pass an arbitrary `Error.message` as the code
 * (a rejected `invoke` carries its code in the message). A bare index would resolve
 * `constructor`/`toString` to an inherited function and hand it to `t()`.
 */
export function resolveIpcErrorKey(code: string | undefined): string | undefined {
  if (!code) return undefined;
  return Object.hasOwn(COMMON_IPC_ERROR_MESSAGES, code)
    ? COMMON_IPC_ERROR_MESSAGES[code]
    : undefined;
}

/** Refusals of "open in default app" that tell the user what to do instead; any other failure says the open failed. */
const DEFAULT_APP_REFUSALS_WITH_OWN_MESSAGE: ReadonlySet<string> = new Set(["type-not-allowed", "executable", "network-target"]);

/** The i18n key for a refused or failed "open in default app" (`attach.openExternal`). */
export function defaultAppOpenErrorKey(code: string | undefined): string {
  const key = code !== undefined && DEFAULT_APP_REFUSALS_WITH_OWN_MESSAGE.has(code) ? resolveIpcErrorKey(code) : undefined;
  return key ?? "chatPreviewRail.openDefaultAppError";
}

/** What a person is told when a pasted image could not be saved (`attach.saveClipboardImage`). A known cause gets its own
 * sentence. Anything else, an operating-system error text included, is reported as a failed save and never shown raw. */
export function clipboardImageErrorMessage(code: string | undefined): string {
  if (code === "clipboard_too_large") {
    return t("clipboardPaste.imageTooLarge", { maxMb: MAX_COMPOSER_IMAGE_BYTES / (1024 * 1024) });
  }
  if (code === "not_image") return t("clipboardPaste.notImage");
  return t("clipboardPaste.imageSaveFailed");
}

const ATTACHMENT_REJECT_REASON_KEYS: Record<AttachmentRejectReason, string> = {
  "denied-extension": "attachmentRejected.reason.deniedExtension",
  "sensitive-path": "attachmentRejected.reason.sensitivePath",
  "not-a-file": "attachmentRejected.reason.notAFile",
  "not-found": "attachmentRejected.reason.notFound",
  "too-many": "attachmentRejected.reason.tooMany",
  "no-file-path": "attachmentRejected.reason.noFilePath",
  "drop-expired": "attachmentRejected.reason.dropExpired",
  "image-too-large": "attachmentRejected.reason.imageTooLarge",
  "unreadable": "attachmentRejected.reason.unreadable",
  "refused": "attachmentRejected.reason.refused",
};

/** How many refused files one notice names before it counts the rest. */
const ATTACHMENT_REJECTIONS_NAMED = 3;
const ATTACHMENT_REJECTION_NAME_MAX_CHARS = 60;

/** One notice for the files an attach, drop or paste lost: each file by name with the reason it was refused. */
export function attachmentRejectionMessage(rejections: readonly AttachmentRejection[]): string {
  const reasonOf = (rejection: AttachmentRejection) => t(ATTACHMENT_REJECT_REASON_KEYS[rejection.reason], {
    max: MAX_COMPOSER_ATTACHMENT_COUNT,
    maxMb: MAX_COMPOSER_IMAGE_BYTES / (1024 * 1024),
  });
  const nameOf = (rejection: AttachmentRejection) => displaySafeLabel(rejection.name, ATTACHMENT_REJECTION_NAME_MAX_CHARS);
  if (rejections.length === 1) {
    return t("attachmentRejected.one", { name: nameOf(rejections[0]), reason: reasonOf(rejections[0]) });
  }
  const named = rejections.slice(0, ATTACHMENT_REJECTIONS_NAMED);
  const unnamed = rejections.length - named.length;
  return [
    t("attachmentRejected.many", { count: rejections.length }),
    ...named.map((rejection) => t("attachmentRejected.item", { name: nameOf(rejection), reason: reasonOf(rejection) })),
    ...(unnamed > 0 ? [t("attachmentRejected.more", { count: unnamed })] : []),
  ].join(" ");
}

export function formatIpcError(
  error: string | undefined,
  message: string | undefined,
  opts: FormatIpcErrorOptions = {},
): string {
  if (error) {
    const override = opts.codeMap && Object.hasOwn(opts.codeMap, error)
      ? opts.codeMap[error]
      : undefined;
    if (override) return override;
    const commonKey = resolveIpcErrorKey(error);
    if (commonKey) return t(commonKey);
  }
  if (message && message.trim().length > 0) {
    return opts.fallbackContext ? `${opts.fallbackContext}: ${message}` : message;
  }
  const raw = error ?? t("formatIpcError.unknownError");
  return opts.fallbackContext ? `${opts.fallbackContext}: ${raw}` : `${raw}${t("formatIpcError.errorSuffix")}`;
}
