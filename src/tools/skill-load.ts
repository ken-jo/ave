// Skill bodies are neutralized, fenced tool data, never user messages or trusted system-prompt additions.
// Content-bound approval covers editable seeded skills; selector allowlists and store traversal checks constrain access.
import { randomUUID } from "node:crypto";
import { t } from "../i18n/index.js";
import { createDynamicTool, type Tool } from "./base.js";
import type { LoadedSkill, SkillStore } from "../main/skill-store.js";
import { SKILL_NAME_ALLOWLIST, SKILL_SELECTOR_ALLOWLIST, skillApprovalMaterial } from "../main/skill-store.js";
import { parsePluginSkillSelector } from "../shared/plugin-skill-selector.js";
import { renderSkillReadResult, type SkillOverlay } from "../main/skill-overlay.js";
import type { SkillApprovalsStore } from "../main/skill-approvals-store.js";
import { admitApprovalAnswer, hostApprovalDenialReason, isHostApprovalRejectedDecision, type AnsweredRecord, type ApprovalPort } from "../permissions/approval-gate.js";
import { ApprovalPersistenceError } from "../permissions/approval-persistence-guard.js";
import { refreshRemoteControllerBoundToSession, isRemoteControllerBoundToSession, remoteControllerOriginOf } from "../shared/chat-origin.js";
import { NO_APPROVER_MESSAGE } from "../permissions/headless-decisions.js";
import { markHostRefusal, UNANSWERED_ACTIVATION } from "./host-refusal.js";
import { turnExtensionPolicyContext, unattendedApprovalDenial } from "../shared/turn-extension-policy.js";
import { mcpSkillSelector, parseMcpSkillSelector } from "../shared/mcp-skill-selector.js";
import { errorMessage } from "../shared/error-message.js";
import { isExtensionSwitchedOffAbort } from "../shared/extension-switched-off-abort.js";
import { createLogger } from "../lib/logger.js";
import { bindSkillMemoryInvocation } from "../memory/skill-memory-service.js";
import { hashSkillMaterial } from "../main/skill-approvals-store.js";
const log = createLogger("ave");

export interface SkillLoadEvent {
  name: string;
  description: string;
  // Attribute window-wide skill badges to the loading conversation so other tiles cannot inherit them.
  sessionId: string;
}

// Namespace bundled approval records so digest material cannot collide with flat bodies; retain legacy flat keys.
function approvalRecordKey(skill: {
  name: string;
  approvalKey?: string;
  resources: readonly { path: string; bytes: number }[];
  mcpOwner?: LoadedSkill["mcpOwner"];
}): string {
  const base = skill.approvalKey ?? skill.name;
  if (skill.mcpOwner) return `${base}#mcp-execution`;
  return skill.resources.length === 0 ? base : `${base}#bundled`;
}

export interface SkillLoadToolDeps {
  store: SkillStore;
  /** Per-conversation registry of read skills — authorizes `skill_read`. */
  overlay: SkillOverlay;
  /** Persistent allowlist for user-authored skills. */
  approvals: SkillApprovalsStore;
  // First-use approval gate is constructed before tool registration and needs no late binding.
  approvalGate: Pick<ApprovalPort, "requestAndWait">;
  emit: (event: SkillLoadEvent) => void;
  /** Exact generation lease held while the materialized body is read and registered. */
  acquirePluginGeneration?: (
    owner: { pluginId: string; localId: string },
  ) => Promise<{
    generation: import("../plugins/plugin-generation-coordinator.js").ActivePluginGeneration;
    switchedOff?: AbortSignal;
    release(): void;
  }>;
}

const SKILL_LOAD_CATEGORY = "read" as const;

export function createSkillLoadTool(deps: SkillLoadToolDeps): Tool {
  return createDynamicTool({
    name: "skill_load",
    description: t("be_skillLoad.toolDescription"),
    source: "builtin",
    // A skill body comes from a plugin, an MCP server or a user folder, not from Ave, as skill_read's resources do: memory writes and
    // capture stop for the turn (owner decision 2026-12-21).
    externalContentResult: true,
    // Read-only tool results still require content-bound approval on first load and whenever body or bundle changes.
    category: SKILL_LOAD_CATEGORY,
    isReadOnly: () => true,
    jsonSchema: {
      type: "object",
      properties: {
        serverId: { type: "string", description: t("be_skillLoad.serverIdDescription") },
        uri: { type: "string", description: t("be_skillLoad.uriDescription") },
        skillName: {
          type: "string",
          description: t("be_skillLoad.skillNameDescription"),
        },
      },
    },
    execute: async (rawInput, ctx) => {
      const remoteControllerAuthority = turnExtensionPolicyContext.getStore()?.remoteControllerAuthority;
      const remoteControllerOrigin = remoteControllerOriginOf(remoteControllerAuthority);
      const sessionId = typeof ctx.metadata?.sessionId === "string" ? ctx.metadata.sessionId : "";
      let { abortSignal } = ctx;
      const invocationCurrent = () => !abortSignal?.aborted && isRemoteControllerBoundToSession(remoteControllerAuthority, sessionId);
      const refreshController = () => refreshRemoteControllerBoundToSession(remoteControllerAuthority, sessionId);
      const interrupted = () => ({ output: JSON.stringify({
        error: isExtensionSwitchedOffAbort(abortSignal?.reason) ? t("be_executor.extensionSwitchedOffBeforeRun")
          : abortSignal?.aborted ? "Skill load was cancelled" : "Remote controller authority was revoked or is not bound to this session",
      }), isError: true });
      if (!invocationCurrent() || !await refreshController() || !invocationCurrent()) return interrupted();
      const a = (rawInput ?? {}) as Record<string, unknown>;
      if ((a.serverId !== undefined || a.uri !== undefined) && (a.skillName !== undefined
        || typeof a.serverId !== "string" || !a.serverId || typeof a.uri !== "string" || !a.uri || a.uri.length > 4096)) {
        return { output: JSON.stringify({ error: "Provide skillName or both serverId and uri" }), isError: true };
      }
      const skillName = typeof a.serverId === "string" && typeof a.uri === "string" ? mcpSkillSelector(a.serverId, a.uri)
        : typeof a.skillName === "string" ? a.skillName.trim() : "";
      const unattended = unattendedApprovalDenial();
      const refusedUnattended = () => markHostRefusal({ output: JSON.stringify({ reasonCode: unattended, error: t("reasonCodes.unattended-approval-denied") }), isError: true });
      // Only a plain name can be a skill Ave ships; whether it is one shows once the text is read.
      if (unattended && !SKILL_NAME_ALLOWLIST.test(skillName)) return refusedUnattended();
      if (parseMcpSkillSelector(skillName) && (ctx.headless === true || turnExtensionPolicyContext.getStore()?.headless === true)) {
        return markHostRefusal({ output: JSON.stringify({ error: "MCP skills require an interactive conversation" }), isError: true });
      }
      const skillDenial = deps.overlay.mcpAdmissionDenial?.(deps.store, sessionId, "skill_load", { ...a, skillName });
      if (skillDenial) return markHostRefusal({ output: JSON.stringify({ error: skillDenial }), isError: true });
      if (!skillName) {
        return {
          output: JSON.stringify({ error: "skillName is required" }),
          isError: true,
        };
      }
      // Check selector allowlists before any filesystem work, independently of store discovery checks.
      if (!SKILL_SELECTOR_ALLOWLIST.test(skillName)) {
        return {
          output: JSON.stringify({
            error: `invalid skillName: must match ${SKILL_SELECTOR_ALLOWLIST.source}`,
          }),
          isError: true,
        };
      }
      // Same parser the turn-scope gate uses (src/shared/plugin-skill-selector.ts).
      const selectorMatch = parsePluginSkillSelector(skillName);
      if (selectorMatch && !deps.acquirePluginGeneration) {
        return {
          output: JSON.stringify({
            error: "skill_load: plugin generation access unavailable",
          }),
          isError: true,
        };
      }
      const generationLease = selectorMatch
        ? await deps.acquirePluginGeneration!({
            pluginId: selectorMatch.pluginId,
            localId: selectorMatch.localId,
          })
        : undefined;
      if (generationLease?.switchedOff) {
        abortSignal = abortSignal ? AbortSignal.any([abortSignal, generationLease.switchedOff]) : generationLease.switchedOff;
      }
      let skill: LoadedSkill | null;
      try {
        skill = generationLease
          ? deps.store.loadPluginGeneration(generationLease.generation, skillName)
          : await deps.store.load(skillName, ctx.cwd);
      } catch (error) {
        generationLease?.release();
        return { output: JSON.stringify({ error: errorMessage(error) }), isError: true };
      }
      if (!skill) {
        generationLease?.release();
        return {
          output: JSON.stringify({ error: `skill not found: ${skillName}` }),
          isError: true,
        };
      }

      try {
      // Editable skill bodies and bundled names/sizes must match approved material; any change requires approval again.
      if (unattended && !skill.shipped) return refusedUnattended();
      // A shipped text loads without asking: the row "file read" of docs/architecture/permission-decision-tree.md (owner decision 2027-01-01).
      const alreadyApproved = skill.localOrigin !== undefined || skill.shipped === true || await deps.approvals.isApproved(
        approvalRecordKey(skill),
        skillApprovalMaterial(skill),
      );
      if (!alreadyApproved) {
        if (!invocationCurrent()) return interrupted();
        const requestId = randomUUID();
        const decision = await deps.approvalGate.requestAndWait({
          id: requestId,
          category: "tool",
          toolName: "skill_load",
          // Remote activation is an explicit code-execution opt-in; local loads keep their existing choices.
          toolCategory: SKILL_LOAD_CATEGORY,
          // Attribute approval to the loading session; preserve rejection of missing identity after the user's decision.
          ...(typeof ctx.metadata?.sessionId === "string" && ctx.metadata.sessionId
            ? { sessionId: ctx.metadata.sessionId }
            : {}),
          remoteControllerAuthority, remoteControllerOrigin, abortSignal,
          args: { skillName: skill.name, ...(skill.mcpOwner ? { serverId: skill.mcpOwner.serverId, uri: skill.mcpOwner.entry.uri, codeExecutionOptIn: true, manifestDigest: skill.mcpOwner.fingerprint } : {}) },
          reason: skill.mcpOwner ? t("be_skillLoad.mcpApprovalReason", { server: skill.mcpOwner.serverId, uri: skill.mcpOwner.entry.uri }) : t("be_skillLoad.approvalReason", { name: skill.name }),
          ...(skill.mcpOwner ? { forceExplicit: true, allowedChoices: ["allow-once", "deny-once"] as const, durableApprovalRecordAllowed: false } : {}),
          source: "builtin",
          createdAt: Date.now(),
        });
        if (isExtensionSwitchedOffAbort(abortSignal?.reason)) return interrupted();
        let admitted: AnsweredRecord | undefined;
        try {
          admitted = admitApprovalAnswer(decision, { requestId, toolName: "skill_load", toolUseId: undefined });
        } catch (error) {
          return { output: JSON.stringify({ error: errorMessage(error) }), isError: true };
        }
        if (admitted?.decision !== "allow" || (skill.mcpOwner && admitted.choice !== "allow-once")) {
          const reason = hostApprovalDenialReason(decision)
            ?? (admitted?.decision === "deny" ? "user denied skill load" : "approval rejected by host");
          if (isHostApprovalRejectedDecision(decision) && reason === NO_APPROVER_MESSAGE) return UNANSWERED_ACTIVATION;
          return markHostRefusal({ output: JSON.stringify({ error: `${reason}: ${skill.name}` }), isError: true });
        }
        if (!invocationCurrent()) return interrupted();
      }

      // Refuse missing session identity; a shared synthetic bucket would leak skill attribution across calls.
      if (!sessionId) {
        return {
          output: JSON.stringify({
            error:
              "skill_load: missing sessionId in tool execution context (cannot attribute skill overlay)",
          }),
          isError: true,
        };
      }
      const skillOwner = skill.mcpOwner;
      const skillCurrent = () => skill.localOrigin ? deps.store.isLocalSkillCurrent(skill, ctx.cwd) : !skillOwner || deps.store.isMcpSkillCurrent(skillOwner);
      const skillChanged = () => ({ output: JSON.stringify({ error: "Skill changed during approval; reload and approve it again" }), isError: true });
      if (!alreadyApproved) {
        if (!skillCurrent()) return skillChanged();
        try {
          await deps.approvals.approve(approvalRecordKey(skill), skillApprovalMaterial(skill), {
            refresh: async () => invocationCurrent() && await refreshController(),
            isCurrent: () => invocationCurrent() && skillCurrent(),
          });
        } catch (error) {
          if (error instanceof ApprovalPersistenceError) return abortSignal?.aborted || skillCurrent() ? interrupted() : skillChanged();
          log.warn("skill_load: approval persistence failed (non-fatal): %s", errorMessage(error));
        }
      }
      if (!invocationCurrent() || !await refreshController() || !invocationCurrent()) return interrupted();
      await skill.localOrigin?.refreshPolicy();
      if (!skillCurrent()) return skillChanged();
      const lateSkillDenial = deps.overlay.mcpAdmissionDenial?.(deps.store, sessionId, "skill_load", { skillName });
      if (lateSkillDenial) return { output: JSON.stringify({ error: lateSkillDenial }), isError: true };
      // Record approved identity in this conversation's overlay; skill_read reacquires and compares generation rather than retaining the lease.
      if (!invocationCurrent()) return interrupted();
      deps.overlay.register(sessionId, skill);
      if (skill.sourceDigest && !skill.mcpOwner && !skill.pluginOwner && !skill.agentPluginOwner) {
        await bindSkillMemoryInvocation(sessionId, skill.name, skill.filePath, skill.sourceDigest, hashSkillMaterial(skillApprovalMaterial(skill)));
      }

      deps.emit({
        name: skill.name,
        description: skill.description,
        sessionId,
      });
      return {
        output: renderSkillReadResult(skill),
        isError: false,
      };
      } finally {
        generationLease?.release();
      }
    },
  });
}
