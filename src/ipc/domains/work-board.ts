import { sameSurface, type SurfaceRef } from "../../permissions/approval-surface-registry.js";
import { surfaceForContents } from "../../main/approval-surfaces.js";
import { logPermissionEvent } from "../../lib/permission-log.js";
import { exactRecord, parseDecidePlanInput, parseDecideStageInput, isStageAttempt, parseJoinBinding, parseTemplateRunTuple, PLAN_HASH_PATTERN, RUN_ID_PATTERN } from "../../work-board/work-decision-input.js";
import { maskWorkflowText, withoutWorkflowProjection } from "../../work-board/workflow/run-read-projection.js";
import { isStageId, isTemplateId, WorkflowTemplateError } from "../../work-board/template-graph.js";
import type { RunAuthoritySource } from "../../shared/workflow-template-types.js";
import { registerWorkflowTemplateHandlers } from "../workflow-template-handlers.js";
// Work-board mutations use the store's lifecycle; execution and reports require their separately wired services.
import { ipcMain, shell, type IpcMainInvokeEvent, type WebContents, type WebFrameMain } from "electron";
import { validateHostRendererSender, UNAUTHORIZED_FRAME, auditUnauthorized, admitHostRendererSender } from "../gated.js";
import { broadcastToAppWindows } from "../window-fanout.js";
import type { IpcDeps } from "../types.js";
import type {
  WorkBoardBriefingKind,
  WorkBoardBriefingResult,
  WorkBoardCancelIpcResult,
  TemplateRunRequest,
  WorkBoardSteerIpcResult,
  WorkItemRunResult,
  WorkBoardRunFailure,
  StageGateDecideIpcResult,
  StageJoinDecideIpcResult,
  StageRetryIpcResult,
  StageOutputRetryIpcResult,
  WorkPlanDecideIpcResult,
} from "../../shared/work-board-types.js";
import { MAX_PLAN_NOTE_LENGTH, workBoardOriginSessionId } from "../../shared/work-board-types.js";
import { workBoardDecisionChannel, workBoardDecisionKey, type WorkBoardDecisionChannel } from "../../shared/work-board-decision-intent.js";
import { securitySettingsGestures, type SecuritySettingsDecision, type SecuritySettingsGestureProof } from "../security-settings-gesture.js";
import { deliverWorkBoardFailure, setWorkBoardProjectScope, workBoardProjectAllows } from "../work-board-project-scope.js";
import { parseFileMentionReferences } from "../../shared/file-mention-reference.js";
import { sanitizeOutgoingInput } from "../handlers/chat.js";
import { PARENT_DIRECTIVE_MAX_CHARS } from "../../engine/parent-directive.js";
import { errorMessage } from "../../shared/error-message.js";
import { createLogger } from "../../lib/logger.js";
import { WorkBoardWriteRefusal } from "../../main/storage/rewrite-keeping-bytes.js";
import { WORK_APPROVALS, WORK_BOARD } from "../../shared/ipc-channels.js";
import { createDirStorage, workBoardStorageRoot } from "../../work-board/storage.js";
import { readRunTranscript } from "../../work-board/run-transcript.js";
import type {
  WorkItemCreateInput,
  WorkItemUpdateInput,
  WorkItemListFilter,
  WorkItemStatusStored,
  WorkItemChangedEventPayload,
  WorkItemGetResult,
  WorkItemResolved,
} from "../../main/work-board-store.js";
import { resolveAuthorizedWorkspaceProject } from "../../main/project-root-authorization.js";
import { nativeProjectRootEquals } from "../../shared/project-identity.js";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { captureShellWorkingDirectoryIdentity, matchesShellWorkingDirectoryIdentity, sameShellWorkingDirectoryIdentity } from "../../permissions/shell-working-directory-identity.js";
import { isLocalityFailure, windowsSharePath, withLocalityDecision } from "../../shared/local-path-io.js";
import { isWorkloadBrokerActive } from "../../workload/runtime.js";

const log = createLogger("work-board-ipc");
const NO_STORE = { ok: false, error: "no-store" as const };
const NO_ENGINE = { ok: false, error: "no-engine" as const };
const NO_REPORTER = { ok: false, error: "no-reporter" as const };
const UNAUTHORIZED_PROJECT_ROOT = "__ave_unauthorized_project_root__";
const PROJECT_NOT_ALLOWED_REASON = "project root is not authorized";

function normalizeProjectListFilter(filter?: WorkItemListFilter): WorkItemListFilter {
  const resolved = resolveAuthorizedWorkspaceProject(filter?.projectRoot);
  if (!resolved.authorized || !resolved.project) {
    return {
      ...filter,
      projectRoot: UNAUTHORIZED_PROJECT_ROOT,
      includeUnscoped: false,
    };
  }
  return {
    ...filter,
    projectRoot: resolved.project.projectRoot,
    includeUnscoped: resolved.project.isDefault === true,
  };
}

function normalizeCreateInputProject(input: WorkItemCreateInput):
  | { ok: true; input: WorkItemCreateInput }
  | { ok: false; result: { status: "invalid"; reason: string } } {
  const resolved = resolveAuthorizedWorkspaceProject(input?.projectRoot, input?.projectName);
  if (!resolved.authorized || !resolved.project) {
    return { ok: false, result: { status: "invalid", reason: PROJECT_NOT_ALLOWED_REASON } };
  }
  return {
    ok: true,
    input: {
      ...input,
      projectRoot: resolved.project.projectRoot,
      projectName: resolved.project.projectName,
    },
  };
}

async function shareDirectoryIdentity(path: string) {
  try {
    const resolved = await realpath(path);
    const physical = await stat(resolved, { bigint: true });
    const requested = await stat(path, { bigint: true });
    if (!physical.isDirectory() || !requested.isDirectory() || physical.ino === 0n
      || physical.dev !== requested.dev || physical.ino !== requested.ino || await realpath(path) !== resolved) return undefined;
    return { realpath: resolved, dev: physical.dev, ino: physical.ino };
  } catch {
    return undefined;
  }
}

function createAndRunProjectMatches(root: string, inputRoot: string, launchRoot: string): boolean | Promise<boolean> {
  // The broker binds a guest path. Host filesystem evidence applies only to host projects.
  if (isWorkloadBrokerActive()) {
    const windows = process.platform === "win32";
    return nativeProjectRootEquals(inputRoot, root, windows) && nativeProjectRootEquals(launchRoot, root, windows);
  }
  if (!isAbsolute(root) || !isAbsolute(inputRoot) || !isAbsolute(launchRoot)) return false;
  try {
    const match = withLocalityDecision(() => {
      const share = process.platform === "win32" ? windowsSharePath(root) : undefined;
      if (share !== undefined) {
        const inputShare = windowsSharePath(inputRoot);
        const launchShare = windowsSharePath(launchRoot);
        // Only the authorized share root may be probed during project binding.
        if (inputShare === undefined || launchShare === undefined
          || !nativeProjectRootEquals(inputShare, share, true) || !nativeProjectRootEquals(launchShare, share, true)) return false;
        return { share, inputShare, launchShare };
      }
      const identity = captureShellWorkingDirectoryIdentity(root);
      return identity !== undefined &&
        matchesShellWorkingDirectoryIdentity(inputRoot, identity) &&
        matchesShellWorkingDirectoryIdentity(launchRoot, identity);
    });
    if (typeof match === "boolean") return match;
    return (async () => {
      const identity = await shareDirectoryIdentity(match.share);
      const inputIdentity = await shareDirectoryIdentity(match.inputShare);
      const launchIdentity = await shareDirectoryIdentity(match.launchShare);
      return identity !== undefined && inputIdentity !== undefined && launchIdentity !== undefined
        && sameShellWorkingDirectoryIdentity(inputIdentity, identity) && sameShellWorkingDirectoryIdentity(launchIdentity, identity);
    })();
  } catch (error) {
    if (isLocalityFailure(error)) return false;
    throw error;
  }
}

function isAuthorizedStoredWorkItem(item: WorkItemResolved): boolean {
  if (!item.projectRoot) return true;
  const resolved = resolveAuthorizedWorkspaceProject(item.projectRoot, item.projectName);
  return resolved.authorized && resolved.project !== null;
}

// A row that does not validate is checked as a stored item is, by its project; one whose project is not text names none that can be checked.
function isAuthorizedInvalidRow(row: unknown): boolean {
  if (typeof row !== "object" || row === null) return true;
  const { projectRoot, projectName } = row as { projectRoot?: unknown; projectName?: unknown };
  if (projectRoot === undefined || projectRoot === "") return true;
  if (typeof projectRoot !== "string") return false;
  const resolved = resolveAuthorizedWorkspaceProject(projectRoot, typeof projectName === "string" ? projectName : undefined);
  return resolved.authorized && resolved.project !== null;
}

// The project an unreadable run record's own start names, never the row id it holds: the card's root for Create and run (none:
// unscoped), the approved scope of its schedule attachment. Undefined when that cannot be read.
async function runRecordOwner(entry: unknown, attachments: IpcDeps["workflowTemplateStore"]): Promise<{ projectRoot?: string } | undefined> {
  const source = typeof entry === "object" && entry !== null ? (entry as { runStartedBy?: unknown }).runStartedBy : undefined;
  if (typeof source !== "object" || source === null) return undefined;
  const { kind, projectRoot, attachmentId } = source as { kind?: unknown; projectRoot?: unknown; attachmentId?: unknown };
  if (kind === "local-create-and-run" || kind === "tailnet-create-and-run") return projectRoot === undefined ? {} : typeof projectRoot === "string" && projectRoot !== "" ? { projectRoot } : undefined;
  if (kind !== "schedule-attachment" || typeof attachmentId !== "string" || !attachments) return undefined;
  const scope = (await attachments.getAttachment(attachmentId).catch(() => null))?.approvedScope;
  return scope?.kind === "all" ? {} : scope?.kind === "project" ? { projectRoot: scope.projectRoot } : undefined;
}

// A run record that does not read is checked by the project its own start names and by every board row that names its run or could be
// the row it names.
async function runRecordVerdict(entry: unknown, rows: readonly unknown[], attachments: IpcDeps["workflowTemplateStore"]): Promise<boolean | "work-board-run-owner-unknown"> {
  const owner = await runRecordOwner(entry, attachments);
  if (owner === undefined) return "work-board-run-owner-unknown";
  return isAuthorizedInvalidRow(owner) && isAuthorizedInvalidRow(entry) && rows.every(isAuthorizedInvalidRow);
}

const hasExactly =(value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

// `{ [key]: { position, hash } }` exactly, with a safe non-negative position and a sha-256 hash; anything else names no entry.
function entryTarget(target: unknown, key: "invalidRow" | "runRecord"): { position: number; hash: string } | undefined {
  if (!hasExactly(target, [key])) return undefined;
  const entry = target[key];
  if (!hasExactly(entry, ["position", "hash"])) return undefined;
  const { position, hash } = entry;
  return typeof position === "number" && Number.isSafeInteger(position) && position >= 0 && typeof hash === "string" && PLAN_HASH_PATTERN.test(hash) ? { position, hash } : undefined;
}

export function registerWorkBoardHandlers(deps: IpcDeps): void {
  const { workBoardStore, workBoardEngine, workBoardReport } = deps;
  const handle = (channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      try { return await listener(event, ...args); }
      catch (error) {
        // A refusal reaches the renderer as its code; any other failure is thrown on.
        const code = error instanceof WorkBoardWriteRefusal ? error.code
          : error instanceof WorkflowTemplateError && error.code === "invalid-template-run" ? error.code : undefined;
        if (code === undefined) throw error;
        if (channel === WORK_BOARD.decidePlan || channel === WORK_BOARD.decideStage || channel === WORK_BOARD.decideJoin || channel === WORK_BOARD.openJoin || channel === WORK_BOARD.retryStage || channel === WORK_BOARD.retryOutput) {
          return { ok: false, reason: code };
        }
        if (channel === WORK_BOARD.list || channel === WORK_BOARD.get || channel === WORK_BOARD.steerRun || channel === WORK_BOARD.cancelRun) {
          return { ok: false, error: code };
        }
        return { status: channel === WORK_BOARD.run ? "error" : "invalid", itemId: args[0], reason: code };
      }
    });
  };

  const isBoardOwnerFrame = (event: IpcMainInvokeEvent): boolean => {
    const sender = event.sender;
    if (!sender || sender.isDestroyed() || event.senderFrame !== sender.mainFrame) return false;
    const windows = deps.getAppWindows?.() ?? [deps.getMainWindow()];
    return windows.some((window) => window && !window.isDestroyed() && window.webContents === sender);
  };

  const decisionTokens = new WeakMap<WebContents, { frame: WebFrameMain; token: string; proof: SecuritySettingsGestureProof; surface: SurfaceRef }>();
  handle(WORK_BOARD.captureDecisionIntent, (e, token: unknown, key: unknown) => {
    if (!validateHostRendererSender(e) || !isBoardOwnerFrame(e)) {
      auditUnauthorized(WORK_BOARD.captureDecisionIntent);
      return false;
    }
    const channel = workBoardDecisionChannel(key);
    if (!channel || typeof token !== "string" || !/^[0-9a-f-]{36}$/u.test(token)) return false;
    const proof = securitySettingsGestures.consume(e.sender, { channel, payload: key });
    const surface = surfaceForContents(e.sender);
    if (!proof || !surface) return false;
    decisionTokens.set(e.sender, { frame: e.sender.mainFrame, token, proof, surface });
    return true;
  });

  function spendDecisionIntent(
    e: IpcMainInvokeEvent, channel: WorkBoardDecisionChannel, id: unknown, input: unknown, token: unknown,
    onProof?: (proof: SecuritySettingsDecision) => void,
  ): boolean {
    const captured = decisionTokens.get(e.sender);
    if (!captured || captured.token !== token) return false;
    decisionTokens.delete(e.sender);
    if (captured.frame !== e.senderFrame || !sameSurface(surfaceForContents(e.sender), captured.surface)) return false;
    const decision = { surface: e.sender, proof: captured.proof };
    const operation = { channel, payload: workBoardDecisionKey(channel, id, input) };
    if (!onProof) return securitySettingsGestures.redeem(decision, operation) !== null;
    const proof = securitySettingsGestures.attest(decision, operation);
    if (!proof) return false;
    onProof(proof);
    return true;
  }

  registerWorkflowTemplateHandlers(deps, isBoardOwnerFrame, spendDecisionIntent);

  const reconcileProjectApprovals = () => deps.approvalGate?.reconcileWorkBoardProjectApprovals();
  handle(WORK_BOARD.setProjectScope, (e, root: unknown) => {
    if (!validateHostRendererSender(e) || !isBoardOwnerFrame(e)) {
      auditUnauthorized(WORK_BOARD.setProjectScope);
      return false;
    }
    const scoped = setWorkBoardProjectScope(e.sender, root, reconcileProjectApprovals);
    reconcileProjectApprovals();
    return scoped;
  });

  // The user's delete removes the task's own stage records too; the sidebar would otherwise keep rows that open nothing.
  // Best-effort: a failure, thrown or rejected, keeps the sessions, is logged, and never changes the delete's result.
  const deleteStageSessions = async (itemId: number): Promise<void> => {
    const remove = async () => {
      const runner = deps.getSubAgentRunner?.();
      if (runner) await runner.deleteWorkBoardItemSessions(itemId);
    };
    await remove().catch((error: unknown) => {
      log.warn({ err: error }, "Stage sessions of a deleted work item were kept");
    });
  };

  const broadcastItemChanged = (
    itemId: number | undefined,
    change: WorkItemChangedEventPayload["change"],
  ): void => {
    const payload: WorkItemChangedEventPayload = {
      ...(itemId === undefined ? {} : { itemId }),
      change,
      changedAt: new Date().toISOString(),
    };
    broadcastToAppWindows(deps, WORK_BOARD.itemChanged, payload);
  };

  /** What the board shows of a template run comes from the host (the run file and the scheduler), never from the row. */
  const withTemplateRuns = async (items: readonly WorkItemResolved[], detail?: { runId?: string }): Promise<WorkItemResolved[]> => {
    if (workBoardEngine) return workBoardEngine.projectTemplateRuns(items, detail, "local-desktop");
    return items.map(withoutWorkflowProjection);
  };

  const loadAuthorizedItem = async (id: number): Promise<WorkItemGetResult> => {
    if (!workBoardStore) return { status: "not_found", itemId: id };
    const result = await workBoardStore.get(id);
    if (result.status !== "found") return result;
    if (result.item.remoteProvisional || !isAuthorizedStoredWorkItem(result.item)) return { status: "not_found", itemId: id };
    return result;
  };

  const canReadItem = (event: IpcMainInvokeEvent, item: WorkItemResolved) =>
    isBoardOwnerFrame(event) && workBoardProjectAllows(event.sender, item.projectRoot);

  const itemNavigation = (item: WorkItemResolved): WorkItemResolved => {
    const { id, status, status_resolved, projectRoot, projectName, priority, created_at, updated_at, runStatus } = item;
    return { id, title: maskWorkflowText(item.title), status, status_resolved, projectRoot, projectName, priority, created_at, updated_at, runStatus };
  };

  handle(WORK_BOARD.list, async (e, filter?: WorkItemListFilter) => {
    if (!admitHostRendererSender(e, WORK_BOARD.list)) return UNAUTHORIZED_FRAME;
    if (!workBoardStore) return NO_STORE;
    if (filter !== undefined && !exactRecord(filter, ["status", "priority", "due_before", "projectRoot", "includeUnscoped", "limit"])) return { ok: false, error: "invalid-input" };
    const listed = await workBoardStore.list(normalizeProjectListFilter(filter));
    if (listed.status !== "ok") return listed;
    const authorized = listed.items.filter(isAuthorizedStoredWorkItem);
    const byId = new Map((await withTemplateRuns(authorized.filter(item => canReadItem(e, item)))).map(item => [item.id, item]));
    return { ...listed, items: authorized.map(item => canReadItem(e, item) ? byId.get(item.id) ?? itemNavigation(item) : itemNavigation(item)) };
  });

  handle(WORK_BOARD.get, async (e, id: number, runId?: unknown) => {
    if (!admitHostRendererSender(e, WORK_BOARD.get)) return UNAUTHORIZED_FRAME;
    if (!workBoardStore) return NO_STORE;
    if (runId !== undefined && (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId))) return { ok: false, error: "invalid-input" };
    const result = await loadAuthorizedItem(id);
    if (result.status !== "found") return result;
    if (!canReadItem(e, result.item)) return { status: "not_found", itemId: id };
    const [item] = await withTemplateRuns([result.item], { runId });
    if (runId !== undefined && item.workflowRun?.runId !== runId) return { status: "not_found", itemId: id };
    const parentSessionId = item.templateId === undefined ? item.runSessionId : undefined;
    const runner = parentSessionId ? deps.getSubAgentRunner?.() : undefined;
    // A persisted child is an association only under the exact board run session that hosted it.
    if (parentSessionId && runner?.isPersistedSpawnOfOrigin(workBoardOriginSessionId(id), parentSessionId)) {
      item.delegatedSessions = runner.listPersistedSpawnsForOrigin(parentSessionId).map(({ childSessionId, title }) =>
        ({ parentSessionId, childSessionId, title: maskWorkflowText(title) }));
    }
    return canReadItem(e, result.item) ? { ...result, item } : { status: "not_found", itemId: id };
  });

  const sendRunFailure = (event: WorkBoardRunFailure, root: string | undefined) =>
    deliverWorkBoardFailure(deps.getAppWindows?.() ?? [deps.getMainWindow()], event, root);

  async function executeRun(
    engine: NonNullable<IpcDeps["workBoardEngine"]>, id: number, sender: WebContents, root: string | undefined,
    agentName?: string, templateSource?: RunAuthoritySource,
  ): Promise<WorkItemRunResult> {
    broadcastToAppWindows(deps, WORK_BOARD.runStarted, {
      itemId: id,
      at: new Date().toISOString(),
    });
    try {
      const result: WorkItemRunResult = await engine.runItem(
        id,
        { ...(agentName ? { agentName } : {}), ...(templateSource ? { templateSource } : {}), approvalSurface: surfaceForContents(sender) },
      );
      broadcastToAppWindows(deps, WORK_BOARD.runFinished, {
        itemId: id,
        status: result.status,
        at: new Date().toISOString(),
      });
      if (templateSource && (result.status === "error" || result.status === "not_found" || result.status === "already_running" || result.status === "denied")) {
        sendRunFailure({ itemId: id, reason: result.reasonCode ?? "workflow-start-failed", at: new Date().toISOString() }, root);
      }
      return result;
    } catch (err) {
      const code = err instanceof WorkBoardWriteRefusal ? err.code : undefined;
      const reason = code ?? errorMessage(err);
      sendRunFailure({ itemId: id, reason, at: new Date().toISOString() }, root);
      // Convert engine failures to its stable error envelope; do not throw across IPC.
      return { status: "error", reason, ...(code === undefined ? {} : { reasonCode: code }) } satisfies WorkItemRunResult;
    }
  }

  handle(WORK_BOARD.add, async (e, input: WorkItemCreateInput, launch?: unknown, intent?: unknown, skillOwnerInput?: unknown) => {
    if (!admitHostRendererSender(e, WORK_BOARD.add)) return UNAUTHORIZED_FRAME;
    if (!workBoardStore) return NO_STORE;
    const inputRoot = input?.projectRoot;
    if (launch !== undefined && inputRoot !== undefined && typeof inputRoot !== "string") {
      return { status: "invalid", reason: "invalid-input" };
    }
    let tuple: ReturnType<typeof parseTemplateRunTuple> = null;
    if (launch !== undefined) {
      if (!isBoardOwnerFrame(e)) {
        auditUnauthorized(WORK_BOARD.add);
        return UNAUTHORIZED_FRAME;
      }
      tuple = parseTemplateRunTuple(launch);
      if (!tuple || tuple.pin.templateId !== input.templateId || tuple.projectRoot === undefined) {
        return { status: "invalid", reason: "invalid-input" };
      }
      if (!spendDecisionIntent(e, WORK_BOARD.add, input, launch, intent)) return { status: "invalid", reason: "user-gesture-required" };
    }
    const normalized = normalizeCreateInputProject(input);
    if (!normalized.ok) return normalized.result;
    let source: RunAuthoritySource | undefined;
    if (tuple?.projectRoot !== undefined) {
      const root = normalized.input.projectRoot;
      if (root === undefined) return { status: "invalid", reason: "invalid-input" };
      const match = createAndRunProjectMatches(root, inputRoot ?? root, tuple.projectRoot);
      if (!(typeof match === "boolean" ? match : await match)) {
        return { status: "invalid", reason: "invalid-input" };
      }
      if (typeof match !== "boolean") {
        // The share lookup yields to changes in the authorized project registry.
        const current = resolveAuthorizedWorkspaceProject(inputRoot);
        if (isWorkloadBrokerActive() || !current.authorized || current.project?.projectRoot !== root) {
          return { status: "invalid", reason: PROJECT_NOT_ALLOWED_REASON };
        }
      }
      if (!workBoardEngine) return NO_ENGINE;
      source = { kind: "local-create-and-run", pin: tuple.pin, projectRoot: normalized.input.projectRoot };
    }
    const skillMemory = skillOwnerInput === true ? deps.conversationLoop.deps?.skillMemory : undefined;
    const verifiedDetail = skillMemory && typeof input.detail === "string" && isBoardOwnerFrame(e)
      && (source !== undefined || securitySettingsGestures.consume(e.sender, { channel: WORK_BOARD.add, payload: input }) !== null);
    // A create never shows the renderer a raw failure.
    const result = await workBoardStore.create(normalized.input).catch((error: unknown) => {
      log.warn("[work-board] an item was not created: %s", errorMessage(error));
      return { status: "invalid" as const, reason: error instanceof WorkBoardWriteRefusal ? error.code : "work-board-write-failed" };
    });
    if (result.status === "created") {
      broadcastItemChanged(result.itemId, "created");
      if (verifiedDetail && result.item.detail === input.detail) await skillMemory.recordWorkBoardOwnerInput(result.item);
      if (source && workBoardEngine) {
        const root = result.item.projectRoot;
        void executeRun(workBoardEngine, result.itemId, e.sender, root, undefined, source).catch((error: unknown) => log.warn("Workflow start could not be reported: %s", errorMessage(error)));
      }
    }
    return result;
  });

  handle(WORK_BOARD.update, async (e, id: number, patch: WorkItemUpdateInput) => {
    if (!admitHostRendererSender(e, WORK_BOARD.update)) return UNAUTHORIZED_FRAME;
    if (!workBoardStore) return NO_STORE;
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return existing;
    const result = await workBoardStore.update(id, patch);
    if (result.status !== "updated") return result;
    broadcastItemChanged(result.itemId, "updated");
    return canReadItem(e, result.item) ? result : { ...result, item: itemNavigation(result.item) };
  });

  handle(WORK_BOARD.transition, async (e, id: number, to: WorkItemStatusStored, expectedRevision?: string) => {
    if (!admitHostRendererSender(e, WORK_BOARD.transition)) return UNAUTHORIZED_FRAME;
    if (!workBoardStore) return NO_STORE;
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return existing;
    if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
      return { status: "invalid", itemId: id, reason: "work-item-changed" };
    }
    const result = await workBoardStore.transition(id, to, "transitioned", expectedRevision);
    if (result.status !== "transitioned") return result;
    broadcastItemChanged(result.itemId, "transitioned");
    return canReadItem(e, result.item) ? result : { ...result, item: itemNavigation(result.item) };
  });

  handle(WORK_BOARD.complete, async (e, id: number, expectedRevision?: string) => {
    if (!admitHostRendererSender(e, WORK_BOARD.complete)) return UNAUTHORIZED_FRAME;
    if (!workBoardStore) return NO_STORE;
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return existing;
    if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
      return { status: "invalid", itemId: id, reason: "work-item-changed" };
    }
    const result = await workBoardStore.complete(id, expectedRevision);
    if (result.status !== "completed") return result;
    broadcastItemChanged(result.itemId, "completed");
    return canReadItem(e, result.item) ? result : { ...result, item: itemNavigation(result.item) };
  });

  handle(WORK_BOARD.reopen, async (e, id: number, expectedRevision?: string) => {
    if (!admitHostRendererSender(e, WORK_BOARD.reopen)) return UNAUTHORIZED_FRAME;
    if (!workBoardStore) return NO_STORE;
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return existing;
    if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
      return { status: "invalid", itemId: id, reason: "work-item-changed" };
    }
    const result = await workBoardStore.reopen(id, expectedRevision);
    if (result.status !== "reopened") return result;
    broadcastItemChanged(result.itemId, "reopened");
    return canReadItem(e, result.item) ? result : { ...result, item: itemNavigation(result.item) };
  });

  handle(WORK_BOARD.remove, async (e, id: number | null, target?: unknown) => {
    if (!admitHostRendererSender(e, WORK_BOARD.remove)) return UNAUTHORIZED_FRAME;
    if (!workBoardStore) return NO_STORE;
    // An invalid card's delete or an unreadable run record's discard: by the entry's place and content in its file, never by an id or
    // through a listed item.
    if (id === null || hasExactly(target, ["invalidRow"]) || hasExactly(target, ["runRecord"])) {
      if (id !== null) return { ok: false, error: "invalid-input" };
      const row = entryTarget(target, "invalidRow");
      const runRecord = entryTarget(target, "runRecord");
      const result = row ? await workBoardStore.removeUnreadable(row, isAuthorizedInvalidRow)
        : runRecord ? await workBoardStore.discardUnreadableRun(runRecord, (entry, rows) => runRecordVerdict(entry, rows, deps.workflowTemplateStore))
        : undefined;
      if (result === undefined) return { ok: false, error: "invalid-input" };
      if (result.status === "deleted") {
        // An invalid row's id is file content: a listed twin may carry it, and that task's stages are not this row's to delete.
        // A run-record discard names no task (no itemId).
        if (row && result.itemId !== undefined && (await workBoardStore.get(result.itemId)).status === "not_found") {
          await deleteStageSessions(result.itemId);
        }
        broadcastItemChanged(result.itemId, "removed");
      }
      return result;
    }
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return existing;
    // A listed row's delete: only the row as its card showed it, so the run it names is the one the user saw.
    const revision = hasExactly(target, ["revision"]) ? target.revision : undefined;
    if (typeof revision !== "string" || !PLAN_HASH_PATTERN.test(revision)) return { status: "invalid", itemId: id, reason: "work-item-changed" };
    const result = await workBoardStore.remove(id, revision);
    if (result.status === "deleted") {
      await deleteStageSessions(result.itemId);
      broadcastItemChanged(result.itemId, "removed");
    }
    return result;
  });

  // The user's clear of a row shown template-run-not-found: only the row as its card showed it, naming that run.
  handle(WORK_BOARD.clearRun, async (e, id: number, target?: unknown) => {
    if (!admitHostRendererSender(e, WORK_BOARD.clearRun)) return UNAUTHORIZED_FRAME;
    if (!workBoardEngine) return NO_ENGINE;
    if (!workBoardStore) return NO_STORE;
    if (!Number.isSafeInteger(id) || !hasExactly(target, ["revision", "runId"])) return { ok: false, error: "invalid-input" };
    const { revision, runId } = target;
    if (typeof revision !== "string" || !PLAN_HASH_PATTERN.test(revision) || typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) return { ok: false, error: "invalid-input" };
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return existing;
    const result = await workBoardEngine.clearMissingRun(id, { revision, runId });
    if (result.status !== "updated") return result;
    broadcastItemChanged(result.itemId, "updated");
    return canReadItem(e, result.item) ? result : { ...result, item: itemNavigation(result.item) };
  });

  // Run returns a terminal result while progress events update the renderer.
  handle(WORK_BOARD.run, async (e, id: number, opts?: { agentName?: string; template?: TemplateRunRequest }, intent?: unknown) => {
    if (!admitHostRendererSender(e, WORK_BOARD.run)) return UNAUTHORIZED_FRAME;
    if (!workBoardEngine) return NO_ENGINE;
    if (!workBoardStore) return { status: "error", reason: "no-store" } satisfies WorkItemRunResult;
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return { status: "not_found" } satisfies WorkItemRunResult;
    if (!isBoardOwnerFrame(e)) {
      auditUnauthorized(WORK_BOARD.run);
      return UNAUTHORIZED_FRAME;
    }

    if (existing.item.templateRunError === "template-run-not-found") return { status: "error", reason: "template-run-not-found", reasonCode: "template-run-not-found" } satisfies WorkItemRunResult;
    if (existing.item.templateRunError) return { status: "error", reason: "invalid-template-run" } satisfies WorkItemRunResult;
    // A native receipt binds the exact launch request. Main mints the run source.
    let templateSource: RunAuthoritySource | undefined;
    if (opts?.template !== undefined) {
      const refused = (code: string): WorkItemRunResult => ({ status: "error", reason: code, reasonCode: code });
      const tuple = parseTemplateRunTuple(opts.template);
      if (tuple === null) return refused("invalid-input");
      if (!spendDecisionIntent(e, WORK_BOARD.run, id, opts, intent)) return refused("user-gesture-required");
      let cardRoot: string | undefined;
      if (tuple.projectRoot !== undefined) {
        // The registry root replaces whatever alias the renderer sent, as the attach handler does.
        const resolved = resolveAuthorizedWorkspaceProject(tuple.projectRoot);
        if (!resolved.authorized || !resolved.project) return refused("scope-not-authorised");
        cardRoot = resolved.project.projectRoot;
      }
      templateSource = { kind: "local-create-and-run", pin: tuple.pin, ...(cardRoot !== undefined ? { projectRoot: cardRoot } : {}) };
    }
    const result = await executeRun(workBoardEngine, id, e.sender, existing.item.projectRoot, opts?.agentName, templateSource);
    return canReadItem(e, existing.item) ? result : { status: result.status, ...(result.reasonCode && { reasonCode: result.reasonCode }) };
  });

  // Steer a running execution (permission-decision-tree.md S→T). Only a sender-validated board-window main frame carrying a consumed local
  // keyboard gesture may steer; anything else is refused, never downgraded to another principal (contrast chat guide). The engine picks the
  // child from its own record and the text enters as host-fenced non-principal guidance, so the child's permissions do not widen.
  handle(WORK_BOARD.steerRun, async (e, id: number, text: unknown, stage?: unknown): Promise<WorkBoardSteerIpcResult | typeof UNAUTHORIZED_FRAME | typeof NO_ENGINE> => {
    if (!admitHostRendererSender(e, WORK_BOARD.steerRun)) return UNAUTHORIZED_FRAME;
    if (!workBoardEngine) return NO_ENGINE;
    // The same owner check as starting the run: a board window's main frame, never a subframe or another webContents. It precedes
    // the item lookup so a non-owner frame learns nothing about which items exist.
    if (!isBoardOwnerFrame(e)) {
      auditUnauthorized(WORK_BOARD.steerRun);
      return UNAUTHORIZED_FRAME;
    }
    if (!securitySettingsGestures.consume(e.sender, { channel: WORK_BOARD.steerRun, payload: [id, text, stage] })) {
      return { ok: false, reason: "user-gesture-required" };
    }
    const target = await loadAuthorizedItem(id);
    if (target.status !== "found") return { ok: false, reason: "not-found" };
    if (typeof text !== "string" || text.trim().length === 0) return { ok: false, reason: "empty-text" };
    // Bound the input before redaction and file-reference parsing do any work on it; the runner applies the same cap after masking.
    if (text.length > PARENT_DIRECTIVE_MAX_CHARS) return { ok: false, reason: "message-too-long" };
    // The execute child cannot open a composer file reference mid-run, exactly as a chat guide cannot.
    try {
      if (parseFileMentionReferences(text).length > 0) return { ok: false, reason: "file-reference-while-running" };
    } catch {
      return { ok: false, reason: "file-reference-invalid" };
    }
    // The same outgoing PII redaction as a keyboard send; its count is returned because the board has no conversation stream to notify.
    let redactedCount = 0;
    const effective = sanitizeOutgoingInput(deps.settingsService, (event) => {
      if (event.kind === "privacy.redacted") redactedCount += event.count;
    }, text);
    // A template run is steered by stage: the renderer names the stage and the engine resolves its live child from its own record, so a
    // renderer never picks a child. Anything but the exact `{ stageId }` shape is an ordinary steer.
    const named = exactRecord(stage, ["stageId"]);
    const result = named && isStageId(named.stageId) ? workBoardEngine.steerRun(id, effective, named.stageId) : workBoardEngine.steerRun(id, effective);
    if (!result.ok) return result;
    return redactedCount > 0 ? { ok: true, messageId: result.messageId, redactedCount } : { ok: true, messageId: result.messageId };
  });

  // The user's work approval of a stored plan (permission-decision-tree.md "Work approvals"): a user action on a host work object, outside
  // the tool tree. Same boundary as steer: a sender-validated board-window main frame with a consumed local gesture, refused
  // otherwise. The renderer names the run and the hash of the plan it showed, never the plan text; the engine checks both against the
  // stored item inside the board lock, stores the decision, and only then continues the run. A continuing run broadcasts its own
  // started/finished pair (`resumed`), so the board keeps the planning turns it already has.
  handle(
    WORK_BOARD.decidePlan,
    async (e, id: unknown, input: unknown, intent?: unknown): Promise<WorkPlanDecideIpcResult | typeof UNAUTHORIZED_FRAME | typeof NO_ENGINE> => {
      if (!admitHostRendererSender(e, WORK_BOARD.decidePlan)) return UNAUTHORIZED_FRAME;
      if (!workBoardEngine) return NO_ENGINE;
      if (!isBoardOwnerFrame(e)) {
        auditUnauthorized(WORK_BOARD.decidePlan);
        return UNAUTHORIZED_FRAME;
      }
      if (!spendDecisionIntent(e, WORK_BOARD.decidePlan, id, input, intent)) return { ok: false, reason: "user-gesture-required" };
      if (typeof id !== "number" || !Number.isInteger(id)) return { ok: false, reason: "invalid-input" };
      const parsed = parseDecidePlanInput(input);
      if (parsed === null) return { ok: false, reason: "invalid-input" };
      const existing = await loadAuthorizedItem(id);
      if (existing.status !== "found") return { ok: false, reason: "not_found" };
      if (existing.item.templateRunError) return { ok: false, reason: "invalid-template-run" };
      // Bound the note before redaction does any work on it; the engine checks the redacted note again.
      if (parsed.note !== undefined && parsed.note.length > MAX_PLAN_NOTE_LENGTH) return { ok: false, reason: "note_too_long" };
      let redactedCount = 0;
      const note = parsed.note === undefined
        ? undefined
        : sanitizeOutgoingInput(deps.settingsService, (event) => {
          if (event.kind === "privacy.redacted") redactedCount += event.count;
        }, parsed.note);
      const outcome = await workBoardEngine.decidePlan(
        id,
        { runId: parsed.runId, planHash: parsed.planHash, decision: parsed.decision, ...(note !== undefined ? { note } : {}) },
        { approvalSurface: surfaceForContents(e.sender) },
      );
      if (!outcome.result.ok) return outcome.result;
      logPermissionEvent("work_board_decision", {
        itemId: id, operation: "decide-plan", decision: parsed.decision, outcome: outcome.result.status,
      });
      broadcastItemChanged(id, "updated");
      if (outcome.continuation) {
        broadcastToAppWindows(deps, WORK_BOARD.runStarted, { itemId: id, at: new Date().toISOString(), resumed: true });
        void outcome.continuation.then(
          (result) => broadcastToAppWindows(deps, WORK_BOARD.runFinished, { itemId: id, status: result.status, at: new Date().toISOString() }),
          (err: unknown) => sendRunFailure({ itemId: id, reason: errorMessage(err), at: new Date().toISOString() }, existing.item.projectRoot),
        );
      }
      return redactedCount > 0 ? { ...outcome.result, redactedCount } : outcome.result;
    },
  );

  /** The work-approval boundary every stage decision shares with decide-plan: a validated sender, a consumed local keyboard gesture, the
   * board window's main frame, and an item this window may see. Returns the refusal, or null when the caller may go on. */
  const stageDecisionRefusal = async (channel: WorkBoardDecisionChannel, e: IpcMainInvokeEvent, id: unknown, input: unknown, intent: unknown, onProof?: (proof: SecuritySettingsDecision) => void) => {
    if (!admitHostRendererSender(e, channel)) return UNAUTHORIZED_FRAME;
    if (!workBoardEngine) return NO_ENGINE;
    if (!isBoardOwnerFrame(e)) {
      auditUnauthorized(channel);
      return UNAUTHORIZED_FRAME;
    }
    const stage = channel === WORK_BOARD.decideStage ? parseDecideStageInput(input) : null;
    const decidesOutput = channel === WORK_BOARD.retryOutput || (stage?.decision === "approve" && stage.outputHash !== undefined);
    if (!spendDecisionIntent(e, channel, id, input, intent, decidesOutput ? onProof : undefined)) return { ok: false as const, reason: "user-gesture-required" as const };
    if (typeof id !== "number" || !Number.isInteger(id)) return { ok: false as const, reason: "invalid-input" as const };
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return { ok: false as const, reason: "not_found" as const };
    if (decidesOutput && !canReadItem(e, existing.item)) return { ok: false as const, reason: "not_found" as const };
    return null;
  };

  // The user's decision at a stage gate of a template run: the same boundary as decide-plan. The renderer names the run, the stage, the
  // attempt and the hash of the output it showed, never the output; the engine checks each against the stored run before anything changes.
  handle(
    WORK_BOARD.decideStage,
    async (e, id: unknown, input: unknown, intent?: unknown): Promise<StageGateDecideIpcResult | typeof UNAUTHORIZED_FRAME | typeof NO_ENGINE> => {
      let proof: SecuritySettingsDecision | undefined;
      const refusal = await stageDecisionRefusal(WORK_BOARD.decideStage, e, id, input, intent, captured => { proof = captured; });
      if (refusal !== null) return refusal;
      const parsed = parseDecideStageInput(input);
      if (parsed === null || !workBoardEngine) return { ok: false, reason: "invalid-input" };
      // Bound the note before redaction does any work on it; the engine checks the redacted note again.
      if (parsed.note !== undefined && parsed.note.length > MAX_PLAN_NOTE_LENGTH) return { ok: false, reason: "note_too_long" };
      let redactedCount = 0;
      const note = parsed.note === undefined
        ? undefined
        : sanitizeOutgoingInput(deps.settingsService, (event) => {
          if (event.kind === "privacy.redacted") redactedCount += event.count;
        }, parsed.note);
      const { note: _sent, ...bound } = parsed;
      const decision = { ...bound, ...(note !== undefined ? { note } : {}) };
      const result = await workBoardEngine.decideStageGate(id as number, decision, proof && { kind: "local-desktop", receipt: proof });
      if (!result.ok) return result;
      // The decision only; the note body stays on the item.
      logPermissionEvent("work_board_decision", {
        itemId: id as number, operation: "decide-stage", decision: parsed.decision, outcome: result.status,
      });
      broadcastItemChanged(id as number, "updated");
      broadcastToAppWindows(deps, WORK_APPROVALS.changed, undefined);
      return redactedCount > 0 ? { ...result, redactedCount } : result;
    },
  );

  handle(
    WORK_BOARD.decideJoin,
    async (e, id: unknown, input: unknown, intent?: unknown): Promise<StageJoinDecideIpcResult | typeof UNAUTHORIZED_FRAME | typeof NO_ENGINE> => {
      const refusal = await stageDecisionRefusal(WORK_BOARD.decideJoin, e, id, input, intent);
      if (refusal !== null) return refusal;
      const record = exactRecord(input, ["runId", "joinId", "conflictHash", "generation", "decision"]);
      const binding = parseJoinBinding(record);
      const decision = record?.decision;
      if (!binding || !workBoardEngine || (decision !== "retry_merge" && decision !== "reject")) return { ok: false, reason: "invalid-input" };
      const result = await workBoardEngine.decideStageJoin(id as number, { ...binding, decision });
      if (!result.ok) return result;
      logPermissionEvent("work_board_decision", { itemId: id as number, operation: "decide-join", decision });
      broadcastItemChanged(id as number, "updated");
      broadcastToAppWindows(deps, WORK_APPROVALS.changed, undefined);
      return result;
    },
  );

  handle(WORK_BOARD.openJoin, async (e, id: unknown, input: unknown, intent?: unknown) => {
    const refusal = await stageDecisionRefusal(WORK_BOARD.openJoin, e, id, input, intent);
    if (refusal !== null) return refusal;
    const binding = parseJoinBinding(exactRecord(input, ["runId", "joinId", "conflictHash", "generation"]));
    if (!binding || !workBoardEngine) return { ok: false, reason: "invalid-input" };
    return workBoardEngine.openStageJoin(id as number, binding, async path => {
      try { return await shell.openPath(path) === ""; }
      catch { return false; }
    });
  });

  handle(WORK_BOARD.retryOutput, async (e, id: unknown, input: unknown, intent?: unknown): Promise<StageOutputRetryIpcResult | typeof NO_ENGINE | typeof UNAUTHORIZED_FRAME> => {
    let proof: SecuritySettingsDecision | undefined;
    const refusal = await stageDecisionRefusal(WORK_BOARD.retryOutput, e, id, input, intent, captured => { proof = captured; });
    if (refusal !== null) return refusal;
    const binding = exactRecord(input, ["runId", "stageId", "attempt", "outputId", "outputHash"]);
    if (!binding || !proof || !workBoardEngine) return { ok: false, reason: "invalid-input" };
    const { runId, stageId, attempt, outputId, outputHash } = binding;
    if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId) || !isStageId(stageId) || !isTemplateId(outputId)
      || !isStageAttempt(attempt)
      || typeof outputHash !== "string" || !PLAN_HASH_PATTERN.test(outputHash)) return { ok: false, reason: "invalid-input" };
    return workBoardEngine.retryOutput(id as number, { runId, stageId, attempt, outputId, outputHash }, proof);
  });

  handle(
    WORK_BOARD.retryStage,
    async (e, id: unknown, input: unknown, intent?: unknown): Promise<StageRetryIpcResult | typeof UNAUTHORIZED_FRAME | typeof NO_ENGINE> => {
      const refusal = await stageDecisionRefusal(WORK_BOARD.retryStage, e, id, input, intent);
      if (refusal !== null) return refusal;
      const record = exactRecord(input, ["runId", "stageId", "attempt"]);
      if (!record || !workBoardEngine || typeof record.runId !== "string" || !RUN_ID_PATTERN.test(record.runId) || !isStageId(record.stageId)
        || typeof record.attempt !== "number" || !Number.isSafeInteger(record.attempt) || record.attempt < 1) return { ok: false, reason: "invalid-input" };
      const result = await workBoardEngine.retryStage(id as number, { runId: record.runId, stageId: record.stageId, attempt: record.attempt });
      if (!result.ok) return result;
      logPermissionEvent("work_board_decision", { itemId: id as number, operation: "retry-stage", outcome: "retried" });
      broadcastItemChanged(id as number, "updated");
      return result;
    },
  );

  // Stop a running execution through the ordinary sub-agent interrupt; the run settles as `cancelled`. Same gate as steer.
  handle(WORK_BOARD.cancelRun, async (e, id: number, intent?: unknown): Promise<WorkBoardCancelIpcResult | typeof UNAUTHORIZED_FRAME | typeof NO_ENGINE> => {
    if (!admitHostRendererSender(e, WORK_BOARD.cancelRun)) return UNAUTHORIZED_FRAME;
    if (!workBoardEngine) return NO_ENGINE;
    // The same owner check as starting the run: a board window's main frame, never a subframe or another webContents. It precedes
    // the item lookup so a non-owner frame learns nothing about which items exist.
    if (!isBoardOwnerFrame(e)) {
      auditUnauthorized(WORK_BOARD.cancelRun);
      return UNAUTHORIZED_FRAME;
    }
    if (intent !== undefined || !securitySettingsGestures.consume(e.sender, { channel: WORK_BOARD.cancelRun, payload: id })) {
      return { ok: false, reason: "user-gesture-required" };
    }
    if ((await loadAuthorizedItem(id)).status !== "found") return { ok: false, reason: "not-found" };
    return workBoardEngine.cancelRun(id);
  });

  // Preserve the reporter's ok/empty result and map provider failure to the public error envelope.
  handle(
    WORK_BOARD.generateReport,
    async (
      e,
      kind: "daily" | "weekly",
      input?: { date?: string; weekIso?: string; weekOffset?: number; projectRoot?: string; includeUnscoped?: boolean },
    ) => {
      if (!admitHostRendererSender(e, WORK_BOARD.generateReport)) return UNAUTHORIZED_FRAME;
      if (!workBoardReport) return NO_REPORTER;
      const briefingKind = kind === "weekly" ? "weekly" : "daily";
      if (input !== undefined && !exactRecord(input, ["date", "weekIso", "weekOffset", "projectRoot", "includeUnscoped"])) return { ok: false, error: "invalid-input" };
      const filter = normalizeProjectListFilter(input);
      const canRead = () => isBoardOwnerFrame(e) && workBoardProjectAllows(e.sender, filter.projectRoot);
      if (!canRead()) return { status: "error" as const, kind: briefingKind, reason: PROJECT_NOT_ALLOWED_REASON };
      try {
        const report = await workBoardReport.generate(briefingKind, filter);
        return canRead() ? report : { status: "error" as const, kind: briefingKind, reason: PROJECT_NOT_ALLOWED_REASON };
      } catch (err) {
        const reason = canRead() ? errorMessage(err) : PROJECT_NOT_ALLOWED_REASON;
        return { status: "error" as const, kind: briefingKind, reason };
      }
    },
  );

  handle(WORK_BOARD.runTranscript, async (e, itemId: number, runId: string) => {
    if (!admitHostRendererSender(e, WORK_BOARD.runTranscript)) return UNAUTHORIZED_FRAME;
    // Validate run UUIDs before interpolating transcript paths to prevent traversal.
    if (typeof runId !== "string" || !/^[A-Za-z0-9_-]+$/.test(runId)) return { events: [] };
    if (!workBoardStore) return { events: [] };
    const existing = await loadAuthorizedItem(itemId);
    if (existing.status !== "found" || !canReadItem(e, existing.item)) return { events: [] };
    const storage = createDirStorage(workBoardStorageRoot());
    const events = await readRunTranscript(storage, itemId, runId);
    return { events: canReadItem(e, existing.item) ? events : [] };
  });

  // Resolve the active project when accepting; unscoped proposals do not choose project identity.
  handle(WORK_BOARD.acceptProposal, async (e, proposalId: string, projectRoot?: string) => {
    if (!admitHostRendererSender(e, WORK_BOARD.acceptProposal)) return UNAUTHORIZED_FRAME;
    if (!workBoardStore) return NO_STORE;
    if (typeof proposalId !== "string" || proposalId.length === 0) {
      return { status: "invalid", reason: "proposalId is required" };
    }
    const resolved = resolveAuthorizedWorkspaceProject(projectRoot);
    if (!resolved.authorized || !resolved.project) {
      return { status: "invalid", reason: PROJECT_NOT_ALLOWED_REASON };
    }
    const result = await workBoardStore.acceptProposal(proposalId, {
      projectRoot: resolved.project.projectRoot,
      projectName: resolved.project.projectName,
    });
    if (result.status === "accepted") {
      broadcastItemChanged(result.itemId, "created");
    }
    return result;
  });

  handle(WORK_BOARD.dismissProposal, async (e, proposalId: string) => {
    if (!admitHostRendererSender(e, WORK_BOARD.dismissProposal)) return UNAUTHORIZED_FRAME;
    if (!workBoardStore) return NO_STORE;
    return workBoardStore.dismissProposal(proposalId);
  });

  // Briefing surveys through a read-only child and creates proposals rather than executing work.
  handle(
    WORK_BOARD.runBriefing,
    async (e, kind: WorkBoardBriefingKind, projectRoot?: string) => {
      if (!admitHostRendererSender(e, WORK_BOARD.runBriefing)) return UNAUTHORIZED_FRAME;
      if (!workBoardEngine) return NO_ENGINE;
      const briefingKind: WorkBoardBriefingKind = kind === "weekly" ? "weekly" : "daily";
      const resolved = resolveAuthorizedWorkspaceProject(projectRoot);
      if (!resolved.authorized || !resolved.project) {
        return {
          status: "error",
          kind: briefingKind,
          reason: PROJECT_NOT_ALLOWED_REASON,
        } satisfies WorkBoardBriefingResult;
      }
      if (!isBoardOwnerFrame(e)) {
        auditUnauthorized(WORK_BOARD.runBriefing);
        return UNAUTHORIZED_FRAME;
      }
      if (!workBoardProjectAllows(e.sender, resolved.project.projectRoot)) return { status: "error", kind: briefingKind, reason: PROJECT_NOT_ALLOWED_REASON };
      try {
        const result = await workBoardEngine.runBriefing(briefingKind, {
          projectRoot: resolved.project.projectRoot,
          includeUnscoped: resolved.project.isDefault === true,
          approvalSurface: surfaceForContents(e.sender),
        });
        return workBoardProjectAllows(e.sender, resolved.project.projectRoot) ? result : { status: "error", kind: briefingKind, reason: PROJECT_NOT_ALLOWED_REASON };
      } catch (err) {
        const reason = workBoardProjectAllows(e.sender, resolved.project.projectRoot) ? errorMessage(err) : PROJECT_NOT_ALLOWED_REASON;
        return { status: "error", kind: briefingKind, reason } satisfies WorkBoardBriefingResult;
      }
    },
  );
}
