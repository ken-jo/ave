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
import { desktopCalls, wireObject } from "../../boot/desktop-loopback.js";
import { createCoreCommands } from "../core-command.js";
import { validateHostRendererSender, UNAUTHORIZED_FRAME, auditUnauthorized, admitHostRendererSender } from "../gated.js";
import { announceStateChange } from "../state-changes.js";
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
import { isShownWorkBoardProject, setWorkBoardProjectScope, stillShowsWorkBoardProject, workBoardProjectOf } from "../work-board-project-scope.js";
import { parseFileMentionReferences } from "../../shared/file-mention-reference.js";
import { sanitizeOutgoingInput } from "../handlers/chat.js";
import { PARENT_DIRECTIVE_MAX_CHARS } from "../../engine/parent-directive.js";
import { InputAttestationError } from "../../shared/chat-origin.js";
import { errorMessage } from "../../shared/error-message.js";
import { createLogger } from "../../lib/logger.js";
import { WorkBoardWriteRefusal } from "../../main/storage/rewrite-keeping-bytes.js";
import { WORK_BOARD } from "../../shared/ipc-channels.js";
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
const OPEN_PATH_DEADLINE_MS = 30_000;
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
// unscoped), the approved scope of its schedule attachment. Undefined when it names none, "unread" when the schedules cannot be read now.
async function runRecordOwner(entry: unknown, attachments: IpcDeps["workflowTemplateStore"]): Promise<{ projectRoot?: string } | "unread" | undefined> {
  const source = typeof entry === "object" && entry !== null ? (entry as { runStartedBy?: unknown }).runStartedBy : undefined;
  if (typeof source !== "object" || source === null) return undefined;
  const { kind, projectRoot, attachmentId } = source as { kind?: unknown; projectRoot?: unknown; attachmentId?: unknown };
  if (kind === "local-create-and-run" || kind === "tailnet-create-and-run") return projectRoot === undefined ? {} : typeof projectRoot === "string" && projectRoot !== "" ? { projectRoot } : undefined;
  if (kind !== "schedule-attachment" || typeof attachmentId !== "string" || !attachments) return undefined;
  const attachment = await attachments.getAttachment(attachmentId).catch(() => "unread" as const);
  if (attachment === "unread") return attachment;
  const scope = attachment?.approvedScope;
  return scope?.kind === "all" ? {} : scope?.kind === "project" ? { projectRoot: scope.projectRoot } : undefined;
}

// A run record that does not read is checked by the project its own start names and by every board row that names its run or could be
// the row it names.
async function runRecordVerdict(entry: unknown, rows: readonly unknown[], attachments: IpcDeps["workflowTemplateStore"]): Promise<boolean | "work-board-run-owner-unknown" | "work-board-run-owner-unread"> {
  const owner = await runRecordOwner(entry, attachments);
  if (owner === undefined) return "work-board-run-owner-unknown";
  if (owner === "unread") return "work-board-run-owner-unread";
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

/** Channels that answer a refusal with `{ ok: false, reason }`, and those that name it `error`. */
const REASON_REFUSALS: ReadonlySet<string> = new Set([
  WORK_BOARD.decidePlan, WORK_BOARD.decideStage, WORK_BOARD.decideJoin, WORK_BOARD.openJoin, WORK_BOARD.retryStage, WORK_BOARD.retryOutput,
]);
const ERROR_REFUSALS: ReadonlySet<string> = new Set([WORK_BOARD.list, WORK_BOARD.get, WORK_BOARD.steerRun, WORK_BOARD.cancelRun]);
const GESTURE_REQUIRED = { ok: false, reason: "user-gesture-required" } as const;
const itemGone = (itemId: number) => ({ status: "not_found" as const, itemId });

const itemNavigation = (item: WorkItemResolved): WorkItemResolved => {
  const { id, status, status_resolved, projectRoot, projectName, priority, created_at, updated_at, runStatus } = item;
  return { id, title: maskWorkflowText(item.title), status, status_resolved, projectRoot, projectName, priority, created_at, updated_at, runStatus };
};
/** What a window that does not show the item's project sees of a result. */
const resultNavigation = <R extends object>(result: R): R =>
  "item" in result && result.item ? { ...result, item: itemNavigation(result.item as WorkItemResolved) } : result;
const runNavigation = (result: WorkItemRunResult): WorkItemRunResult => ({ status: result.status, ...(result.reasonCode && { reasonCode: result.reasonCode }) });

type ItemArgs = { id: number; shown?: string };
type InputRecord = { record?: SecuritySettingsDecision };
type StageDecisionArgs = InputRecord & { id?: unknown; input?: unknown; shown?: string };

export function registerWorkBoardHandlers(deps: IpcDeps): void {
  const { workBoardStore, workBoardEngine, workBoardReport } = deps;
  const commands = createCoreCommands();
  /** The core's part of a channel. It knows a window by the project its board shows (`shown`) and an input by main's record of it. */
  const command = <A extends object, R>(channel: string, run: (args: A) => Promise<R>) => commands.command(channel, async (args: A) => {
    try { return await run(args); }
    catch (error) {
      // A refusal reaches the renderer as its code; any other failure is thrown on.
      const code = error instanceof WorkBoardWriteRefusal ? error.code
        : error instanceof WorkflowTemplateError && error.code === "invalid-template-run" ? error.code : undefined;
      if (code === undefined) throw error;
      if (REASON_REFUSALS.has(channel)) return { ok: false as const, reason: code };
      if (ERROR_REFUSALS.has(channel)) return { ok: false as const, error: code };
      return { status: channel === WORK_BOARD.run ? "error" as const : "invalid" as const, itemId: (args as { id?: number }).id, reason: code };
    }
  });
  const spend = (record: SecuritySettingsDecision | undefined, channel: string, payload: unknown) =>
    record !== undefined && !(securitySettingsGestures.redeemSurface(record, { channel, payload }) instanceof InputAttestationError);

  const isBoardOwnerFrame = (event: IpcMainInvokeEvent): boolean => {
    const sender = event.sender;
    if (!sender || sender.isDestroyed() || event.senderFrame !== sender.mainFrame) return false;
    const windows = deps.getAppWindows?.() ?? [deps.getMainWindow()];
    return windows.some((window) => window && !window.isDestroyed() && window.webContents === sender);
  };
  const shownProject = (event: IpcMainInvokeEvent) => isBoardOwnerFrame(event) ? workBoardProjectOf(event.sender) : undefined;
  /** The core answered for the project the board showed when it was asked. A board that has moved on since gets what any window may see. */
  const shownTo = async <R>(event: IpcMainInvokeEvent, ask: (shown: string | undefined) => Promise<R>, narrow: (reply: R) => R): Promise<R> => {
    const shown = shownProject(event);
    const reply = await ask(shown);
    return isBoardOwnerFrame(event) && stillShowsWorkBoardProject(event.sender, shown) ? reply : narrow(reply);
  };

  const decisionTokens = new WeakMap<WebContents, { frame: WebFrameMain; token: string; proof: SecuritySettingsGestureProof; surface: SurfaceRef }>();
  ipcMain.handle(WORK_BOARD.captureDecisionIntent, async (e, token: unknown, key: unknown) => {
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

  /** Main's record of the input behind this decision, for the core to spend. */
  function takeDecisionIntent(e: IpcMainInvokeEvent, channel: WorkBoardDecisionChannel, id: unknown, input: unknown, token: unknown): SecuritySettingsDecision | undefined {
    const captured = decisionTokens.get(e.sender);
    if (!captured || captured.token !== token) return undefined;
    decisionTokens.delete(e.sender);
    if (captured.frame !== e.senderFrame || !sameSurface(surfaceForContents(e.sender), captured.surface)) return undefined;
    return securitySettingsGestures.attest({ surface: e.sender, proof: captured.proof }, { channel, payload: workBoardDecisionKey(channel, id, input) });
  }
  const takeInput = (e: IpcMainInvokeEvent, channel: string, payload: unknown) => {
    const proof = securitySettingsGestures.consume(e.sender, { channel, payload });
    return proof ? securitySettingsGestures.attest({ surface: e.sender, proof }, { channel, payload }) : undefined;
  };

  registerWorkflowTemplateHandlers(deps, isBoardOwnerFrame, takeDecisionIntent);

  const askGateAgain = command(`${WORK_BOARD.setProjectScope}:approvals`, async () => { deps.approvalGate?.reconcileWorkBoardProjectApprovals(); });
  const reconcileProjectApprovals = () => {
    void askGateAgain({}).catch((error: unknown) => log.warn("Board approvals were not reconciled: %s", errorMessage(error)));
  };
  ipcMain.handle(WORK_BOARD.setProjectScope, async (e, root: unknown) => {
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

  const announceItem = (itemId: number | undefined, change: WorkItemChangedEventPayload["change"]): void => {
    announceStateChange(deps, { change: "workItem", payload: wireObject({ itemId, change, changedAt: new Date().toISOString() } satisfies Partial<WorkItemChangedEventPayload>) });
  };
  const announceApprovals = () => announceStateChange(deps, { change: "workApprovals" });
  const announceRun = (change: "workRunStarted" | "workRunFinished", payload: { itemId: number; status?: string; resumed?: true }) =>
    announceStateChange(deps, { change, payload: { ...payload, at: new Date().toISOString() } });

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
  const shows = (shown: string | undefined, item: WorkItemResolved) => isShownWorkBoardProject(shown, item.projectRoot);

  const listItems = command(WORK_BOARD.list, async ({ filter, shown }: { filter?: WorkItemListFilter; shown?: string }) => {
    if (!workBoardStore) return NO_STORE;
    if (filter !== undefined && !exactRecord(filter, ["status", "priority", "due_before", "projectRoot", "includeUnscoped", "limit"])) return { ok: false as const, error: "invalid-input" };
    const listed = await workBoardStore.list(normalizeProjectListFilter(filter));
    if (listed.status !== "ok") return listed;
    const authorized = listed.items.filter(isAuthorizedStoredWorkItem);
    const byId = new Map((await withTemplateRuns(authorized.filter(item => shows(shown, item)))).map(item => [item.id, item]));
    return { ...listed, items: authorized.map(item => shows(shown, item) ? byId.get(item.id) ?? itemNavigation(item) : itemNavigation(item)) };
  });
  ipcMain.handle(WORK_BOARD.list, async (e, filter?: WorkItemListFilter) => {
    if (!admitHostRendererSender(e, WORK_BOARD.list)) return UNAUTHORIZED_FRAME;
    return shownTo(e, shown => listItems({ filter, shown }), listed => "items" in listed ? { ...listed, items: listed.items.map(itemNavigation) } : listed);
  });

  const getItem = command(WORK_BOARD.get, async ({ id, runId, shown }: ItemArgs & { runId?: unknown }) => {
    if (!workBoardStore) return NO_STORE;
    if (runId !== undefined && (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId))) return { ok: false as const, error: "invalid-input" };
    const result = await loadAuthorizedItem(id);
    if (result.status !== "found") return result;
    if (!shows(shown, result.item)) return itemGone(id);
    const [item] = await withTemplateRuns([result.item], { runId });
    if (runId !== undefined && item.workflowRun?.runId !== runId) return itemGone(id);
    const parentSessionId = item.templateId === undefined ? item.runSessionId : undefined;
    const runner = parentSessionId ? deps.getSubAgentRunner?.() : undefined;
    // A persisted child is an association only under the exact board run session that hosted it.
    if (parentSessionId && runner?.isPersistedSpawnOfOrigin(workBoardOriginSessionId(id), parentSessionId)) {
      item.delegatedSessions = runner.listPersistedSpawnsForOrigin(parentSessionId).map(({ childSessionId, title }) =>
        ({ parentSessionId, childSessionId, title: maskWorkflowText(title) }));
    }
    return { ...result, item };
  });
  ipcMain.handle(WORK_BOARD.get, async (e, id: number, runId?: unknown) => {
    if (!admitHostRendererSender(e, WORK_BOARD.get)) return UNAUTHORIZED_FRAME;
    return shownTo(e, shown => getItem({ id, runId, shown }), result => "status" in result && result.status === "found" ? itemGone(id) : result);
  });

  const announceFailure = (itemId: number, reason: string, projectRoot: string | undefined) => {
    const payload = { itemId, reason, at: new Date().toISOString() } satisfies WorkBoardRunFailure;
    announceStateChange(deps, { change: "workRunFailed", payload, ...(projectRoot === undefined ? {} : { projectRoot }) });
  };

  async function executeRun(
    engine: NonNullable<IpcDeps["workBoardEngine"]>, id: number, surface: SurfaceRef | undefined, root: string | undefined,
    agentName?: string, templateSource?: RunAuthoritySource,
  ): Promise<WorkItemRunResult> {
    announceRun("workRunStarted", { itemId: id });
    try {
      const result: WorkItemRunResult = await engine.runItem(
        id,
        { ...(agentName ? { agentName } : {}), ...(templateSource ? { templateSource } : {}), approvalSurface: surface ?? null },
      );
      announceRun("workRunFinished", { itemId: id, status: result.status });
      if (templateSource && (result.status === "error" || result.status === "not_found" || result.status === "already_running" || result.status === "denied")) {
        announceFailure(id, result.reasonCode ?? "workflow-start-failed", root);
      }
      return result;
    } catch (err) {
      const code = err instanceof WorkBoardWriteRefusal ? err.code : undefined;
      const reason = code ?? errorMessage(err);
      announceFailure(id, reason, root);
      // Convert engine failures to its stable error envelope; do not throw across the boundary.
      return { status: "error", reason, ...(code === undefined ? {} : { reasonCode: code }) } satisfies WorkItemRunResult;
    }
  }

  type AddArgs = InputRecord & { input: WorkItemCreateInput; launch?: unknown; ownerInput?: true; surface?: SurfaceRef };
  const addItem = command(WORK_BOARD.add, async ({ input, launch, record, ownerInput, surface }: AddArgs) => {
    if (!workBoardStore) return NO_STORE;
    const inputRoot = input?.projectRoot;
    const tuple = launch === undefined ? null : parseTemplateRunTuple(launch);
    if (launch !== undefined && !spend(record, WORK_BOARD.add, workBoardDecisionKey(WORK_BOARD.add, input, launch))) {
      return { status: "invalid" as const, reason: "user-gesture-required" };
    }
    const normalized = normalizeCreateInputProject(input);
    if (!normalized.ok) return normalized.result;
    let source: RunAuthoritySource | undefined;
    if (launch !== undefined) {
      const root = normalized.input.projectRoot;
      if (!tuple || tuple.projectRoot === undefined || root === undefined) return { status: "invalid" as const, reason: "invalid-input" };
      const match = createAndRunProjectMatches(root, inputRoot ?? root, tuple.projectRoot);
      if (!(typeof match === "boolean" ? match : await match)) {
        return { status: "invalid" as const, reason: "invalid-input" };
      }
      if (typeof match !== "boolean") {
        // The share lookup yields to changes in the authorized project registry.
        const current = resolveAuthorizedWorkspaceProject(inputRoot);
        if (isWorkloadBrokerActive() || !current.authorized || current.project?.projectRoot !== root) {
          return { status: "invalid" as const, reason: PROJECT_NOT_ALLOWED_REASON };
        }
      }
      if (!workBoardEngine) return NO_ENGINE;
      source = { kind: "local-create-and-run", pin: tuple.pin, projectRoot: normalized.input.projectRoot };
    }
    const skillMemory = ownerInput ? deps.conversationLoop.deps?.skillMemory : undefined;
    const verifiedDetail = skillMemory && typeof input.detail === "string" && (source !== undefined || spend(record, WORK_BOARD.add, input));
    // A create never shows the renderer a raw failure.
    const result = await workBoardStore.create(normalized.input).catch((error: unknown) => {
      log.warn("[work-board] an item was not created: %s", errorMessage(error));
      return { status: "invalid" as const, reason: error instanceof WorkBoardWriteRefusal ? error.code : "work-board-write-failed" };
    });
    if (result.status === "created") {
      announceItem(result.itemId, "created");
      if (verifiedDetail && result.item.detail === input.detail) await skillMemory.recordWorkBoardOwnerInput(result.item);
      if (source && workBoardEngine) {
        const root = result.item.projectRoot;
        void executeRun(workBoardEngine, result.itemId, surface, root, undefined, source).catch((error: unknown) => log.warn("Workflow start could not be reported: %s", errorMessage(error)));
      }
    }
    return result;
  });
  ipcMain.handle(WORK_BOARD.add, async (e, input: WorkItemCreateInput, launch?: unknown, intent?: unknown, skillOwnerInput?: unknown) => {
    if (!admitHostRendererSender(e, WORK_BOARD.add)) return UNAUTHORIZED_FRAME;
    const ownerInput = skillOwnerInput === true && typeof input?.detail === "string" && isBoardOwnerFrame(e) ? true : undefined;
    if (launch === undefined) return addItem({ input, ownerInput, record: ownerInput && takeInput(e, WORK_BOARD.add, input) });
    if (input?.projectRoot !== undefined && typeof input.projectRoot !== "string") return { status: "invalid", reason: "invalid-input" };
    if (!isBoardOwnerFrame(e)) {
      auditUnauthorized(WORK_BOARD.add);
      return UNAUTHORIZED_FRAME;
    }
    const tuple = parseTemplateRunTuple(launch);
    if (!tuple || tuple.pin.templateId !== input.templateId || tuple.projectRoot === undefined) {
      return { status: "invalid", reason: "invalid-input" };
    }
    const record = takeDecisionIntent(e, WORK_BOARD.add, input, launch, intent);
    if (!record) return { status: "invalid", reason: "user-gesture-required" };
    return addItem({ input, launch, record, ownerInput, surface: surfaceForContents(e.sender) ?? undefined });
  });

  /** Registers a change of one listed item: the core loads and changes it, and the reply carries the item only to a board that shows it. */
  const handleItemChange = <A extends object, R extends object>(
    channel: string, argsOf: (id: number, value: unknown, extra: unknown) => A, change: (args: A & ItemArgs) => Promise<R>,
  ) => {
    const run = command(channel, async (args: A & ItemArgs) => {
      if (!workBoardStore) return NO_STORE;
      const existing = await loadAuthorizedItem(args.id);
      if (existing.status !== "found") return existing;
      const result = await change(args);
      return "item" in result && result.item && !shows(args.shown, result.item as WorkItemResolved) ? resultNavigation(result) : result;
    });
    ipcMain.handle(channel, async (e, id: number, value: unknown, extra: unknown) => {
      if (!admitHostRendererSender(e, channel)) return UNAUTHORIZED_FRAME;
      return shownTo(e, shown => run({ ...argsOf(id, value, extra), id, shown }), resultNavigation);
    });
  };
  const store = () => {
    if (!workBoardStore) throw new Error("no-store");
    return workBoardStore;
  };
  handleItemChange(WORK_BOARD.update, (_id, patch) => ({ patch: patch as WorkItemUpdateInput }), async ({ id, patch }) => {
    const result = await store().update(id, patch);
    if (result.status === "updated") announceItem(result.itemId, "updated");
    return result;
  });
  const atRevision = async <R>(id: number, expectedRevision: unknown, change: (revision: string) => Promise<R>) =>
    typeof expectedRevision === "string" && /^[a-f0-9]{64}$/.test(expectedRevision) ? change(expectedRevision)
      : { status: "invalid" as const, itemId: id, reason: "work-item-changed" };
  handleItemChange(WORK_BOARD.transition, (_id, to, expectedRevision) => ({ to: to as WorkItemStatusStored, expectedRevision }), ({ id, to, expectedRevision }) =>
    atRevision(id, expectedRevision, async revision => {
      const result = await store().transition(id, to, "transitioned", revision);
      if (result.status === "transitioned") announceItem(result.itemId, "transitioned");
      return result;
    }));
  handleItemChange(WORK_BOARD.complete, (_id, expectedRevision) => ({ expectedRevision }), ({ id, expectedRevision }) =>
    atRevision(id, expectedRevision, async revision => {
      const result = await store().complete(id, revision);
      if (result.status === "completed") announceItem(result.itemId, "completed");
      return result;
    }));
  handleItemChange(WORK_BOARD.reopen, (_id, expectedRevision) => ({ expectedRevision }), ({ id, expectedRevision }) =>
    atRevision(id, expectedRevision, async revision => {
      const result = await store().reopen(id, revision);
      if (result.status === "reopened") announceItem(result.itemId, "reopened");
      return result;
    }));

  const removeItem = command(WORK_BOARD.remove, async ({ id, target }: { id: number | null; target?: unknown }) => {
    if (!workBoardStore) return NO_STORE;
    // An invalid card's delete or an unreadable run record's discard: by the entry's place and content in its file, never by an id or
    // through a listed item.
    if (id === null || hasExactly(target, ["invalidRow"]) || hasExactly(target, ["runRecord"])) {
      if (id !== null) return { ok: false as const, error: "invalid-input" };
      const row = entryTarget(target, "invalidRow");
      const runRecord = entryTarget(target, "runRecord");
      const result = row ? await workBoardStore.removeUnreadable(row, isAuthorizedInvalidRow)
        : runRecord ? await workBoardStore.discardUnreadableRun(runRecord, (entry, rows) => runRecordVerdict(entry, rows, deps.workflowTemplateStore))
        : undefined;
      if (result === undefined) return { ok: false as const, error: "invalid-input" };
      if (result.status === "deleted") {
        // An invalid row's id is file content: a listed twin may carry it, and that task's stages are not this row's to delete.
        // A run-record discard names no task (no itemId).
        if (row && result.itemId !== undefined && (await workBoardStore.get(result.itemId)).status === "not_found") {
          await deleteStageSessions(result.itemId);
        }
        announceItem(result.itemId, "removed");
      }
      return result;
    }
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return existing;
    // A listed row's delete: only the row as its card showed it, so the run it names is the one the user saw.
    const revision = hasExactly(target, ["revision"]) ? target.revision : undefined;
    if (typeof revision !== "string" || !PLAN_HASH_PATTERN.test(revision)) return { status: "invalid" as const, itemId: id, reason: "work-item-changed" };
    const result = await workBoardStore.remove(id, revision);
    if (result.status === "deleted") {
      await deleteStageSessions(result.itemId);
      announceItem(result.itemId, "removed");
    }
    return result;
  });
  ipcMain.handle(WORK_BOARD.remove, async (e, id: number | null, target?: unknown) =>
    admitHostRendererSender(e, WORK_BOARD.remove) ? removeItem({ id, target }) : UNAUTHORIZED_FRAME);

  // The user's clear of a row shown template-run-not-found: only the row as its card showed it, naming that run.
  const clearRun = command(WORK_BOARD.clearRun, async ({ id, target, shown }: ItemArgs & { target?: unknown }) => {
    if (!workBoardEngine) return NO_ENGINE;
    if (!workBoardStore) return NO_STORE;
    if (!Number.isSafeInteger(id) || !hasExactly(target, ["revision", "runId"])) return { ok: false as const, error: "invalid-input" };
    const { revision, runId } = target;
    if (typeof revision !== "string" || !PLAN_HASH_PATTERN.test(revision) || typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) return { ok: false as const, error: "invalid-input" };
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return existing;
    const result = await workBoardEngine.clearMissingRun(id, { revision, runId });
    if (result.status !== "updated") return result;
    announceItem(result.itemId, "updated");
    return shows(shown, result.item) ? result : resultNavigation(result);
  });
  ipcMain.handle(WORK_BOARD.clearRun, async (e, id: number, target?: unknown) => {
    if (!admitHostRendererSender(e, WORK_BOARD.clearRun)) return UNAUTHORIZED_FRAME;
    return shownTo(e, shown => clearRun({ id, target, shown }), resultNavigation);
  });

  // Run returns a terminal result while progress events update the renderer.
  type RunArgs = ItemArgs & InputRecord & { opts?: { agentName?: string; template?: TemplateRunRequest }; surface?: SurfaceRef };
  /** `ran` holds what a run came to; a refusal before it stands alone and says nothing of the item. */
  const runItem = command(WORK_BOARD.run, async ({ id, opts, record, shown, surface }: RunArgs) => {
    if (!workBoardEngine) return NO_ENGINE;
    const refused = (code: string): WorkItemRunResult => ({ status: "error", reason: code, reasonCode: code });
    if (!workBoardStore) return { status: "error", reason: "no-store" } satisfies WorkItemRunResult;
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return { status: "not_found" } satisfies WorkItemRunResult;
    if (existing.item.templateRunError === "template-run-not-found") return refused("template-run-not-found");
    if (existing.item.templateRunError) return { status: "error", reason: "invalid-template-run" } satisfies WorkItemRunResult;
    // A native receipt binds the exact launch request. The core mints the run source.
    let templateSource: RunAuthoritySource | undefined;
    if (opts?.template !== undefined) {
      const tuple = parseTemplateRunTuple(opts.template);
      if (tuple === null) return refused("invalid-input");
      if (!spend(record, WORK_BOARD.run, workBoardDecisionKey(WORK_BOARD.run, id, opts))) return refused("user-gesture-required");
      let cardRoot: string | undefined;
      if (tuple.projectRoot !== undefined) {
        // The registry root replaces whatever alias the renderer sent, as the attach handler does.
        const resolved = resolveAuthorizedWorkspaceProject(tuple.projectRoot);
        if (!resolved.authorized || !resolved.project) return refused("scope-not-authorised");
        cardRoot = resolved.project.projectRoot;
      }
      templateSource = { kind: "local-create-and-run", pin: tuple.pin, ...(cardRoot !== undefined ? { projectRoot: cardRoot } : {}) };
    }
    const result = await executeRun(workBoardEngine, id, surface, existing.item.projectRoot, opts?.agentName, templateSource);
    return { ran: shows(shown, existing.item) ? result : runNavigation(result) };
  });
  ipcMain.handle(WORK_BOARD.run, async (e, id: number, opts?: RunArgs["opts"], intent?: unknown) => {
    if (!admitHostRendererSender(e, WORK_BOARD.run)) return UNAUTHORIZED_FRAME;
    if (!isBoardOwnerFrame(e)) {
      auditUnauthorized(WORK_BOARD.run);
      return UNAUTHORIZED_FRAME;
    }
    const record = opts?.template === undefined ? undefined : takeDecisionIntent(e, WORK_BOARD.run, id, opts, intent);
    const surface = surfaceForContents(e.sender) ?? undefined;
    const reply = await shownTo(e, shown => runItem({ id, opts, record, shown, surface }), reply => "ran" in reply ? { ran: runNavigation(reply.ran) } : reply);
    return "ran" in reply ? reply.ran : reply;
  });

  // Steer a running execution (permission-decision-tree.md S→T). Only a sender-validated board-window main frame carrying a consumed local
  // keyboard gesture may steer; anything else is refused, never downgraded to another principal (contrast chat guide). The engine picks the
  // child from its own record and the text enters as host-fenced non-principal guidance, so the child's permissions do not widen.
  const steerRun = command(WORK_BOARD.steerRun, async ({ id, text, stage, record }: InputRecord & { id: number; text?: unknown; stage?: unknown }): Promise<WorkBoardSteerIpcResult | typeof NO_ENGINE> => {
    if (!workBoardEngine) return NO_ENGINE;
    if (!spend(record, WORK_BOARD.steerRun, [id, text, stage])) return GESTURE_REQUIRED;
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
    const { text: effective, redactedCount } = redactOutgoing(text);
    // A template run is steered by stage: the renderer names the stage and the engine resolves its live child from its own record, so a
    // renderer never picks a child. Anything but the exact `{ stageId }` shape is an ordinary steer.
    const named = exactRecord(stage, ["stageId"]);
    const result = named && isStageId(named.stageId) ? workBoardEngine.steerRun(id, effective, named.stageId) : workBoardEngine.steerRun(id, effective);
    if (!result.ok) return result;
    return redactedCount > 0 ? { ok: true, messageId: result.messageId, redactedCount } : { ok: true, messageId: result.messageId };
  });
  const redactOutgoing = (raw: string) => {
    let redactedCount = 0;
    const text = sanitizeOutgoingInput(deps.settingsService, (event) => {
      if (event.kind === "privacy.redacted") redactedCount += event.count;
    }, raw);
    return { text, redactedCount };
  };
  ipcMain.handle(WORK_BOARD.steerRun, async (e, id: number, text: unknown, stage?: unknown) => {
    if (!admitHostRendererSender(e, WORK_BOARD.steerRun)) return UNAUTHORIZED_FRAME;
    // The same owner check as starting the run: a board window's main frame, never a subframe or another webContents. It precedes
    // the item lookup so a non-owner frame learns nothing about which items exist.
    if (!isBoardOwnerFrame(e)) {
      auditUnauthorized(WORK_BOARD.steerRun);
      return UNAUTHORIZED_FRAME;
    }
    const record = takeInput(e, WORK_BOARD.steerRun, [id, text, stage]);
    return record ? steerRun({ id, text, stage, record }) : GESTURE_REQUIRED;
  });

  // The user's work approval of a stored plan (permission-decision-tree.md "Work approvals"): a user action on a host work object, outside
  // the tool tree. Same boundary as steer: a sender-validated board-window main frame with a consumed local gesture, refused
  // otherwise. The renderer names the run and the hash of the plan it showed, never the plan text; the engine checks both against the
  // stored item inside the board lock, stores the decision, and only then continues the run. A continuing run broadcasts its own
  // started/finished pair (`resumed`), so the board keeps the planning turns it already has.
  const decidePlan = command(WORK_BOARD.decidePlan, async ({ id, input, record, surface }: StageDecisionArgs & { surface?: SurfaceRef }): Promise<WorkPlanDecideIpcResult | typeof NO_ENGINE> => {
    if (!workBoardEngine) return NO_ENGINE;
    if (!spend(record, WORK_BOARD.decidePlan, workBoardDecisionKey(WORK_BOARD.decidePlan, id, input))) return GESTURE_REQUIRED;
    if (typeof id !== "number" || !Number.isInteger(id)) return { ok: false, reason: "invalid-input" };
    const parsed = parseDecidePlanInput(input);
    if (parsed === null) return { ok: false, reason: "invalid-input" };
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return { ok: false, reason: "not_found" };
    if (existing.item.templateRunError) return { ok: false, reason: "invalid-template-run" };
    // Bound the note before redaction does any work on it; the engine checks the redacted note again.
    if (parsed.note !== undefined && parsed.note.length > MAX_PLAN_NOTE_LENGTH) return { ok: false, reason: "note_too_long" };
    const note = parsed.note === undefined ? undefined : redactOutgoing(parsed.note);
    const outcome = await workBoardEngine.decidePlan(
      id,
      { runId: parsed.runId, planHash: parsed.planHash, decision: parsed.decision, ...(note ? { note: note.text } : {}) },
      { approvalSurface: surface ?? null },
    );
    if (!outcome.result.ok) return outcome.result;
    logPermissionEvent("work_board_decision", {
      itemId: id, operation: "decide-plan", decision: parsed.decision, outcome: outcome.result.status,
    });
    announceItem(id, "updated");
    if (outcome.continuation) {
      announceRun("workRunStarted", { itemId: id, resumed: true });
      void outcome.continuation.then(
        (result) => announceRun("workRunFinished", { itemId: id, status: result.status }),
        (err: unknown) => announceFailure(id, errorMessage(err), existing.item.projectRoot),
      );
    }
    return note?.redactedCount ? { ...outcome.result, redactedCount: note.redactedCount } : outcome.result;
  });

  /** The work-approval boundary every decision shares: a validated sender, the board window's main frame and a consumed local gesture. */
  const handleDecision = <R>(channel: WorkBoardDecisionChannel, decide: (args: StageDecisionArgs & { surface?: SurfaceRef }) => Promise<R>) => {
    ipcMain.handle(channel, async (e, id: unknown, input: unknown, intent?: unknown) => {
      if (!admitHostRendererSender(e, channel)) return UNAUTHORIZED_FRAME;
      if (!isBoardOwnerFrame(e)) {
        auditUnauthorized(channel);
        return UNAUTHORIZED_FRAME;
      }
      const record = takeDecisionIntent(e, channel, id, input, intent);
      return record ? decide({ id, input, record, shown: shownProject(e), surface: surfaceForContents(e.sender) ?? undefined }) : GESTURE_REQUIRED;
    });
  };
  handleDecision(WORK_BOARD.decidePlan, decidePlan);

  /** Spends the input and finds an item this window may see. Returns the refusal, or null when the caller may go on. A decision about an
   * output keeps the record: the engine spends it in the write itself. */
  const stageDecisionRefusal = async (channel: WorkBoardDecisionChannel, { id, input, record, shown }: StageDecisionArgs) => {
    if (!workBoardEngine) return NO_ENGINE;
    const stage = channel === WORK_BOARD.decideStage ? parseDecideStageInput(input) : null;
    const decidesOutput = channel === WORK_BOARD.retryOutput || (stage?.decision === "approve" && stage.outputHash !== undefined);
    if (!decidesOutput && !spend(record, channel, workBoardDecisionKey(channel, id, input))) return GESTURE_REQUIRED;
    if (typeof id !== "number" || !Number.isInteger(id)) return { ok: false as const, reason: "invalid-input" as const };
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found") return { ok: false as const, reason: "not_found" as const };
    if (decidesOutput && !shows(shown, existing.item)) return { ok: false as const, reason: "not_found" as const };
    return null;
  };

  // The user's decision at a stage gate of a template run: the same boundary as decide-plan. The renderer names the run, the stage, the
  // attempt and the hash of the output it showed, never the output; the engine checks each against the stored run before anything changes.
  handleDecision(WORK_BOARD.decideStage, command(WORK_BOARD.decideStage, async (args: StageDecisionArgs): Promise<StageGateDecideIpcResult | typeof NO_ENGINE> => {
    const refusal = await stageDecisionRefusal(WORK_BOARD.decideStage, args);
    if (refusal !== null) return refusal;
    const parsed = parseDecideStageInput(args.input);
    if (parsed === null || !workBoardEngine) return { ok: false, reason: "invalid-input" };
    // Bound the note before redaction does any work on it; the engine checks the redacted note again.
    if (parsed.note !== undefined && parsed.note.length > MAX_PLAN_NOTE_LENGTH) return { ok: false, reason: "note_too_long" };
    const id = args.id as number;
    const note = parsed.note === undefined ? undefined : redactOutgoing(parsed.note);
    const { note: _sent, ...bound } = parsed;
    const decidesOutput = parsed.decision === "approve" && parsed.outputHash !== undefined;
    const result = await workBoardEngine.decideStageGate(id, { ...bound, ...(note ? { note: note.text } : {}) },
      decidesOutput && args.record ? { kind: "local-desktop", receipt: args.record } : undefined);
    if (!result.ok) return result;
    // The decision only; the note body stays on the item.
    logPermissionEvent("work_board_decision", {
      itemId: id, operation: "decide-stage", decision: parsed.decision, outcome: result.status,
    });
    announceItem(id, "updated");
    announceApprovals();
    return note?.redactedCount ? { ...result, redactedCount: note.redactedCount } : result;
  }));

  handleDecision(WORK_BOARD.decideJoin, command(WORK_BOARD.decideJoin, async (args: StageDecisionArgs): Promise<StageJoinDecideIpcResult | typeof NO_ENGINE> => {
    const refusal = await stageDecisionRefusal(WORK_BOARD.decideJoin, args);
    if (refusal !== null) return refusal;
    const record = exactRecord(args.input, ["runId", "joinId", "conflictHash", "generation", "decision"]);
    const binding = parseJoinBinding(record);
    const decision = record?.decision;
    if (!binding || !workBoardEngine || (decision !== "retry_merge" && decision !== "reject")) return { ok: false, reason: "invalid-input" };
    const id = args.id as number;
    const result = await workBoardEngine.decideStageJoin(id, { ...binding, decision });
    if (!result.ok) return result;
    logPermissionEvent("work_board_decision", { itemId: id, operation: "decide-join", decision });
    announceItem(id, "updated");
    announceApprovals();
    return result;
  }));

  const openPath = desktopCalls.request("core", "ui/openPath", async ({ path }) => {
    try { return await shell.openPath(path) === ""; }
    catch { return false; }
  });
  handleDecision(WORK_BOARD.openJoin, command(WORK_BOARD.openJoin, async (args: StageDecisionArgs) => {
    const refusal = await stageDecisionRefusal(WORK_BOARD.openJoin, args);
    if (refusal !== null) return refusal;
    const binding = parseJoinBinding(exactRecord(args.input, ["runId", "joinId", "conflictHash", "generation"]));
    if (!binding || !workBoardEngine) return { ok: false as const, reason: "invalid-input" as const };
    return workBoardEngine.openStageJoin(args.id as number, binding, path => openPath({ deadlineMs: OPEN_PATH_DEADLINE_MS, path }));
  }));

  handleDecision(WORK_BOARD.retryOutput, command(WORK_BOARD.retryOutput, async (args: StageDecisionArgs): Promise<StageOutputRetryIpcResult | typeof NO_ENGINE> => {
    const refusal = await stageDecisionRefusal(WORK_BOARD.retryOutput, args);
    if (refusal !== null) return refusal;
    const binding = exactRecord(args.input, ["runId", "stageId", "attempt", "outputId", "outputHash"]);
    if (!binding || !args.record || !workBoardEngine) return { ok: false, reason: "invalid-input" };
    const { runId, stageId, attempt, outputId, outputHash } = binding;
    if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId) || !isStageId(stageId) || !isTemplateId(outputId)
      || !isStageAttempt(attempt)
      || typeof outputHash !== "string" || !PLAN_HASH_PATTERN.test(outputHash)) return { ok: false, reason: "invalid-input" };
    return workBoardEngine.retryOutput(args.id as number, { runId, stageId, attempt, outputId, outputHash }, args.record);
  }));

  handleDecision(WORK_BOARD.retryStage, command(WORK_BOARD.retryStage, async (args: StageDecisionArgs): Promise<StageRetryIpcResult | typeof NO_ENGINE> => {
    const refusal = await stageDecisionRefusal(WORK_BOARD.retryStage, args);
    if (refusal !== null) return refusal;
    const record = exactRecord(args.input, ["runId", "stageId", "attempt"]);
    if (!record || !workBoardEngine || typeof record.runId !== "string" || !RUN_ID_PATTERN.test(record.runId) || !isStageId(record.stageId)
      || typeof record.attempt !== "number" || !Number.isSafeInteger(record.attempt) || record.attempt < 1) return { ok: false, reason: "invalid-input" };
    const id = args.id as number;
    const result = await workBoardEngine.retryStage(id, { runId: record.runId, stageId: record.stageId, attempt: record.attempt });
    if (!result.ok) return result;
    logPermissionEvent("work_board_decision", { itemId: id, operation: "retry-stage", outcome: "retried" });
    announceItem(id, "updated");
    return result;
  }));

  // Stop a running execution through the ordinary sub-agent interrupt; the run settles as `cancelled`. Same gate as steer.
  const cancelRun = command(WORK_BOARD.cancelRun, async ({ id, record }: InputRecord & { id: number }): Promise<WorkBoardCancelIpcResult | typeof NO_ENGINE> => {
    if (!workBoardEngine) return NO_ENGINE;
    if (!spend(record, WORK_BOARD.cancelRun, id)) return GESTURE_REQUIRED;
    if ((await loadAuthorizedItem(id)).status !== "found") return { ok: false, reason: "not-found" };
    return workBoardEngine.cancelRun(id);
  });
  ipcMain.handle(WORK_BOARD.cancelRun, async (e, id: number, intent?: unknown) => {
    if (!admitHostRendererSender(e, WORK_BOARD.cancelRun)) return UNAUTHORIZED_FRAME;
    // The same owner check as starting the run, before the item lookup, so a non-owner frame learns nothing about which items exist.
    if (!isBoardOwnerFrame(e)) {
      auditUnauthorized(WORK_BOARD.cancelRun);
      return UNAUTHORIZED_FRAME;
    }
    const record = intent === undefined ? takeInput(e, WORK_BOARD.cancelRun, id) : undefined;
    return record ? cancelRun({ id, record }) : GESTURE_REQUIRED;
  });

  // Preserve the reporter's ok/empty result and map provider failure to the public error envelope.
  type ReportInput = { date?: string; weekIso?: string; weekOffset?: number; projectRoot?: string; includeUnscoped?: boolean };
  const briefingOf = (kind: unknown): WorkBoardBriefingKind => kind === "weekly" ? "weekly" : "daily";
  const projectRefusal = (kind: unknown) => ({ status: "error" as const, kind: briefingOf(kind), reason: PROJECT_NOT_ALLOWED_REASON });
  const generateReport = command(WORK_BOARD.generateReport, async ({ kind, input, shown }: { kind?: unknown; input?: ReportInput; shown?: string }) => {
    if (!workBoardReport) return NO_REPORTER;
    if (input !== undefined && !exactRecord(input, ["date", "weekIso", "weekOffset", "projectRoot", "includeUnscoped"])) return { ok: false as const, error: "invalid-input" };
    const filter = normalizeProjectListFilter(input);
    if (!isShownWorkBoardProject(shown, filter.projectRoot)) return projectRefusal(kind);
    try {
      return await workBoardReport.generate(briefingOf(kind), filter);
    } catch (err) {
      return { status: "error" as const, kind: briefingOf(kind), reason: errorMessage(err) };
    }
  });
  ipcMain.handle(WORK_BOARD.generateReport, async (e, kind: unknown, input?: ReportInput) => {
    if (!admitHostRendererSender(e, WORK_BOARD.generateReport)) return UNAUTHORIZED_FRAME;
    return shownTo(e, shown => generateReport({ kind, input, shown }), reply => "status" in reply ? projectRefusal(kind) : reply);
  });

  const runTranscript = command(WORK_BOARD.runTranscript, async ({ id, runId, shown }: ItemArgs & { runId: string }) => {
    // Validate run UUIDs before interpolating transcript paths to prevent traversal.
    if (typeof runId !== "string" || !/^[A-Za-z0-9_-]+$/.test(runId)) return { events: [] };
    if (!workBoardStore) return { events: [] };
    const existing = await loadAuthorizedItem(id);
    if (existing.status !== "found" || !shows(shown, existing.item)) return { events: [] };
    return { events: await readRunTranscript(createDirStorage(workBoardStorageRoot()), id, runId) };
  });
  ipcMain.handle(WORK_BOARD.runTranscript, async (e, id: number, runId: string) => {
    if (!admitHostRendererSender(e, WORK_BOARD.runTranscript)) return UNAUTHORIZED_FRAME;
    return shownTo(e, shown => runTranscript({ id, runId, shown }), reply => "events" in reply ? { events: [] } : reply);
  });

  // Resolve the active project when accepting; unscoped proposals do not choose project identity.
  const acceptProposal = command(WORK_BOARD.acceptProposal, async ({ proposalId, projectRoot }: { proposalId?: unknown; projectRoot?: string }) => {
    if (!workBoardStore) return NO_STORE;
    if (typeof proposalId !== "string" || proposalId.length === 0) {
      return { status: "invalid" as const, reason: "proposalId is required" };
    }
    const resolved = resolveAuthorizedWorkspaceProject(projectRoot);
    if (!resolved.authorized || !resolved.project) {
      return { status: "invalid" as const, reason: PROJECT_NOT_ALLOWED_REASON };
    }
    const result = await workBoardStore.acceptProposal(proposalId, {
      projectRoot: resolved.project.projectRoot,
      projectName: resolved.project.projectName,
    });
    if (result.status === "accepted") announceItem(result.itemId, "created");
    return result;
  });
  ipcMain.handle(WORK_BOARD.acceptProposal, async (e, proposalId: unknown, projectRoot?: string) =>
    admitHostRendererSender(e, WORK_BOARD.acceptProposal) ? acceptProposal({ proposalId, projectRoot }) : UNAUTHORIZED_FRAME);

  const dismissProposal = command(WORK_BOARD.dismissProposal, async ({ proposalId }: { proposalId: string }) =>
    workBoardStore ? workBoardStore.dismissProposal(proposalId) : NO_STORE);
  ipcMain.handle(WORK_BOARD.dismissProposal, async (e, proposalId: string) =>
    admitHostRendererSender(e, WORK_BOARD.dismissProposal) ? dismissProposal({ proposalId }) : UNAUTHORIZED_FRAME);

  // Briefing surveys through a read-only child and creates proposals rather than executing work.
  type BriefingArgs = { kind?: unknown; projectRoot?: string; shown?: string; surface?: SurfaceRef };
  const runBriefing = command(WORK_BOARD.runBriefing, async ({ kind, projectRoot, shown, surface }: BriefingArgs): Promise<WorkBoardBriefingResult | typeof NO_ENGINE> => {
    if (!workBoardEngine) return NO_ENGINE;
    const { authorized, project } = resolveAuthorizedWorkspaceProject(projectRoot);
    if (!authorized || !project || !isShownWorkBoardProject(shown, project.projectRoot)) return projectRefusal(kind);
    try {
      return await workBoardEngine.runBriefing(briefingOf(kind), {
        projectRoot: project.projectRoot, includeUnscoped: project.isDefault === true, approvalSurface: surface ?? null,
      });
    } catch (err) {
      return { status: "error", kind: briefingOf(kind), reason: errorMessage(err) };
    }
  });
  ipcMain.handle(WORK_BOARD.runBriefing, async (e, kind: unknown, projectRoot?: string) => {
    if (!admitHostRendererSender(e, WORK_BOARD.runBriefing)) return UNAUTHORIZED_FRAME;
    if (!isBoardOwnerFrame(e)) {
      auditUnauthorized(WORK_BOARD.runBriefing);
      return UNAUTHORIZED_FRAME;
    }
    const surface = surfaceForContents(e.sender) ?? undefined;
    return shownTo(e, shown => runBriefing({ kind, projectRoot, shown, surface }), reply => "status" in reply ? projectRefusal(kind) : reply);
  });
}
