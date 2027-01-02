// Skill bodies are neutralized, fenced tool data, never user messages or trusted system-prompt additions.
// Only an MCP server's skill asks, once per text; selector allowlists and store traversal checks constrain access.
import { randomUUID } from "node:crypto";
import { nobodyToAsk } from "../shared/turn-start.js";
import { currentEffectGateContext } from "../permissions/effect-enforcement.js";
import { t } from "../i18n/index.js";
import { createDynamicTool, type Tool } from "./base.js";
import type { LoadedSkill, SkillStore } from "../main/skill-store.js";
import { SKILL_SELECTOR_ALLOWLIST, skillApprovalMaterial } from "../main/skill-store.js";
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

export interface SkillLoadToolDeps {
  store: SkillStore;
  /** Per-conversation registry of read skills — authorizes `skill_read`. */
  overlay: SkillOverlay;
  /** Answers to the cards of server skills, bound to the exact text. */
  approvals: SkillApprovalsStore;
  // The gate for the card of an MCP server's skill is constructed before tool registration and needs no late binding.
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
    // A read for the permission pipeline; an MCP server's skill also asks for each new text inside the tool.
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
      // A server's skill needs the person's answer to its card.
      if (unattended && parseMcpSkillSelector(skillName)) return refusedUnattended();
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
      // An installed skill loads without asking, also after its text changed: its installation was the question (the row "file read" of
      // docs/architecture/permission-decision-tree.md, owner decision 2027-01-01). A server's skill was never installed and its text
      // is the server's to change, so its card binds the exact text.
      const skillOwner = skill.mcpOwner;
      const approvalKey = `${skill.approvalKey ?? skill.name}#mcp-execution`;
      const asks = skillOwner !== undefined && !await deps.approvals.isApproved(approvalKey, skillApprovalMaterial(skill));
      if (asks) {
        if (!invocationCurrent()) return interrupted();
        // A person's turn with no window to answer in (a run from the command line) still loads a skill whose text was
        // accepted before. Only a text that needs the card is refused here, with the words the gate gives, and no card opens.
        if (nobodyToAsk(currentEffectGateContext())) return UNANSWERED_ACTIVATION;
        const requestId = randomUUID();
        const decision = await deps.approvalGate.requestAndWait({
          id: requestId,
          category: "tool",
          toolName: "skill_load",
          // Remote activation is an explicit code-execution opt-in.
          toolCategory: SKILL_LOAD_CATEGORY,
          // Attribute approval to the loading session; preserve rejection of missing identity after the user's decision.
          ...(typeof ctx.metadata?.sessionId === "string" && ctx.metadata.sessionId
            ? { sessionId: ctx.metadata.sessionId }
            : {}),
          remoteControllerAuthority, remoteControllerOrigin, abortSignal,
          args: { skillName: skill.name, serverId: skillOwner.serverId, uri: skillOwner.entry.uri, codeExecutionOptIn: true, manifestDigest: skillOwner.fingerprint },
          reason: t("be_skillLoad.mcpApprovalReason", { server: skillOwner.serverId, uri: skillOwner.entry.uri }),
          forceExplicit: true, allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false,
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
        if (admitted?.decision !== "allow" || admitted.choice !== "allow-once") {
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
      const skillCurrent = () => skill.localOrigin ? deps.store.isLocalSkillCurrent(skill, ctx.cwd) : !skillOwner || deps.store.isMcpSkillCurrent(skillOwner);
      const skillChanged = () => ({ output: JSON.stringify({ error: "The skill changed while it was loading, so it was not loaded. Load it again to read its current text." }), isError: true });
      if (asks) {
        if (!skillCurrent()) return skillChanged();
        try {
          await deps.approvals.approve(approvalKey, skillApprovalMaterial(skill), {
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
