import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import { AveHomeConfigurationRefusedWriteError, aveHome, isAveHomeConfigurationRefused } from "../shared/ave-home.js";
import { exactCanonicalStringify } from "../shared/exact-json.js";
import { HOME_FOLDER_REFUSED, isSessionOnlyApprovalMemoryScope } from "../shared/permissions-events.js";
import type { ApprovalGate } from "./approval-gate.js";
import type { ApprovalPersistenceGuard } from "./approval-persistence-guard.js";
import { planApprovalCardRule, saveApprovalCardRule } from "./approval-rule-save.js";
import { isRemoteSurface, type SurfaceRef } from "./approval-surface-registry.js";
import type { PermissionManager } from "./permission-manager.js";
import { ProjectRuleScopeChangedError } from "./rules/project-rule-files.js";
import { RunGrantError, runGrantKeyOfSession } from "./run-grants.js";
import { approvalCacheKeyIdentity, canonicalStringify, getUserApprovalGeneration, recordApproval } from "./user-approval-store.js";

export function payloadRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

const UNAUTHORIZED_FRAME = { ok: false, error: "unauthorized-frame" } as const;

/** Saves what an approval card's answer remembers. Every surface that answers cards uses this one function. */
export function createCardAnswerRecorder({ approvalGate, conversationLoop, configChanged }: {
  approvalGate: ApprovalGate | undefined;
  conversationLoop: { readonly permissionManager?: PermissionManager };
  configChanged: () => void;
}) {
  return async (body: Record<string, unknown>, surface: SurfaceRef | undefined) => {
    const scope = body.scope;
    const decision = body.decision ?? "allow";
    const displayedVerdictAtApproval = body.verdictAtApproval;
    const readjudicate = body.readjudicate === true;
    const nlJustification = body.nlJustification;
    const args = body.args;
    // Bind approval identity and input to the host's pending requestId; renderer-supplied identity would permit cache-key spoofing.
    // Accept only decision metadata after the fresh-user-intent gate.
    const requestId = body.requestId;
    if (typeof requestId !== "string" || requestId.length === 0) {
      return { ok: false, error: "invalid-request-id", message: "user-approval record: requestId required (server-side ApprovalRequest binding)" };
    }
    if (
      typeof args !== "string" ||
      (decision !== "allow" && decision !== "deny") ||
      (scope !== "session" && scope !== "run" && scope !== "persistent" && scope !== "global") ||
      (displayedVerdictAtApproval !== "low" && displayedVerdictAtApproval !== "medium" && displayedVerdictAtApproval !== "high")
      || (body.readjudicate !== undefined && body.readjudicate !== true)
    ) {
      return { ok: false, error: "invalid-payload", message: "user-approval record: invalid payload" };
    }
    if (decision === "deny" && (scope === "session" || scope === "run")) {
      return { ok: false, error: "deny-requires-persistent-scope", message: "Exact deny decisions are managed persistently in Settings" };
    }
    // Server-side SOT lookup. If the approval already resolved/timed out or never existed, reject; we
    // never silently create an orphan entry that the renderer can later use to fish for memory hits.
    const snapshot = approvalGate?.getRequestSnapshot(requestId) ?? null;
    if (!approvalGate || !snapshot) {
      return { ok: false, error: "no-such-request", message: "user-approval record: no in-flight ApprovalRequest for requestId" };
    }
    if (!approvalGate.canAccessRendererRequest(requestId, surface, "desk")) return UNAUTHORIZED_FRAME;
    const capturedAuthority = approvalGate.capturePendingRequestAuthority(requestId);
    const authorityUnavailable = { ok: false, error: "no-such-request", message: "Approval authority is unavailable" } as const;
    if (!capturedAuthority) return authorityUnavailable;
    const rulePayload = body.rule === undefined ? undefined : payloadRecord(body.rule);
    // The card there offers neither; see `cardFor` in the approval gate.
    const connection = isRemoteSurface(surface) ? approvalGate.connectionHolding(requestId, surface) : undefined;
    if (isRemoteSurface(surface) && (rulePayload?.pattern !== undefined
      || (connection !== undefined && decision === "allow" && scope !== "session" && scope !== "run"))) {
      return { ok: false, error: "only-at-this-computer", message: "This choice is made at the computer itself" };
    }
    const isShellRuleSave = rulePayload !== undefined && snapshot.shellRule !== undefined;
    const isControllerCurrent = () => capturedAuthority.controller.isCurrent() && approvalGate.canAccessRendererRequest(requestId, surface, "desk");
    const settleChangedProjectScope = () => {
      if (!isControllerCurrent() || !approvalGate.mayRecordFrom(requestId, surface)) return authorityUnavailable;
      return approvalGate.cancelPendingRequest(requestId, snapshot.sessionId, "project-scope-changed")
        ? { ok: false, error: "project-scope-changed" } as const
        : authorityUnavailable;
    };
    const guardFor = (controller: ApprovalPersistenceGuard): ApprovalPersistenceGuard => ({
      refresh: controller.refresh,
      isCurrent: () => {
        if (!controller.isCurrent()) return false;
        if (capturedAuthority.isWorkingDirectoryCurrent()) return true;
        if (isShellRuleSave) throw new ProjectRuleScopeChangedError();
        return false;
      },
    });
    const authority = guardFor({ refresh: capturedAuthority.controller.refresh, isCurrent: isControllerCurrent });
    // A card the pending-answer owner judges keeps an allow only once its answer stands: the save is checked now and written then.
    const defersAllowSave = decision === "allow" && approvalGate.defersAllowSaves(requestId);
    const homeFolderRefusal = () => {
      const home = aveHome();
      return isAveHomeConfigurationRefused(home)
        ? { ok: false, error: HOME_FOLDER_REFUSED, message: new AveHomeConfigurationRefusedWriteError(home, "save this approval").message } as const
        : undefined;
    };
    if (!await authority.refresh() || !isControllerCurrent()) return authorityUnavailable;
    if (!isShellRuleSave && !capturedAuthority.isWorkingDirectoryCurrent()) return authorityUnavailable;
    if (readjudicate && (decision !== "allow" || snapshot.readjudication === undefined ||
        snapshot.verdictAtApproval !== "high" || body.rule !== undefined)) {
      return { ok: false, error: "readjudication-unavailable", message: "This request is not eligible for re-adjudication" };
    }
    if (rulePayload !== undefined) {
      // A card's rule save (owner 2026-10-25, unified approval card): the renderer names the choice's action and scope and, only when the person edited it, the rule text. The host checks an edited rule against the card's own rule grammar and requires it to decide this very request; without one it stores the rule it derived itself.
      if (!approvalGate?.mayRecordFrom(requestId, surface)) {
        return { ok: false, error: "not-request-owner", message: "This request is answered from the window that owns its terminal tab" };
      }
      const manager = conversationLoop.permissionManager;
      const logRuleSaved = (rule: Extract<Awaited<ReturnType<typeof saveApprovalCardRule>>, { ok: true }>): void => {
        logPermissionEvent("approval_remembered", {
          sessionId: permissionLogId(snapshot.sessionId, "session"), requestId: permissionLogId(requestId, "uuid"),
          tool: permissionLogId(snapshot.toolName), source: snapshot.source, decision: rule.action,
          scope: rule.scope, store: "rules", edited: rule.edited,
        });
      };
      if (defersAllowSave && manager !== undefined) {
        const plan = planApprovalCardRule(snapshot, rulePayload, { decision, scope, displayedVerdictAtApproval, ...(connection && { connection }) }, manager);
        if (!plan.ok) return plan;
        const checked = await plan.persist(authority, true);
        if (!checked.ok) return checked.error === "project-scope-changed" ? settleChangedProjectScope() : checked;
        const refusal = plan.saved.scope === "project" || plan.saved.scope === "always" ? homeFolderRefusal() : undefined;
        if (refusal !== undefined) return refusal;
        const staged = approvalGate.stageAllowSave(requestId, async (controller) => {
          const from = manager.getPolicyEpoch();
          const saved = await plan.persist(guardFor(controller));
          if (!saved.ok) return { ok: false, error: saved.message === undefined ? saved.error : `${saved.error}: ${saved.message}` };
          logRuleSaved(saved);
          configChanged();
          return { ok: true, store: "rules", from, to: manager.getPolicyEpoch(), scope: saved.scope };
        });
        if (!staged) return authorityUnavailable;
        return plan.saved.warning === undefined ? { ok: true } : { ok: true, warning: plan.saved.warning };
      }
      const saveToken = manager === undefined ? undefined : approvalGate.beginApprovalRuleSave(requestId, manager.getPolicyEpoch());
      let savedScope: "session" | "run" | "project" | "always" | undefined;
      try {
        const saved = await saveApprovalCardRule(snapshot, rulePayload, { decision, scope, displayedVerdictAtApproval, ...(connection && { connection }) }, manager, authority);
        if (!saved.ok) return saved.error === "project-scope-changed" ? settleChangedProjectScope() : saved;
        savedScope = saved.scope;
        logRuleSaved(saved);
        configChanged();
        return saved.warning === undefined ? { ok: true } : { ok: true, warning: saved.warning };
      } finally {
        if (manager !== undefined) approvalGate.completeApprovalRuleSave(saveToken, manager.getPolicyEpoch(), savedScope);
      }
    }
    // A bash card remembers an allow only as its exact command rule, at any scope.
    if (decision === "allow" && snapshot.shellRule) {
      return { ok: false, error: "command-rule-required", message: "A shell allow is remembered only as its exact Bash(<command>) rule" };
    }
    if (!snapshot.durableApprovalRecordAllowed) {
      return { ok: false, error: "one-shot-not-recordable", message: "user-approval record: one-shot approvals cannot be recorded" };
    }
    // An allow for a session-only scope (browser actions) is never written to disk, whatever the renderer asked for: the lifetime is a property of
    // the host-derived scope, not of the button that was pressed. (A persistent exact deny stays available from Settings; it only ever narrows.)
    if (
      decision === "allow" &&
      scope !== "session" &&
      snapshot.approvalMemory?.kind === "key" &&
      isSessionOnlyApprovalMemoryScope(snapshot.approvalMemory.scope)
    ) {
      return { ok: false, error: "session-only-scope", message: "user-approval record: this approval can only be remembered for the current session" };
    }
    if (displayedVerdictAtApproval !== snapshot.verdictAtApproval) {
      return { ok: false, error: "verdict-mismatch", message: "user-approval record: displayed verdict does not match the host request" };
    }
    const verdictAtApproval = readjudicate ? "medium" : snapshot.verdictAtApproval;
    // Conservative risk display during a failed assessment does not decide persistence. Only the gate's live eligibility snapshot can authorize it.
    // Every session approval (shell, browser, terminal, any exact tool approval) belongs to the
    // root conversation of the request, so one without a conversation has nothing to be scoped to.
    if ((scope === "session" || scope === "run") && !snapshot.sessionId) {
      return { ok: false, error: "missing-session", message: "This request has no conversation session" };
    }
    // "Allow for this run" (permission tree, node R): only a stage session of a live attended template run makes one, by the host's own
    // membership record. The floors and one-shot cards were refused above, like every remembered scope.
    // The host offered the run on this card (`runStage.runAllowOffered`), and its session is still a member of a live attended run.
    if (scope === "run" && (snapshot.runStage?.runAllowOffered !== true || runGrantKeyOfSession(snapshot.sessionId) === undefined)) {
      return { ok: false, error: "run-scope-unavailable", message: "This request does not belong to a run that takes a run allow" };
    }
    // A project allow is bound to the request's working directory; a global one (owner 2026-10-25, "Always allow everywhere") applies in every project
    // and needs none, but the live request must still permit remembering it.
    if (decision === "allow" && (!snapshot.persistentAllowAllowed || (scope !== "global" && !snapshot.workingDirectoryIdentity))) {
      return { ok: false, error: verdictAtApproval === "high" ? "high-is-one-shot" : "one-shot-not-recordable", message: "This request requires a one-shot approval and cannot be recorded" };
    }
    const exactSaveFailure = (err: unknown) => {
      // The saved-approvals store refuses writes while boot refuses the home folder: the card answers once instead and says why.
      if (err instanceof AveHomeConfigurationRefusedWriteError) return { ok: false, error: HOME_FOLDER_REFUSED, message: err.message } as const;
      // The run ended while the card's authority was checked: nothing was stored.
      if (err instanceof RunGrantError) return { ok: false, error: "run-scope-unavailable", message: err.message } as const;
      return { ok: false, error: "managed", message: (err as Error).message } as const;
    };
    try {
      // Canonicalize the host-owned raw input from ApprovalGate. The renderer still sends `args` for wire
      // compatibility and display, but it cannot swap the exact tuple that is persisted from Settings or the card.
      let canonicalArgs: string;
      try {
        if (snapshot.args === null || typeof snapshot.args !== "object" || Array.isArray(snapshot.args)) {
          return { ok: false, error: "args-not-object", message: "user-approval record: args must be a JSON object" };
        }
        canonicalArgs = readjudicate ? exactCanonicalStringify(snapshot.args) : canonicalStringify(snapshot.args);
      } catch {
        return { ok: false, error: "args-not-json", message: "user-approval record: args must be canonicalizable JSON" };
      }
      // Authority fields come from the main-process snapshot, never the renderer body. The renderer
      // contribution is reduced to decision metadata; the exact tool/input identity remains host-owned.
      const store = async (guard: ApprovalPersistenceGuard, beginSave?: () => void): Promise<void> => {
        if (readjudicate) {
          logPermissionEvent("approval_readjudication", {
            sessionId: permissionLogId(snapshot.sessionId, "session"), requestId: permissionLogId(requestId, "uuid"),
            tool: permissionLogId(snapshot.toolName), scope, rawVerdict: "high", effectiveVerdict: "medium",
          });
        }
        beginSave?.();
        await recordApproval(snapshot.toolName, canonicalArgs, snapshot.source, {
          decision,
          scope,
          ...(scope === "session" || scope === "run" ? { sessionId: scope === "session" ? snapshot.answerSessionId : snapshot.sessionId } : {}),
          ...(snapshot.projectCwd === undefined || scope === "global" || scope === "run" ? {} : { projectCwd: snapshot.projectCwd }),
          verdictAtApproval,
          nlJustification: typeof nlJustification === "string" ? nlJustification : null,
          trustOrigin: snapshot.trustOrigin,
          // Throws (→ "managed") when the host request carried a key without its identity mode: never guess which identity to persist under.
          approvalCacheKey: readjudicate ? undefined : approvalCacheKeyIdentity(snapshot.approvalCacheKey,
            decision === "deny" && snapshot.approvalMemory?.kind === "key" && snapshot.approvalMemory.scope.kind === "mcp-tool"
              ? { kind: "args" } : snapshot.approvalMemory),
          ...(decision === "allow" ? {
            workingDirectoryIdentity: snapshot.workingDirectoryIdentity,
            ...(readjudicate ? { readjudication: snapshot.readjudication } : { riskCeilingAtApproval: snapshot.riskCeilingAtApproval }),
          } : {}),
        }, guard);
      };
      const remembered = (): void => {
        if (!readjudicate) logPermissionEvent("approval_remembered", { sessionId: permissionLogId(snapshot.sessionId, "session"), requestId: permissionLogId(requestId, "uuid"), tool: permissionLogId(snapshot.toolName), source: snapshot.source, decision, scope, store: "exact" });
        // User-approval store mutation; outside PermissionManager, so emit the broadcast explicitly to keep the Active Approvals view in multi-window PermissionsTab fresh.
        configChanged();
      };
      if (defersAllowSave) {
        const refusal = scope === "persistent" || scope === "global" ? homeFolderRefusal() : undefined;
        if (refusal !== undefined) return refusal;
        const staged = approvalGate.stageAllowSave(requestId, async (controller) => {
          const from = getUserApprovalGeneration();
          try {
            await store(guardFor(controller));
          } catch (err) {
            return { ok: false, error: `${exactSaveFailure(err).error}: ${(err as Error).message}` };
          }
          remembered();
          return { ok: true, store: "exact", from, to: getUserApprovalGeneration(), scope };
        });
        return staged ? { ok: true } : authorityUnavailable;
      }
      let exactSaveToken: ReturnType<typeof approvalGate.beginExactApprovalSave> | undefined;
      await store(authority, () => {
        if (decision === "allow") exactSaveToken = approvalGate.beginExactApprovalSave(requestId, getUserApprovalGeneration());
      });
      if (decision === "allow") approvalGate.completeExactApprovalSave(exactSaveToken, getUserApprovalGeneration(), scope);
      remembered();
      return { ok: true };
    } catch (err) {
      return exactSaveFailure(err);
    }
  };
}
