import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import { attachWorkflowSchedule } from "../main/workflow-schedule-attachment.js";
import { parseScheduleAttachmentRequest } from "../work-board/schedule-attachment-input.js";
import { parseTemplateConfirmInput } from "../work-board/work-decision-input.js";
import { mintHostDecisionProof } from "../main/workflow-template-decision.js";
import { createToolEffectResolver } from "../permissions/tool-effect-evidence.js";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { UNAUTHORIZED_FRAME, auditUnauthorized, admitHostRendererSender } from "./gated.js";
import { createCoreCommands } from "./core-command.js";
import { announceStateChange } from "./state-changes.js";
import type { IpcDeps } from "./types.js";
import { WORK_BOARD } from "../shared/ipc-channels.js";
import { type SecuritySettingsDecision, securitySettingsGestures } from "./security-settings-gesture.js";
import { InputAttestationError } from "../shared/chat-origin.js";
import { workBoardDecisionKey } from "../shared/work-board-decision-intent.js";
import { isWorkflowTemplateProposalId } from "../shared/workflow-template-types.js";
import { isTemplateId, parseTemplateDraft, requireTemplate, WorkflowTemplateError } from "../work-board/template-graph.js";
import { resolveAuthorizedWorkspaceProject } from "../main/project-root-authorization.js";
import type { TemplateScope, WorkflowTemplateIpcResult } from "../shared/workflow-template-types.js";

type Store = NonNullable<IpcDeps["workflowTemplateStore"]>;
type InputRecord = { record?: SecuritySettingsDecision };

const refusalOf = (error: unknown): Extract<WorkflowTemplateIpcResult<never>, { ok: false }> => ({
  ok: false,
  ...(error instanceof WorkflowTemplateError && error.refusals ? { refusals: error.refusals } : {}),
  error: error instanceof WorkflowTemplateError || error instanceof TemplateGestureError || error instanceof TemplateFrameError
    || error instanceof TemplateStoreUnavailableError ? error.code : "storage-error",
});

export function registerWorkflowTemplateHandlers(
  deps: IpcDeps,
  isBoardOwnerFrame: (event: IpcMainInvokeEvent) => boolean,
  takeConfirmation: (event: IpcMainInvokeEvent, channel: typeof WORK_BOARD.templateConfirm, id: unknown, input: unknown, token: unknown) => SecuritySettingsDecision | undefined,
): void {
  const store = deps.workflowTemplateStore;
  store?.changed.subscribe(() => announceStateChange(deps, { change: "workTemplates" }));
  const authorizedScope = (scope: TemplateScope): boolean => {
    if (scope.kind === "all") return true;
    const resolved = resolveAuthorizedWorkspaceProject(scope.projectRoot);
    return resolved.authorized && resolved.project !== null;
  };
  const checkReviewedScope = (scope: TemplateScope): void => {
    if (scope.kind === "project") {
      const resolved = resolveAuthorizedWorkspaceProject(scope.projectRoot);
      requireTemplate(resolved.authorized && resolved.project?.projectRoot === scope.projectRoot, "scope-not-authorised");
    }
  };
  const loadProposal = (id: string) => {
    requireTemplate(store, "template-not-found");
    const proposal = store.getProposal(id);
    checkReviewedScope(proposal.draft.scope);
    return proposal;
  };
  const load = async (id: unknown) => {
    requireTemplate(isTemplateId(id));
    requireTemplate(store, "template-not-found");
    const record = await store.get(id);
    requireTemplate(authorizedScope(record.template.scope), "template-not-found"); return record;
  };
  const { command } = createCoreCommands();
  /** `admit` is main's part: it checks the call and the input and names what crosses. `run` is the core's. */
  const handle = <A extends object, T>(channel: string, admit: (event: IpcMainInvokeEvent, ...args: unknown[]) => A, run: (store: Store, args: A) => Promise<T>) => {
    const ask = command(channel, async (args: A): Promise<WorkflowTemplateIpcResult<T>> => {
      if (!store) return { ok: false, error: "no-store" };
      try { return { ok: true, value: await run(store, args) }; } catch (error) { return refusalOf(error); }
    });
    ipcMain.handle(channel, async (event, ...values: unknown[]) => {
      if (!admitHostRendererSender(event, channel)) return { ...UNAUTHORIZED_FRAME, ok: false };
      let args: A;
      try { args = admit(event, ...values); } catch (error) { return refusalOf(error); }
      return ask(args);
    });
  };
  const requireOwnerFrame = (event: IpcMainInvokeEvent, channel: string) => {
    if (!isBoardOwnerFrame(event)) {
      auditUnauthorized(channel);
      throw new TemplateFrameError();
    }
  };
  const spend = (record: SecuritySettingsDecision | undefined, channel: string, payload: unknown, refused = new TemplateGestureError()) => {
    if (!record || securitySettingsGestures.redeemSurface(record, { channel, payload }) instanceof InputAttestationError) throw refused;
  };
  const takeInput = (event: IpcMainInvokeEvent, channel: string, payload: unknown, kind?: "keyboard") => {
    const proof = securitySettingsGestures.consume(event.sender, { channel, payload }, kind);
    const record = proof && securitySettingsGestures.attest({ surface: event.sender, proof }, { channel, payload });
    if (!record) throw new TemplateGestureError(kind && "user-keyboard-required");
    return record;
  };

  handle(WORK_BOARD.templateList, (_event, ...args) => { requireTemplate(args.length === 0); return {}; },
    async store => (await store.list()).filter(t => authorizedScope(t.scope)));
  handle(WORK_BOARD.templateGet, (_event, id, ...args) => { requireTemplate(args.length === 0); return { id }; }, (_store, { id }) => load(id));
  handle(WORK_BOARD.templateProposalGet, (_event, id, ...args) => {
    requireTemplate(args.length === 0 && isWorkflowTemplateProposalId(id));
    return { id };
  }, async (_store, { id }) => loadProposal(id));
  handle(WORK_BOARD.templateDraft, (_event, id, raw, ...args) => {
    requireTemplate(args.length === 0 && (id === null || isTemplateId(id)));
    return { id: id as string | null, input: parseTemplateDraft(raw) };
  }, async (store, { id, input }) => {
    if (input.scope.kind === "project") {
      const resolved = resolveAuthorizedWorkspaceProject(input.scope.projectRoot);
      requireTemplate(resolved.authorized && resolved.project, "scope-not-authorised");
      input.scope = { kind: "project", projectRoot: resolved.project.projectRoot };
    }
    if (id !== null) await load(id);
    return store.draft(id, input);
  });
  handle(WORK_BOARD.templateAttachSchedule, (event, raw, ...args): InputRecord & { raw: unknown } => {
    requireTemplate(args.length === 0 && parseScheduleAttachmentRequest(raw));
    requireOwnerFrame(event, WORK_BOARD.templateAttachSchedule);
    return { raw, record: takeInput(event, WORK_BOARD.templateAttachSchedule, raw, "keyboard") };
  }, async (store, { raw, record }) => {
    const request = parseScheduleAttachmentRequest(raw);
    requireTemplate(request);
    spend(record, WORK_BOARD.templateAttachSchedule, raw, new TemplateGestureError("user-keyboard-required"));
    const routines = deps.routinesStore;
    if (!routines) throw new TemplateStoreUnavailableError();
    const { attachment: result } = await attachWorkflowSchedule(store, routines, request,
      createToolEffectResolver(deps.toolRegistry), () => mintHostDecisionProof("local-desktop"));
    logPermissionEvent("template_schedule_attached", { sessionId: permissionLogId(`work-board:${result.templateId}`, "session") });
    return result;
  });
  handle(WORK_BOARD.templateDetachSchedule, (event, id, ...args): InputRecord & { id: string } => {
    requireTemplate(args.length === 0 && isTemplateId(id));
    requireOwnerFrame(event, WORK_BOARD.templateDetachSchedule);
    return { id, record: takeInput(event, WORK_BOARD.templateDetachSchedule, id) };
  }, async (store, { id, record }) => {
    spend(record, WORK_BOARD.templateDetachSchedule, id);
    const attachment = await store.getAttachment(id); requireTemplate(attachment, "template-not-found");
    const proof = mintHostDecisionProof("local-desktop");
    const routines = deps.routinesStore;
    if (!routines) throw new TemplateStoreUnavailableError();
    return routines.withTemplateSchedule(attachment.scheduleId, async (remove) => {
      if (!await store.detachSchedule(id, proof)) return false;
      logPermissionEvent("template_schedule_detached", { sessionId: permissionLogId(`work-board:${attachment.templateId}`, "session"), attachmentId: permissionLogId(id, "uuid") });
      await remove();
      return true;
    });
  });
  handle(WORK_BOARD.templateConfirm, (event, id, raw, intent, ...args): InputRecord & { id: string; raw: unknown } => {
    requireTemplate(args.length === 0 && isTemplateId(id) && parseTemplateConfirmInput(raw));
    requireOwnerFrame(event, WORK_BOARD.templateConfirm);
    const record = takeConfirmation(event, WORK_BOARD.templateConfirm, id, raw, intent);
    if (!record) throw new TemplateGestureError();
    return { id, raw, record };
  }, async (store, { id, raw, record }) => {
    const input = parseTemplateConfirmInput(raw);
    requireTemplate(input);
    spend(record, WORK_BOARD.templateConfirm, workBoardDecisionKey(WORK_BOARD.templateConfirm, id, raw));
    const proposalId = isWorkflowTemplateProposalId(id) ? id : undefined;
    const draft = proposalId ? loadProposal(proposalId).draft : (await load(id)).draft;
    if (!proposalId && draft) checkReviewedScope(draft.scope);
    const result = await store.confirmDraft(id, input, {
      who: "user", origin: "local-desktop", ...(draft?.scope.kind === "project" && { checkReviewedScope }),
    }, createToolEffectResolver(deps.toolRegistry));
    const { version } = result;
    logPermissionEvent("template_confirmed", { proposalId: permissionLogId(proposalId, "workflow-proposal"), templateId: permissionLogId(version.templateId, "uuid"),
      version: version.version, graphHash: permissionLogId(version.graphHash, "graph-hash"), origin: "local-desktop", });
    return result;
  });
  handle(WORK_BOARD.templateArchive, (_event, id, ...args) => { requireTemplate(args.length === 0); return { id }; }, async (store, { id }) => {
    const record = await load(id);
    await store.archive(record.template.id);
    return null;
  });
}
class TemplateGestureError extends Error {
  constructor(readonly code: "user-gesture-required" | "user-keyboard-required" = "user-gesture-required") {
    super(code === "user-keyboard-required" ? "A desktop keyboard gesture is required" : "A desktop user gesture is required");
  }
}
class TemplateFrameError extends Error { readonly code = "unauthorized-frame"; }
class TemplateStoreUnavailableError extends Error { readonly code = "no-store"; }
