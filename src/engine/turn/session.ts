import { withLocalityDecision } from "../../shared/local-path-io.js";
import type { ConversationLoop, SessionTransitionLease } from "../conversation-loop.js";
import { posix, win32 } from "node:path";
import { isValidSessionId } from "../../shared/session-id.js";
import { type SessionKind } from "../../shared/session-lookup.js";
import type { ModelPick } from "../../shared/orchestrator.js";
import type { ChatRouteRef } from "../../shared/chat-route.js";
import type { GenericMessage } from "../llm/types.js";
import type { TurnCallbacks, WorkspaceRootRevocationOptions } from "./types.js";
import { SessionTranscriptCorruptError, type SessionMetadata } from "../../memory/session-repository.js";
import { normalizeToolPairInvariant } from "../conversation-history.js";
import { endShellSession } from "../../tools/shell-tools.js";
import { disposeSessionFileReads } from "../../tools/file-read-state.js";
import { estimateMessagesTokens } from "../auto-compact.js";
import { withSummaryBoundary } from "../structured-compact.js";
import { latestSystemPromptSha256 } from "./host-parts.js";
import { createLogger } from "../../lib/logger.js";
import { projectBasename, projectRootEquals } from "../../shared/project-identity.js";
import { createWorkspaceRootRevocationFilter } from "../../permissions/workspace-root-lifecycle.js";
import { createDlpSafeUuid } from "../../shared/dlp-safe-id.js";
import { CompressionStatus } from "../../shared/compact-status.js";
import { endWaitingShell } from "../../tools/waiting-shells.js";
import { knownMetadata } from "../../memory/session-metadata-read.js";

const log = createLogger("ave");

export interface SessionProjectContext {
  projectRoot?: string;
  projectName?: string;
  isDefault?: boolean;
}

function normalizeProjectString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function planProjectContext(self: ConversationLoop, project?: SessionProjectContext) {
  let projectRoot = normalizeProjectString(project?.projectRoot);
  let projectName = normalizeProjectString(project?.projectName);
  if (projectRoot && self.deps.authorizeProject) {
    const authorized = self.deps.authorizeProject(projectRoot, projectName ?? undefined);
    if (authorized) {
      projectRoot = normalizeProjectString(authorized.projectRoot);
      projectName = normalizeProjectString(authorized.projectName) ?? projectName;
      project = { ...project, isDefault: authorized.isDefault };
    } else {
      const fallback = self.deps.getDefaultProject?.();
      projectRoot = normalizeProjectString(fallback?.projectRoot);
      projectName = normalizeProjectString(fallback?.projectName);
      project = fallback;
    }
  }
  const projectIsDefault = projectRoot
    ? project?.isDefault === true || self.deps.isDefaultProjectRoot?.(projectRoot) === true
    : false;
  return { projectRoot, projectName, projectIsDefault };
}

function commitProjectContext(
  self: ConversationLoop,
  { projectRoot, projectName, projectIsDefault }: ReturnType<typeof planProjectContext>,
  directories: string[],
): void {
  self.sessionProjectRoot = projectRoot;
  self.sessionProjectName = projectName;
  self.sessionProjectIsDefault = projectIsDefault;
  self.sessionAdditionalDirectories = directories;
  self.deps.systemPromptBuilder.setProjectContext?.(projectRoot
    ? {
        projectRoot,
        projectName: projectName ?? projectBasename(projectRoot),
        ...(projectIsDefault ? { isDefault: true } : {}),
      }
    : null);
}

function applyProjectContext(self: ConversationLoop, project?: SessionProjectContext): void {
  const planned = withLocalityDecision(() => planProjectContext(self, project));
  commitProjectContext(self, planned, planned.projectRoot ? [planned.projectRoot] : []);
}

function currentProjectContext(self: ConversationLoop): SessionProjectContext {
  return {
    ...(self.sessionProjectRoot ? { projectRoot: self.sessionProjectRoot } : {}),
    ...(self.sessionProjectName ? { projectName: self.sessionProjectName } : {}),
  };
}

export interface WorkspaceRootRevocationResult {
  sessionDirectoriesRemoved: number;
  turnDirectoriesRemoved: number;
  projectRebound: boolean;
}

async function settleOutgoingSession(
  self: ConversationLoop,
  lease: SessionTransitionLease,
): Promise<void> {
  self.assertSessionTransitionLease(lease);
  disposeSessionFileReads(lease.sessionId);
  const report = await endShellSession(lease.sessionId);
  self.assertSessionTransitionLease(lease);
  if (report?.state === "cleanup-unproven") {
    throw new Error("workload-broker:session-cleanup-unproven");
  }
}

function applyFreshSessionState(
  self: ConversationLoop,
  kind: SessionKind,
  project?: SessionProjectContext,
): void {
  self.replaceSessionIdentity(createDlpSafeUuid());
  self.sessionKind = kind;
  if (kind === "main" && self.deps.compactNewMainSessions) self.sessionToolHelp = "compact-file-batches";
  self.sessionRoutineId = null;
  self.sessionRoutineTitle = null;
  self.sessionAdditionalDirectories = [];
  applyProjectContext(self, project);
  self.sessionStartFiredFor = null;
  self.sessionSource = "clear";
  self.turnAdditionalDirectories = [];
  self.history.clearSessionHistory();
  self.cumulativeUsage = { inputTokens: 0, outputTokens: 0 };
  self.lastRoundProviderInputTokens = 0;
  self.lastReportedSubscriptionContextWindow = null;
  self.lastRoundInputProjection = null;
  self.lastContextInputTokens = 0;
  self.lastContextInputProjectionTokens = 0;
  self.sessionPluginExpansions = 0;
  self.sessionActivatedPluginIds.clear();
  self.lastTurnScope = null;
  self.extensionToolsHeldBack = false;
  self.compactNum = 0;
  self.toolResultClearArmedAbove = 0;
  self.unusableSummary = undefined;
  self.compactionHold = undefined;
  self.lastSentSystemPromptSha256 = undefined;
  self.rateLimitRecoveryAttempted = false;
  // The next turn awaits the rebuild through whenProviderReady and reports a failure with providerBuildError.
  void self.restoreConversationRoute(undefined).catch(() => undefined);
  self.gitIgnoreVerdicts.clear();
  self.rebindTracer();
}

/**
 * Only a turn belonging to the removed project stops. Directory grants do not establish project ownership.
 * Preview counting and turn cancellation use this same project selector.
 */
export function workspaceRootRemovalAffectsTurn(
  self: ConversationLoop,
  removedRoot: string,
): boolean {
  return self.hasActiveTurn() && withLocalityDecision(() => workspaceRootRemovalOwnsSession(self, removedRoot));
}

function workspaceRootRemovalOwnsSession(self: ConversationLoop, removedRoot: string): boolean {
  if (self.sessionProjectRoot === null) {
    if (self.sessionProjectName !== null || self.sessionProjectIsDefault) {
      throw new Error("Active turn project binding is inconsistent");
    }
    return false;
  }
  const projectRoot = normalizeProjectString(self.sessionProjectRoot);
  if (!projectRoot || projectRoot.includes("\0") || (!posix.isAbsolute(projectRoot) && !win32.isAbsolute(projectRoot))) {
    throw new Error("Active turn project root cannot be resolved");
  }
  if (self.sessionProjectIsDefault && self.deps.isDefaultProjectRoot?.(projectRoot) === false) {
    throw new Error("Active turn project binding is inconsistent");
  }
  return withLocalityDecision(() => {
    const normalizedRoot = normalizeProjectString(removedRoot);
    if (!normalizedRoot) return false;
    return projectRootEquals(projectRoot, normalizedRoot);
  });

}

// Revoke grants under removed roots; keep independently authorized children and fall back for unauthorized projects.
export function revokeWorkspaceRoot(
  self: ConversationLoop,
  removedRoot: string,
  options: WorkspaceRootRevocationOptions = {},
): WorkspaceRootRevocationResult {
  if (process.platform === "win32") return planWorkspaceRootRevocation(self, removedRoot, options)();
  const normalizedRoot = normalizeProjectString(removedRoot);
  if (!normalizedRoot) {
    return { sessionDirectoriesRemoved: 0, turnDirectoriesRemoved: 0, projectRebound: false };
  }
  const previousSessionDirectories = [...self.sessionAdditionalDirectories];
  const previousTurnDirectories = [...self.turnAdditionalDirectories];
  const previousProjectRoot = self.sessionProjectRoot;
  const previousProjectName = self.sessionProjectName;
  const previousProjectWasDefault = self.sessionProjectIsDefault;
  // Share the workspace-root lifecycle revocation predicate with other live-scope owners.
  const isRevoked = createWorkspaceRootRevocationFilter(
    normalizedRoot,
    options.preserveRoots ?? [],
  );
  if (workspaceRootRemovalOwnsSession(self, removedRoot)) {
    self.revokeProjectWork();
  }
  endWaitingShell(self.sessionId, "folder");

  const retainedSessionDirectories = withLocalityDecision(() => previousSessionDirectories.filter(
    (directory) => !isRevoked(directory),
  ));
  self.turnAdditionalDirectories = withLocalityDecision(() => previousTurnDirectories.filter(
    (directory) => !isRevoked(directory),
  ));
  const projectNeedsReauthorization = Boolean(
    previousProjectRoot && isRevoked(previousProjectRoot),
  );

  self.sessionAdditionalDirectories = retainedSessionDirectories;
  if (projectNeedsReauthorization) {
    applyProjectContext(self, currentProjectContext(self));
    for (const directory of retainedSessionDirectories) {
      if (!self.sessionAdditionalDirectories.some((current) => projectRootEquals(current, directory))) {
        self.sessionAdditionalDirectories.push(directory);
      }
    }
  }

  const projectRebound = projectNeedsReauthorization && (
    !projectRootEquals(previousProjectRoot ?? "", self.sessionProjectRoot ?? "")
    || previousProjectName !== self.sessionProjectName
    || previousProjectWasDefault !== self.sessionProjectIsDefault
  );
  const sessionDirectoriesRemoved = previousSessionDirectories.length - retainedSessionDirectories.length;
  const turnDirectoriesRemoved = previousTurnDirectories.length - self.turnAdditionalDirectories.length;
  if (projectNeedsReauthorization || sessionDirectoriesRemoved > 0 || turnDirectoriesRemoved > 0) {
    self.deps.broadcastPermissionConfigChanged?.();
  }
  return { sessionDirectoriesRemoved, turnDirectoriesRemoved, projectRebound };
}

/**
 * Judge a revocation without changing anything and return the change to apply. Judging several owners in one decision
 * and applying only after it returns leaves no owner half revoked when a later judgment fails.
 */
export function planWorkspaceRootRevocation(
  self: ConversationLoop,
  removedRoot: string,
  options: WorkspaceRootRevocationOptions = {},
): () => WorkspaceRootRevocationResult {
  const normalizedRoot = normalizeProjectString(removedRoot);
  if (!normalizedRoot) {
    return () => ({ sessionDirectoriesRemoved: 0, turnDirectoriesRemoved: 0, projectRebound: false });
  }
  const previousSessionDirectories = [...self.sessionAdditionalDirectories];
  const previousTurnDirectories = [...self.turnAdditionalDirectories];
  const previousProjectRoot = self.sessionProjectRoot;
  const previousProjectName = self.sessionProjectName;
  const previousProjectWasDefault = self.sessionProjectIsDefault;
  const plan = withLocalityDecision(() => {
    const isRevoked = createWorkspaceRootRevocationFilter(normalizedRoot, options.preserveRoots);
    const ownsSession = workspaceRootRemovalOwnsSession(self, removedRoot);
    const retainedSessionDirectories = previousSessionDirectories.filter(directory => !isRevoked(directory));
    const turnDirectories = previousTurnDirectories.filter(directory => !isRevoked(directory));
    const project = previousProjectRoot && isRevoked(previousProjectRoot)
      ? planProjectContext(self, currentProjectContext(self))
      : undefined;
    const sessionDirectories = project === undefined ? retainedSessionDirectories : project.projectRoot ? [project.projectRoot] : [];
    if (project) {
      for (const directory of retainedSessionDirectories) {
        if (!sessionDirectories.some((current) => projectRootEquals(current, directory))) sessionDirectories.push(directory);
      }
    }
    const projectRebound = project !== undefined && (
      !projectRootEquals(previousProjectRoot ?? "", project.projectRoot ?? "")
      || previousProjectName !== project.projectName
      || previousProjectWasDefault !== project.projectIsDefault
    );
    return {
      ownsSession, project, projectRebound, sessionDirectories, turnDirectories,
      sessionDirectoriesRemoved: previousSessionDirectories.length - retainedSessionDirectories.length,
      turnDirectoriesRemoved: previousTurnDirectories.length - turnDirectories.length,
    };
  });
  return () => {
    const { project, projectRebound, sessionDirectoriesRemoved, turnDirectoriesRemoved } = plan;
    if (plan.ownsSession) self.revokeProjectWork();
    endWaitingShell(self.sessionId, "folder");
    self.turnAdditionalDirectories = plan.turnDirectories;
    if (project) commitProjectContext(self, project, plan.sessionDirectories);
    else self.sessionAdditionalDirectories = plan.sessionDirectories;
    if (project || sessionDirectoriesRemoved > 0 || turnDirectoriesRemoved > 0) {
      self.deps.broadcastPermissionConfigChanged?.();
    }
    return { sessionDirectoriesRemoved, turnDirectoriesRemoved, projectRebound };
  };
}

export function initializeConversation(
  self: ConversationLoop,
  kind: SessionKind = "main",
  project?: SessionProjectContext,
): void {
  if (self.sessionEpoch !== 0 || self.history.length !== 0 || self.sessionStartFiredFor !== null) {
    throw new Error("conversation-loop:initialization-requires-pristine-session");
  }
  applyFreshSessionState(self, kind, project);
  self.sessionSource = "startup";
}

export async function newConversation(
  self: ConversationLoop,
  kind: SessionKind = "main",
  project?: SessionProjectContext,
  lease?: SessionTransitionLease,
): Promise<void> {
    if (lease === undefined) throw new Error("conversation-loop:session-transition-lease-required");
    self.assertSessionTransitionLease(lease);
    const outgoingSessionId = lease.sessionId;
    const leavingStartFiredFor = self.sessionStartFiredFor;
    const leavingSessionMeta = self.sessionMetaForLifecycle();
    if (self.history.length > 0) {
      self.deps.memoryManager.sessions.saveSession(outgoingSessionId, self.history.getMessages()).catch((err: unknown) => {
        log.warn("newConversation saveSession failed: %s", (err as Error).message);
      });
    }
    // Require terminal resource-zero cleanup proof before mutating session identity or scoped state.
    await settleOutgoingSession(self, lease);
    self.deps.closeRationaleSession?.(outgoingSessionId);
    self.deps.permissionManager?.clearUserOwnedSurfaceChoices?.(outgoingSessionId);
    self.deps.skillOverlay?.clear(outgoingSessionId);
    // Clear old session activations before replacing its ID or the runtime entry will be orphaned.
    self.deps.pluginRuntime?.clearSessionActivated?.(outgoingSessionId);
    // Emit after proven cleanup and fallible retirement, immediately before committing the new generation.
    if (leavingStartFiredFor !== null) {
      void self.fireLifecycleEvent(
        "SessionEnd",
        { reason: "new-conversation", sessionMeta: leavingSessionMeta },
        leavingStartFiredFor,
      );
    }
    applyFreshSessionState(self, kind, project);
  }

export async function loadSession(
  self: ConversationLoop,
  sessionId: string,
  lease?: SessionTransitionLease,
  childMetadata?: SessionMetadata,
): Promise<boolean> {
    if (lease === undefined) throw new Error("conversation-loop:session-transition-lease-required");
    self.assertSessionTransitionLease(lease);
    if (self.sessionKind === "subagent") {
      if (childMetadata?.sessionKind !== "subagent" || self.sessionId !== sessionId) return false;
    } else if (childMetadata) return false;
    const outgoingSessionId = lease.sessionId;
    const leavingStartFiredFor = self.sessionStartFiredFor;
    const leavingSessionMeta = self.sessionMetaForLifecycle();
    if (!isValidSessionId(sessionId)) {
      log.warn({ sessionId }, "loadSession rejected unsafe sessionId");
      return false;
    }
    if (self.deps.sessionHeldElsewhere?.(sessionId)) {
      log.warn({ sessionId }, "loadSession refused: session open in another conversation loop");
      return false;
    }
    // Hold the target from this check on: the identity swap below waits on the outgoing session, and another loop checking in that
    // window must already see this one.
    self.sessionLoadTarget = sessionId;
    try {
      return await loadHeldSession(self, sessionId, outgoingSessionId, leavingStartFiredFor, leavingSessionMeta, lease, childMetadata);
    } finally {
      self.sessionLoadTarget = null;
    }
}

async function loadHeldSession(
  self: ConversationLoop,
  sessionId: string,
  outgoingSessionId: string,
  leavingStartFiredFor: string | null,
  leavingSessionMeta: ReturnType<ConversationLoop["sessionMetaForLifecycle"]>,
  lease: SessionTransitionLease,
  childMetadata?: SessionMetadata,
): Promise<boolean> {
    const sessions = self.deps.memoryManager.sessions;
    // Read before anything of the outgoing chat changes: without it the chat would open as another kind, project and model.
    const sessionMeta = childMetadata ?? knownMetadata(sessions.readSessionMetadataStrict(sessionId));
    const source = sessions.largeResumeSource?.(sessionId);
    const messages = source ? [] : childMetadata
      ? await sessions.loadChildForResume(sessionId, childMetadata)
      : sessions.loadSession(sessionId);
    if (!messages) return false;

    if (self.history.length > 0) {
      self.deps.memoryManager.sessions.saveSession(outgoingSessionId, self.history.getMessages()).catch((err: unknown) => {
        log.warn("loadSession saveSession failed: %s", (err as Error).message);
      });
    }

    const normalized = normalizeToolPairInvariant(messages as import("../llm/types.js").GenericMessage[]);
    if (normalized.removedMessages > 0 || normalized.removedToolCalls > 0) {
      // A resumed child cannot authorize discarding earlier tool evidence.
      if (self.sessionKind === "subagent") throw new SessionTranscriptCorruptError("Invalid child tool history");
      log.warn(
        `loadSession: repaired invalid tool history for ${sessionId} (removedMessages=${normalized.removedMessages}, removedToolCalls=${normalized.removedToolCalls})`,
      );
      void self.deps.memoryManager.sessions.saveSession(sessionId, normalized.messages).catch((err: unknown) => {
        log.warn("loadSession repair saveSession failed: %s", (err as Error).message);
      });
    }
    await settleOutgoingSession(self, lease);
    self.deps.closeRationaleSession?.(outgoingSessionId);
    self.deps.permissionManager?.clearUserOwnedSurfaceChoices?.(outgoingSessionId);

    // Clear old session activations before replacing its ID or the runtime entry will be orphaned.
    self.deps.pluginRuntime?.clearSessionActivated?.(outgoingSessionId);
    if (leavingStartFiredFor !== null) {
      void self.fireLifecycleEvent(
        "SessionEnd",
        { reason: "load-session", sessionMeta: leavingSessionMeta },
        leavingStartFiredFor,
      );
    }
    self.replaceSessionIdentity(sessionId);
    self.sessionStartFiredFor = null;
    self.sessionSource = "resume";
    // Rehydrate from the snapshot that authorized this child. The transition to
    // WORKING still checks the current binding under the metadata write lock.
    self.sessionKind = sessionMeta?.sessionKind ?? "main";
    self.sessionToolHelp = self.sessionKind === "main" ? sessionMeta?.toolHelp : undefined;
    self.sessionRoutineId = sessionMeta?.routineId ?? null;
    self.sessionRoutineTitle = sessionMeta?.routineTitle ?? null;
    self.sessionAdditionalDirectories = [];
    // As for a fresh session: the next turn awaits the rebuild and reports a failure.
    await self.restoreConversationRoute(sessionMeta?.chatRoute, sessionMeta?.modelPick).catch(() => undefined);
    self.gitIgnoreVerdicts.clear();
    applyProjectContext(self, sessionMeta?.projectRoot
      ? {
          projectRoot: sessionMeta.projectRoot,
          ...(sessionMeta.projectName ? { projectName: sessionMeta.projectName } : {}),
        }
      : self.deps.getDefaultProject?.());
    if (outgoingSessionId !== sessionId) self.history.clearSessionHistory();
    else {
      // Reloading the same transcript must still check already-sent rows against their original contents.
      self.history.clear();
      self.history.clearUserQuoteEvidence();
    }
    if (source) pendingResume.set(self, { epoch: self.sessionEpoch, source, childMetadata });
    else pendingResume.delete(self);
    self.history.restore(source ? [] : withSummaryBoundary(normalized.messages, {
      compactNum: sessionMeta?.branchedFromCompactNum ?? 0,
      summary: sessionMeta?.summaryPreamble,
      ...(sessionMeta?.branchedAt !== undefined ? { createdAt: sessionMeta.branchedAt } : {}),
    }));
    self.cumulativeUsage = { inputTokens: 0, outputTokens: 0 };
    self.lastRoundProviderInputTokens = 0;
    self.lastReportedSubscriptionContextWindow = null;
    self.lastRoundInputProjection = null;
    self.lastContextInputTokens = latestPersistedContextTokens(normalized.messages);
    self.lastContextInputProjectionTokens = 0;
    self.sessionPluginExpansions = 0;
    self.sessionActivatedPluginIds.clear();
    self.lastTurnScope = null;
    self.extensionToolsHeldBack = sessionMeta?.extensionToolsHeldBack === true;
    self.turnAdditionalDirectories = [];
    self.toolResultClearArmedAbove = 0;
    self.unusableSummary = undefined;
    self.compactionHold = undefined;
    // A resident change while the session was closed (AGENTS.md, locale) still withholds replayed thinking on its first turn.
    self.lastSentSystemPromptSha256 = latestSystemPromptSha256(self.history.getMessages());
    // Use maximum checkpoint number, not filtered array length, to prevent number reuse.
    self.compactNum = sessionMeta?.checkpoints?.reduce(
      (max, c) => Math.max(max, c.compactNum ?? 0),
      0,
    ) ?? 0;
    if (normalized.messages.some(row => row.meta?.compactBoundary)) {
      self.compactNum = Math.max(self.compactNum, sessions.latestSnapshotNumber?.(sessionId) ?? 0);
    }
    self.rebindTracer();
    return true;
  }

type LargeResume = NonNullable<ReturnType<ConversationLoop["deps"]["memoryManager"]["sessions"]["largeResumeSource"]>>;
const pendingResume = new WeakMap<ConversationLoop, { epoch: number; source: LargeResume; childMetadata?: SessionMetadata }>();

/** A display page conveys no model authority. Prepare only after the submitted prompt is admitted. */
export async function prepareLargeResume(self: ConversationLoop, target: string, signal: AbortSignal, callbacks?: TurnCallbacks) {
  const pending = pendingResume.get(self);
  if (!pending || pending.epoch !== self.sessionEpoch) return;
  if (self.sessionId !== target || self.deps.disableSessionPersistence || self.history.length) {
    throw new Error("Large conversation cannot resume in the current session");
  }
  signal.throwIfAborted();
  const check = () => {
    signal.throwIfAborted();
    if (self.sessionEpoch !== pending.epoch || self.sessionId !== target || pendingResume.get(self) !== pending) {
      throw new Error("Conversation changed before resume");
    }
  };
  const report = callbacks?.onResumeProgress;
  report?.({ stage: "reading" });
  const { compactLargeResume, draftLargeResume } = await import("./resume-compaction.js");
  check();
  let planning = false;
  const onPlanning = () => {
    check();
    if (!planning) report?.({ stage: "planning" });
    planning = true;
  };
  const draft = draftLargeResume(self, onPlanning);
  const { messages, replay, count, commit, schedules, recentTurnStarts } = await pending.source(signal, draft.preview);
  check();
  const metadata = pending.childMetadata ?? knownMetadata(self.deps.memoryManager.sessions.readSessionMetadataStrict(target));
  let rows: GenericMessage[];
  if (messages) {
    rows = withSummaryBoundary(messages as GenericMessage[], {
      compactNum: self.compactNum, summary: metadata?.summaryPreamble,
    });
  } else {
    if (metadata?.summaryPreamble) throw new Error("Stored summary has no verifiable transcript boundary");
    rows = await compactLargeResume(
      self, visit => replay(row => visit(row as GenericMessage)), signal, schedules, { count, recentTurnStarts },
      (stage, current, total) => {
        if (stage === "planning") return onPlanning();
        check();
        report?.(current === undefined || total === undefined ? { stage } : { stage, current, total });
      },
      draft,
    );
  }
  check();
  const first = rows[0];
  const content = first?.content;
  const number = first?.meta?.compactNum;
  const open = "<prior-context-summary>";
  const close = "</prior-context-summary>";
  const start = typeof content === "string" ? content.indexOf(open) : -1;
  const summary = typeof content === "string" && start >= 0 && content.indexOf(close) === content.length - close.length
    ? content.slice(start + open.length, -close.length).trim()
    : undefined;
  if (first?.role !== "user" || first.meta?.compactBoundary !== true || !summary
    || !Number.isSafeInteger(number) || number === undefined || number < 0) {
    throw new Error("Missing or unverifiable large conversation summary");
  }
  const validated = normalizeToolPairInvariant(rows);
  if (validated.removedMessages || validated.removedToolCalls) {
    throw new Error("Incomplete tool history after the stored summary");
  }
  const compactNum = Math.max(self.compactNum + 1, number, self.deps.memoryManager.sessions.latestSnapshotNumber(target) + 1);
  const boundary = {
    id: createDlpSafeUuid(), compactNum, triggeredAt: new Date().toISOString(), trigger: "auto-compact" as const,
    ctxUsageAtTrigger: 0, summary, messageCountAtTrigger: count,
  };
  self.history.restore(validated.messages);
  try {
    if (self.history.length !== rows.length) throw new Error("Cannot replay every message after the summary");
    report?.({ stage: "archiving" });
    await commit(self.history.getMessages(), boundary);
  } catch (error) {
    if (self.sessionEpoch === pending.epoch) self.history.clear();
    throw error;
  }
  if (self.sessionEpoch !== pending.epoch) throw new Error("Conversation changed during resume");
  pendingResume.delete(self);
  self.compactNum = compactNum;
  self.lastSentSystemPromptSha256 = latestSystemPromptSha256(self.history.getMessages());
  self.lastContextInputTokens = latestPersistedContextTokens(self.history.getMessages());
  self.cumulativeUsage.inputTokens = estimateMessagesTokens(self.history.getMessages());
  signal.throwIfAborted();
  const notice = first.meta.checkpointMeta;
  if (!messages && notice) {
    callbacks?.onCompactOccurred?.({
      removedMessages: notice.removedMessages, freedTokens: notice.freedTokens,
      estimatedAfter: self.cumulativeUsage.inputTokens, trigger: "auto-compact",
      summary, compactNum, compactStatus: CompressionStatus.SUMMARIZED, summaryCounts: notice.summaryCounts,
    });
  }
  report?.({ stage: "ready" });
}

export async function resetAndResume(
  self: ConversationLoop,
  sessionId: string,
  lease?: SessionTransitionLease,
): Promise<{
    ok: boolean;
    compacted: boolean;
    compactedAt: string | null;
    removedMessageCount: number;
  }> {
    const loaded = await loadSession(self, sessionId, lease);
    if (!loaded) {
      return { ok: false, compacted: false, compactedAt: null, removedMessageCount: 0 };
    }

    // Defer resume compaction until the next turn can measure its live prompt and tool scope.
    self.cumulativeUsage = {
      inputTokens: estimateMessagesTokens(self.history.getMessages()),
      outputTokens: 0,
    };
    self.lastRoundProviderInputTokens = 0;
    self.lastReportedSubscriptionContextWindow = null;
    self.lastRoundInputProjection = null;
    self.rateLimitRecoveryAttempted = false;

    return {
      ok: true,
      compacted: false,
      compactedAt: null,
      removedMessageCount: 0,
    };
  }

export async function startRoutineConversation(
  self: ConversationLoop,
  routineId: string,
  routineTitle: string,
  routineFiredAt?: string,
  lease?: SessionTransitionLease,
): Promise<string> {
    const project = currentProjectContext(self);
    await newConversation(self, "routine", project, lease);
    self.sessionRoutineId = routineId;
    self.sessionRoutineTitle = routineTitle;
    await self.deps.memoryManager.sessions.saveSession(self.sessionId, []);
    await self.deps.memoryManager.sessions.saveSessionMetadata(self.sessionId, {
      sessionKind: "routine",
      routineId,
      routineTitle,
      ...(routineFiredAt ? { routineFiredAt } : {}),
      ...project,
    });
    return self.sessionId;
  }

/** Keep the conversation's route with its session, so a reopened conversation stays on its model. */
export async function saveConversationRoute(
  self: ConversationLoop, chatRoute: ChatRouteRef | undefined, modelPick: ModelPick | undefined,
): Promise<void> {
  if (self.deps.disableSessionPersistence) return;
  const { sessions } = self.deps.memoryManager;
  const { sessionId, sessionKind, sessionToolHelp } = self;
  // As when a chat starts: the default directory is no project of its own.
  const project = self.sessionProjectIsDefault ? undefined : currentProjectContext(self);
  await sessions.updateSessionMetadata(sessionId, (current) => ({
    ...(current ?? { sessionKind, ...project }),
    ...(!current?.toolHelp && sessionToolHelp ? { toolHelp: sessionToolHelp } : {}),
    chatRoute, modelPick,
  }), { projectRoot: project?.projectRoot });
}

export async function branchFromCheckpoint(self: ConversationLoop, compactNum: number): Promise<{
    newSessionId: string;
    lastMessageRole: GenericMessage["role"] | null;
    shouldAutoContinue: boolean;
  }> {
    const metadata = knownMetadata(self.deps.memoryManager.sessions.readSessionMetadataStrict(self.sessionId));
    const target = metadata?.checkpoints?.find((c) => c.compactNum === compactNum);
    if (!target) throw new Error(`Checkpoint #${compactNum} not found in session ${self.sessionId}`);

    // Branch from the pre-compact snapshot; main session files already contain rewritten post-compact history.
    const snapshotMessages = self.deps.memoryManager.sessions.loadCheckpointSnapshot(self.sessionId, compactNum);
    if (!snapshotMessages) {
      throw new Error(
        `branchFromCheckpoint: no snapshot found for checkpoint #${compactNum} in session ${self.sessionId}. ` +
        `Snapshots are only available for checkpoints created after this feature was introduced.`,
      );
    }
    if (snapshotMessages.length < target.messageCountAtTrigger) {
      throw new Error(
        `branchFromCheckpoint: snapshot length ${snapshotMessages.length} < checkpoint messageCountAtTrigger ${target.messageCountAtTrigger} for session ${self.sessionId}`,
      );
    }

    const newSessionId = createDlpSafeUuid();
    const sliced = (snapshotMessages as import("../llm/types.js").GenericMessage[]).slice(0, target.messageCountAtTrigger);

    // Repair pairs after snapshot loading skips malformed rows and can leave orphan calls or results.
    const { messages: repaired, removedMessages, removedToolCalls } = normalizeToolPairInvariant(sliced);
    if (removedMessages > 0 || removedToolCalls > 0) {
      log.warn(
        `branchFromCheckpoint: repaired ${removedMessages} messages + ${removedToolCalls} tool calls from snapshot (session ${self.sessionId} compact #${compactNum})`,
      );
    }

    const rehydrated = self.deps.memoryManager.sessions.rehydrateToolResultArtifacts(self.sessionId, repaired) as GenericMessage[];
    const forkMessages = target.summary
      ? withSummaryBoundary(rehydrated, {
          compactNum,
          summary: target.summary,
          trigger: target.trigger,
          createdAt: target.triggeredAt,
        })
      : rehydrated;
    await self.deps.memoryManager.sessions.saveSession(newSessionId, forkMessages);

    await self.deps.memoryManager.sessions.saveSessionMetadata(newSessionId, {
      sessionKind: self.sessionKind,
      ...(self.sessionToolHelp ? { toolHelp: self.sessionToolHelp } : {}),
      ...(self.sessionRoutineId ? { routineId: self.sessionRoutineId } : {}),
      ...(self.sessionRoutineTitle ? { routineTitle: self.sessionRoutineTitle } : {}),
      ...currentProjectContext(self),
      ...(self.conversationRoute ? { chatRoute: self.conversationRoute } : {}),
      ...(self.modelPick ? { modelPick: self.modelPick } : {}),
      parentSessionId: self.sessionId,
      ...(target.summary ? { summaryPreamble: target.summary } : {}),
      branchedFromCompactNum: compactNum,
      branchedAt: new Date().toISOString(),
    });

    // Transcript content decides fork resumability; an inserted summary row does not.
    const lastMessageRole = rehydrated[rehydrated.length - 1]?.role ?? null;
    const shouldAutoContinue = lastMessageRole === "user";

    log.info(`branchFromCheckpoint: new session ${newSessionId} from ${self.sessionId} @ compact #${compactNum}`);
    return { newSessionId, lastMessageRole, shouldAutoContinue };
  }

function latestPersistedContextTokens(messages: GenericMessage[]): number {
  let latestTurnSummaryTokens = 0;
  let latestTurnSummaryCreatedAt = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const contextTokensAfter = messages[i]?.meta?.checkpointMeta?.contextTokensAfter;
    if (
      typeof contextTokensAfter === "number" &&
      Number.isFinite(contextTokensAfter) &&
      contextTokensAfter > 0
    ) {
      const compactedAt = messages[i]?.meta?.createdAt;
      if (
        latestTurnSummaryTokens > 0 &&
        typeof compactedAt === "number" &&
        Number.isFinite(compactedAt) &&
        latestTurnSummaryCreatedAt > compactedAt
      ) {
        return latestTurnSummaryTokens;
      }
      return Math.floor(contextTokensAfter);
    }
    const tokensIn = messages[i]?.meta?.turnSummary?.tokensIn;
    if (typeof tokensIn === "number" && Number.isFinite(tokensIn) && tokensIn > 0) {
      latestTurnSummaryTokens = Math.floor(tokensIn);
      const createdAt = messages[i]?.meta?.createdAt;
      latestTurnSummaryCreatedAt =
        typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : 0;
    }
  }
  return latestTurnSummaryTokens;
}
