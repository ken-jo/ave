import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import { CHANNELS } from "../../contract/app-contract.js";
import { SHA256_HEX } from "../../lib/hex-digest-equal.js";
import { mainWindowForContents } from "../../main/app-state.js";
import { isAuthorizedWorkspaceProjectRoot } from "../../main/project-root-authorization.js";
import { isSkillMemoryProposalCurrent } from "../../memory/skill-memory-service.js";
import { createCoreCommands } from "../core-command.js";
import { type SecuritySettingsDecision, securitySettingsGestures } from "../security-settings-gesture.js";
import { auditUnauthorized, UNAUTHORIZED_FRAME, validateHostRendererSender } from "../gated.js";
import { InputAttestationError } from "../../shared/chat-origin.js";
import type { SkillMemoryApi } from "../../shared/skill-memory-types.js";
import type { IpcDeps } from "../types.js";

const Hash = z.string().regex(SHA256_HEX);
const Id = z.uuid();
const Decision = z.union([
  z.object({ action: z.enum(["apply", "reject", "delete"]), scopeId: Hash, lessonId: Id, digest: Hash }).strict(),
  z.object({ action: z.literal("undo"), scopeId: Hash, changeId: Id, digest: Hash }).strict(),
]);

function isSkillMemoryOwnerFrame(event: IpcMainInvokeEvent): boolean {
  return validateHostRendererSender(event) && !!event.sender && !event.sender.isDestroyed()
    && event.senderFrame === event.sender.mainFrame;
}

export function isAttendedSkillMemoryOwner(event: IpcMainInvokeEvent): boolean {
  return isSkillMemoryOwnerFrame(event) && mainWindowForContents(event.sender)?.isFocused() === true;
}

export function registerSkillMemoryHandlers(deps: IpcDeps): void {
  const { list, decide } = CHANNELS.skillMemory;
  const { command } = createCoreCommands();
  const skillMemory = () => deps.conversationLoop.deps?.skillMemory;

  const readGroups = command(list, async (): Promise<Awaited<ReturnType<SkillMemoryApi["list"]>>> => {
    try {
      const service = skillMemory();
      if (!service) return { ok: false };
      const review = service.ensureReviewAvailable();
      const groups = await service.store.listCurrent(async (scope, fingerprint) =>
        isAuthorizedWorkspaceProjectRoot(scope.projectRoot)
        && isSkillMemoryProposalCurrent(scope, fingerprint, await deps.skillStore?.load(scope.skill)));
      return { ok: true, groups, review };
    } catch { return { ok: false }; }
  });
  ipcMain.handle(list, (event, ...args: unknown[]) => {
    if (!isSkillMemoryOwnerFrame(event)) {
      auditUnauthorized(list);
      return UNAUTHORIZED_FRAME;
    }
    return args.length > 0 ? { ok: false } : readGroups({});
  });

  const commit = command(decide, async ({ decision, record }: { decision: z.infer<typeof Decision>; record: SecuritySettingsDecision }) => {
    const current = skillMemory()?.store;
    if (!current) return { ok: false };
    const operation = { channel: decide, payload: decision };
    try {
      const group = decision.action === "apply" || decision.action === "delete"
        ? current.list().find(group => group.scope.id === decision.scopeId) : undefined;
      const stagedDeletion = decision.action === "delete" && group?.staged.some(lesson =>
        lesson.id === decision.lessonId && lesson.digest === decision.digest);
      const skill = group && (decision.action === "apply" || stagedDeletion)
        ? await deps.skillStore?.load(group.scope.skill) : undefined;
      let redeemed = false;
      return { ok: await current.decide(decision, (scope, lesson, deletingStaged) => {
        // Asked at every write: a transient rename retry stays within this decision, and the window must still stand behind it.
        if (!securitySettingsGestures.stands(record, operation)) return false;
        if (decision.action === "apply" && (!isAuthorizedWorkspaceProjectRoot(scope.projectRoot)
          || !isSkillMemoryProposalCurrent(scope, lesson.fingerprint, skill))) return false;
        if (deletingStaged && (!stagedDeletion || (isAuthorizedWorkspaceProjectRoot(scope.projectRoot)
          && isSkillMemoryProposalCurrent(scope, lesson.fingerprint, skill)))) return false;
        redeemed ||= !(securitySettingsGestures.redeemSurface(record, operation) instanceof InputAttestationError);
        return redeemed;
      }) };
    } catch { return { ok: false }; }
  });
  ipcMain.handle(decide, (event, raw: unknown, ...extra: unknown[]) => {
    if (!isAttendedSkillMemoryOwner(event)) {
      auditUnauthorized(decide);
      return UNAUTHORIZED_FRAME;
    }
    const parsed = Decision.safeParse(raw);
    if (!parsed.success || extra.length) return { ok: false };
    const operation = { channel: decide, payload: parsed.data };
    const proof = securitySettingsGestures.consume(event.sender, operation);
    const record = proof && securitySettingsGestures.attest({ surface: event.sender, proof }, operation);
    return record ? commit({ decision: parsed.data, record }) : { ok: false };
  });
}
