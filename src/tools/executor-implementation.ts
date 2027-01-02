import { decorateToolResult } from "../engine/turn/trust-origin.js";
import { admitToolInvocationWhileOpen, claimAtToolInvocationSeal, toolInvocationsSealed } from "./invocation-ledger.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { t } from "../i18n/index.js";
import { isExtensionSwitchedOffAbort } from "../shared/extension-switched-off-abort.js";
import { sessionTurnOwnerSignal } from "../shared/ave-home-configuration-access.js";
import { randomUUID } from "node:crypto";
import type { Tool } from "./base.js";
import type { ToolRegistry } from "./registry.js";
import type { PermissionManager } from "../permissions/permission-manager.js";
import type { PermissionCheckResult } from "../permissions/permission-manager.js";
import type { ApprovalGate } from "../permissions/approval-gate.js";
import type { HostShellExecutionPlan } from "../permissions/host-shell-execution-plan.js";
import { HookRunner } from "../hooks/hook-runner.js";
import type { ScriptHookManager } from "../hooks/script-hook-manager.js";
import { programSearchPathPending } from "../main/program-search-path.js";
import type { BashAstValidator } from "../main/bash-ast-validator.js";
import type { PermissionDirectoryLifecycle } from "../permissions/permission-slash.js";
import { RateLimiter } from "./pipeline/rate-limiter.js";
import { tryUserApprovalMemorySkip as tryUserApprovalMemorySkipImpl } from "./pipeline/approval-memory-skip.js";
import { AuditWriter } from "./pipeline/audit-writer.js";
import type { RationaleHostRuntime } from "./pipeline/rationale-orchestrator.js";
import type { RationaleExecutorControlOutcome } from "./pipeline/rationale-pr1-contract.js";
import type { SealedRationaleResumeRequest } from "./pipeline/rationale-resume-contract.js";
import {
  extractSealedRationaleExecutionTarget,
  finishRationaleResume,
  type AuthorizedRationaleResume,
  type PreparedRationaleResume,
  type RationaleResumeHostRuntime,
  type StartedRationaleResume,
} from "./pipeline/rationale-resume-runner.js";
import type {
  ConversationBatchExecuteOptions,
  ConversationBatchExecutionOutcome,
  ConversationExecuteOptions,
  ExecuteOptions,
  RationaleResumeExecuteOptions,
  ToolResult,
  ToolPermissionContext,
  ToolUseBlock,
} from "./executor-contract.js";
import type { ToolCategory, ToolSource } from "./types.js";
import { runToolInvocation, type HostTerminalReapproval } from "./invocation-runner.js";
import {
  resolvePluginOperation,
} from "./plugin-operation-governance.js";
import {
  PluginOperationGrantCoordinator,
  pluginOperationExecutionDomain,
  type PluginOperationPrincipal,
} from "../permissions/plugin-operation-grant.js";
import type { PluginRuntimeGenerationAccess } from "../plugins/plugin-host-generation.js";
import type { PluginOperationIdentityProvider } from "./invocation-services.js";
import { turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { isParallelSafeInvocation, parallelSafetyContext, runOrderedParallelSegment, type OrderedDecisionTurn } from "./parallel-segment.js";
import { currentToolExecutionCwd } from "./execution-context.js";

/**
 * One-time guard for the shadow-sink construction warning. Process-wide so the
 * observed-effect dataset's deliverability is flagged at most
 * once even when many ToolExecutors are constructed (boot wires one production
 * executor; tests construct many). See {@link ToolExecutor.warnIfShadowSinkUnwired}.
 */

interface RationaleBatchExecutionContext {
  runtime: RationaleHostRuntime;
  batchId: string;
  originalToolUseIds: readonly string[];
  completedToolUseIds: readonly string[];
}

interface RationaleRequiredExecuteOneOutcome {
  outcome: "rationale-required";
  control: RationaleExecutorControlOutcome;
}

interface InvocationResult<T> {
  result: T;
  reapprove?: () => Promise<void>;
}

interface RationaleResumeExecutionContext {
  request: SealedRationaleResumeRequest;
  runtime?: RationaleResumeHostRuntime;
  prepared?: PreparedRationaleResume;
  authorized?: AuthorizedRationaleResume;
  started?: StartedRationaleResume;
  terminalizationAttempted?: boolean;
  terminalized?: boolean;
}

function isRationaleRequiredExecuteOneOutcome(
  value: ToolResult | RationaleRequiredExecuteOneOutcome,
): value is RationaleRequiredExecuteOneOutcome {
  return "outcome" in value && value.outcome === "rationale-required";
}

// ─── Executor ──────────────────────────────────────

export class ToolExecutor {
  private skillAdmissionCheck: import("./invocation-services.js").InvocationRunnerServices["skillAdmissionCheck"];

  setSkillAdmissionCheck(check: NonNullable<import("./invocation-services.js").InvocationRunnerServices["skillAdmissionCheck"]>): void {
    this.skillAdmissionCheck = check;
  }
  private readonly toolRegistry: ToolRegistry;
  private readonly hookRunner: HookRunner;
  private readonly permissionManager?: PermissionManager;
  private readonly approvalGate?: ApprovalGate;

  private readonly rateLimiter = new RateLimiter();
  /** Decision turns of parallel segment members, keyed by the exact tool-use object the segment starts. */
  private readonly orderedDecisionTurns = new WeakMap<ToolUseBlock, OrderedDecisionTurn>();
  private readonly bashAstValidator?: BashAstValidator;
  private readonly scriptHookManager?: ScriptHookManager;
  private readonly sandboxFsContainedProvider: (tool: Tool) => boolean;
  private readonly workspaceRootLifecycleProvider: () => PermissionDirectoryLifecycle | undefined;
  private readonly auditWriter: AuditWriter;
  private readonly pluginOperationGrants: PluginOperationGrantCoordinator;
  private readonly pluginGenerationAccessProvider: () => PluginRuntimeGenerationAccess | undefined;
  private readonly pluginOperationIdentityProvider: PluginOperationIdentityProvider;

  constructor(
    toolRegistry: ToolRegistry,
    hookRunner?: HookRunner,
    permissionManager?: PermissionManager,
    bashAstValidator?: BashAstValidator,
    approvalGate?: ApprovalGate,
    scriptHookManager?: ScriptHookManager,
    sandboxFsContainedProvider?: (tool: Tool) => boolean,
    workspaceRootLifecycleProvider?: () => PermissionDirectoryLifecycle | undefined,
    pluginOperationGrants?: PluginOperationGrantCoordinator,
    pluginGenerationAccessProvider?: () => PluginRuntimeGenerationAccess | undefined,
    pluginOperationIdentityProvider?: PluginOperationIdentityProvider,
  ) {
    this.toolRegistry = toolRegistry;
    this.hookRunner = hookRunner ?? new HookRunner();
    this.permissionManager = permissionManager;
    this.approvalGate = approvalGate;
    this.bashAstValidator = bashAstValidator;
    this.scriptHookManager = scriptHookManager;
    this.sandboxFsContainedProvider = sandboxFsContainedProvider ?? (() => false);
    this.workspaceRootLifecycleProvider = workspaceRootLifecycleProvider ?? (() => undefined);
    this.pluginOperationGrants = pluginOperationGrants ?? new PluginOperationGrantCoordinator();
    this.pluginGenerationAccessProvider = pluginGenerationAccessProvider ?? (() => undefined);
    this.pluginOperationIdentityProvider =
      pluginOperationIdentityProvider ?? (() => undefined);
    this.auditWriter = new AuditWriter(this.scriptHookManager);
  }

  getHookRunner(): HookRunner {
    return this.hookRunner;
  }

  issuePluginOperationGrant(args: {
    toolName: string;
    input: Record<string, unknown>;
    principal: PluginOperationPrincipal;
    origin?: "ui" | "mcp-app";
    ttlMs?: number;
  }): { token: string; grantId: string; readRevision: string | null } {
    const inspected = this.inspectPluginOperationGrant(args);
    return this.issueInspectedPluginOperationGrant({
      toolName: args.toolName,
      principal: args.principal,
      inspected,
      ttlMs: args.ttlMs,
    });
  }

  issueInspectedPluginOperationGrant(args: {
    toolName: string;
    principal: PluginOperationPrincipal;
    inspected: {
      operation: string;
      intentHash: string;
      readRevision: string | null;
      operationDomain: string;
      requiredRead?: {
        readTool: string;
        readOperations: readonly string[];
        maxAgeMs: number;
      };
    };
    ttlMs?: number;
  }): { token: string; grantId: string; readRevision: string | null } {
    const issued = this.pluginOperationGrants.issue(
      {
        ...args.principal,
        toolName: args.toolName,
        operation: args.inspected.operation,
        intentHash: args.inspected.intentHash,
        readRevision: args.inspected.readRevision,
        expiresAt:
          Date.now() +
          Math.min(Math.max(args.ttlMs ?? 60_000, 1), 300_000),
      },
      args.inspected.operationDomain,
      args.inspected.requiredRead,
    );
    return { ...issued, readRevision: args.inspected.readRevision };
  }

  inspectPluginOperationGrant(args: {
    toolName: string;
    input: Record<string, unknown>;
    principal: PluginOperationPrincipal;
    origin?: "ui" | "mcp-app";
  }): {
    operation: string;
    intentHash: string;
    readRevision: string | null;
    operationDomain: string;
    requiredRead?: {
      readTool: string;
      readOperations: readonly string[];
      maxAgeMs: number;
    };
    approvalArgs: Record<string, unknown>;
  } {
    const tool = this.toolRegistry.findByName(args.toolName);
    if (!tool?.pluginId || !tool.operationPolicy) {
      throw new Error(`[plugin-operation-policy] governed plugin tool '${args.toolName}' not found`);
    }
    if (tool.pluginId !== args.principal.ownerPluginId) {
      throw new Error("[plugin-operation-policy] owner mismatch");
    }
    const generationAccess = this.pluginGenerationAccessProvider();
    if (!generationAccess) {
      throw new Error("[plugin-operation-policy] plugin generation access is not wired");
    }
    if (
      !tool.pluginGeneration ||
      tool.pluginGeneration.pluginId !== args.principal.ownerPluginId ||
      tool.pluginGeneration.generationId !== args.principal.generationId
    ) {
      throw new Error("[plugin-operation-policy] tool generation mismatch");
    }
    const activeGeneration = generationAccess.getActive(args.principal.ownerPluginId);
    if (!activeGeneration || activeGeneration.generationId !== args.principal.generationId) {
      throw new Error("[plugin-operation-policy] principal generation is not active");
    }
    const resolved = resolvePluginOperation(tool.operationPolicy, args.input, args.origin ?? "ui");
    if (resolved.rule.kind !== "write") {
      throw new Error("[plugin-operation-policy] only writes receive app grants");
    }
    const operationDomain = pluginOperationExecutionDomain(
      args.principal,
      args.toolName,
      resolved.operation,
      this.toolRegistry.listAll(),
    );
    let readRevision: string | null = null;
    let requiredRead:
      | {
          readTool: string;
          readOperations: readonly string[];
          maxAgeMs: number;
        }
      | undefined;
    if (resolved.rule.requiresRead) {
      const latest = this.pluginOperationGrants.latestRequiredRead(
        args.principal,
        resolved.rule.requiresRead.tool,
        resolved.rule.requiresRead.operations,
        resolved.rule.requiresRead.maxAgeMs,
        operationDomain,
      );
      if (!latest) {
        throw new Error("[plugin-operation-policy] required read is missing or stale");
      }
      readRevision = latest;
      requiredRead = {
        readTool: resolved.rule.requiresRead.tool,
        readOperations: resolved.rule.requiresRead.operations,
        maxAgeMs: resolved.rule.requiresRead.maxAgeMs,
      };
    }
    const approvalArgs = structuredClone(args.input);
    return {
      operation: resolved.operation,
      intentHash: resolved.intentHash,
      readRevision,
      operationDomain,
      ...(requiredRead ? { requiredRead } : {}),
      approvalArgs,
    };
  }

  revokePluginOperationGeneration(pluginId: string, generationId: string): void {
    this.pluginOperationGrants.revokeGeneration(pluginId, generationId);
  }

  revokePluginOperationSession(appSessionId: string): void {
    this.pluginOperationGrants.revokeSession(appSessionId);
  }

  revokePluginOperationAccount(
    pluginId: string,
    generationId: string,
    accountHash: string,
  ): void {
    this.pluginOperationGrants.revokeAccount(pluginId, generationId, accountHash);
  }

  private async tryUserApprovalMemorySkip(
    toolName: string,
    source: ToolSource,
    category: ToolCategory,
    pathFields: readonly string[],
    finalInput: Record<string, unknown>,
    executionCwd: string,
    allowedDirectories: string[],
    sensitivePathsAdjacent: string[],
    context: ToolPermissionContext,
    approvalCacheKey: string | undefined,
    sandboxAttestation: { ownerPluginSandboxRoot?: string },
    invocationId: string,
    mcpServerId?: string,
    workerId?: string,
    pluginId?: string,
    hostShellExecutionPlan?: HostShellExecutionPlan,
    auditInput?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<PermissionCheckResult | null> {
    const result = await tryUserApprovalMemorySkipImpl(
      toolName,
      source,
      category,
      pathFields,
      finalInput,
      executionCwd,
      allowedDirectories,
      sensitivePathsAdjacent,
      context,
      approvalCacheKey,
      sandboxAttestation,
      invocationId,
      mcpServerId,
      workerId,
      pluginId,
      hostShellExecutionPlan,
      auditInput,
      sessionId,
      // Route the foreground lane's disclosure through the SAME producer the
      // reviewer lane uses, so a memory auto-approve raises the renderer toast
      // from either lane. Bound here because this class already holds the
      // PermissionManager.
      this.permissionManager
        ? (payload) => this.permissionManager!.discloseUserApprovalHit(payload)
        : undefined,
      // A target-wide hit on new arguments is reviewed like a fresh request.
      this.permissionManager
        ? (...args) => this.permissionManager!.dispatchReviewer(...args)
        : undefined,
    );
    return result;
  }

  async executeAll(
    toolUses: ToolUseBlock[],
    opts: ExecuteOptions = {},
  ): Promise<ToolResult[]> {
    // Before the permission check, which reads the same PATH as the command.
    const searchPath = programSearchPathPending();
    if (searchPath) await searchPath;
    const groupId = randomUUID();
    const results: ToolResult[] = new Array(toolUses.length);
    const startAt = (index: number) => this.invokeOne(toolUses[index], groupId, index, opts);
    const queue = claimQueuedAtSeal(toolUses.length, startAt);
    try {
      const parallelSafe = await this.parallelSafePredicate(toolUses, opts);
      for (let idx = 0; idx < toolUses.length;) {
        if (!parallelSafe(toolUses[idx])) {
          results[idx] = await this.deliverToolResult(queue.take(idx, () => startAt(idx)), opts);
          idx += 1;
          continue;
        }

        const start = idx;
        while (idx < toolUses.length && parallelSafe(toolUses[idx])) {
          idx += 1;
        }
        const segmentResults = await runOrderedParallelSegment({
          count: idx - start,
          start: (offset, turn) => queue.take(start + offset,
            () => this.startWithDecisionTurn(toolUses[start + offset], turn, () => startAt(start + offset))),
          deliver: (_offset, started) => this.deliverToolResult(started, opts),
        });
        for (let offset = 0; offset < segmentResults.length; offset++) {
          results[start + offset] = segmentResults[offset];
        }
      }
    } finally {
      queue.withdraw();
    }
    return results;
  }

  async executeConversationTools(
    toolUses: ToolUseBlock[],
    opts: ConversationExecuteOptions,
  ): Promise<ToolResult[]> {
    return this.executeAll(toolUses, opts);
  }

  async executeConversationBatch(
    toolUses: ToolUseBlock[],
    opts: ConversationBatchExecuteOptions,
  ): Promise<ConversationBatchExecutionOutcome> {
    const runtime = opts.rationaleRuntime;
    if (!runtime?.requestAnchor && !opts.interceptedMetaToolHandler) {
      return {
        outcome: "completed",
        results: await this.executeAll(toolUses, opts),
      };
    }

    const batchId = randomUUID();
    const originalToolUseIds = toolUses.map((toolUse) => toolUse.id);
    const completedResults: ToolResult[] = [];

    const interceptedMetaToolHandler = opts.interceptedMetaToolHandler;
    // A meta tool the handler owns mutates session-wide activation state
    // (plugin activation, tool exposure) that later tools in the same batch
    // read. It must stay strictly ordered and can never join a parallel
    // segment, regardless of the registry's `parallelSafe` flag.
    const isInterceptedMetaTool = (toolUse: ToolUseBlock): boolean =>
      interceptedMetaToolHandler !== undefined &&
      this.toolRegistry.findByName(toolUse.name)?.source === "builtin" &&
      (toolUse.name === "request_plugin" || toolUse.name === "tool_search");
    // Parallel eligibility on the rationale path is strictly narrower than on
    // `executeAll`: the registry flag is necessary but not sufficient, because
    // an intercepted meta tool is ordered by the rule above.
    let parallelSafe: (toolUse: ToolUseBlock) => boolean = () => false;
    const isBatchParallelSafe = (toolUse: ToolUseBlock): boolean =>
      parallelSafe(toolUse) && !isInterceptedMetaTool(toolUse);

    const runOne = async (
      toolUse: ToolUseBlock,
      displayOrder: number,
      completedToolUseIds: string[],
    ): Promise<ToolResult | RationaleRequiredExecuteOneOutcome> => {
      if (isInterceptedMetaTool(toolUse) && interceptedMetaToolHandler) {
        // The handler changes session activation outside the ledger, so quit refuses it instead. Limits: the check
        // runs at entry only, so a handler already running is not joined (its effect is memory-only), and the
        // refusal between seal and close writes no permission row.
        if (toolInvocationsSealed()) {
          const refused: ToolResult = {
            tool_use_id: toolUse.id,
            content: t("be_executor.toolExecutionCancelled"),
            is_error: true,
            durationMs: 0,
          };
          await opts.onToolResult?.(refused);
          return refused;
        }
        let intercepted: ToolResult | null = null;
        try {
          intercepted = await interceptedMetaToolHandler(toolUse);
        } catch {
          // A failed interception still produces one final paired result.
        }
        const result: ToolResult = intercepted?.tool_use_id === toolUse.id
          ? intercepted
          : {
              tool_use_id: toolUse.id,
              content: "Intercepted meta-tool handling failed closed",
              is_error: true,
              durationMs: 0,
            };
        await opts.onToolResult?.(result);
        return result;
      }
      return this.deliverToolResult(
        queue.take(displayOrder, () => startTool(toolUse, displayOrder, completedToolUseIds)),
        opts,
      );
    };
    const startTool = (
      toolUse: ToolUseBlock,
      displayOrder: number,
      completedToolUseIds: string[],
    ): Promise<InvocationResult<ToolResult | RationaleRequiredExecuteOneOutcome>> => runtime?.requestAnchor
      ? this.invokeOne(toolUse, batchId, displayOrder, opts, {
          runtime,
          batchId,
          originalToolUseIds,
          completedToolUseIds,
        })
      : this.invokeOne(toolUse, batchId, displayOrder, opts);
    // An intercepted meta tool is not an executor invocation, so the seal leaves it to the loop.
    const queue = claimQueuedAtSeal(toolUses.length, (index) => isInterceptedMetaTool(toolUses[index])
      ? undefined
      : startTool(toolUses[index], index, completedResults.map((item) => item.tool_use_id)));
    try {
      parallelSafe = await this.parallelSafePredicate(toolUses, opts);
      for (let displayOrder = 0; displayOrder < toolUses.length;) {
        // Ordered (single) execution — the common case, and the only path an
        // intercepted meta tool or a non-`parallelSafe` tool ever takes.
        if (!isBatchParallelSafe(toolUses[displayOrder])) {
          const result = await runOne(
            toolUses[displayOrder],
            displayOrder,
            completedResults.map((item) => item.tool_use_id),
          );
          if (isRationaleRequiredExecuteOneOutcome(result)) {
            return { outcome: "rationale-required", completedResults, control: result.control };
          }
          completedResults.push(result);
          displayOrder += 1;
          continue;
        }

        // Contiguous parallel-safe segment. Every member sees the SAME
        // `completedToolUseIds` snapshot — the ids finished strictly before the
        // segment opened — because siblings inside a segment have no defined
        // order relative to one another and must not observe each other.
        const start = displayOrder;
        while (displayOrder < toolUses.length && isBatchParallelSafe(toolUses[displayOrder])) {
          displayOrder += 1;
        }
        const segment = toolUses.slice(start, displayOrder);
        const snapshot = completedResults.map((item) => item.tool_use_id);
        // Decisions run one at a time in display order; a rationale demand stops later members from
        // starting, as it stops the ordered loop.
        const segmentOutcomes = await runOrderedParallelSegment({
          count: segment.length,
          start: (offset, turn) => queue.take(start + offset,
            () => this.startWithDecisionTurn(segment[offset], turn, () => startTool(segment[offset], start + offset, snapshot))),
          deliver: (_offset, started) => this.deliverToolResult(started, opts),
          stopsSegment: ({ result }) => isRationaleRequiredExecuteOneOutcome(result),
        });

        // Rationale collision inside a parallel segment. Siblings ran
        // concurrently, so a member demanding a rationale does NOT mean the
        // others were skipped — their effects have already landed. Dropping
        // their results would leave a tool that ran with no result the model can
        // observe, and the model would re-request the same spawn. So settled
        // results are KEPT, in display order, and only the rationale demand is
        // deferred. `completedToolUseIds` on the resume therefore stays truthful:
        // it names exactly the tools whose effects happened.
        const settled: ToolResult[] = [];
        let pendingControl: RationaleRequiredExecuteOneOutcome["control"] | null = null;
        for (const outcome of segmentOutcomes) {
          if (isRationaleRequiredExecuteOneOutcome(outcome)) {
            // Lowest display order wins — segmentOutcomes is already in display
            // order, so the first demand encountered is the earliest one.
            pendingControl ??= outcome.control;
            continue;
          }
          settled.push(outcome);
        }
        completedResults.push(...settled);
        if (pendingControl) {
          return { outcome: "rationale-required", completedResults, control: pendingControl };
        }
      }

      return { outcome: "completed", results: completedResults };
    } finally {
      queue.withdraw();
    }
  }

  async executeSealedRationaleResume(
    request: SealedRationaleResumeRequest,
    opts: RationaleResumeExecuteOptions,
  ): Promise<ToolResult> {
    const target = extractSealedRationaleExecutionTarget(request);
    if (!target) {
      await opts.rationaleResumeRuntime?.revokeUnstartedResume?.(request);
      return {
        tool_use_id: "rationale-resume",
        content: "Rationale resume blocked: invalid or expired sealed resume request",
        is_error: true,
        durationMs: 0,
      };
    }
    const toolUse: ToolUseBlock = {
      id: target.control.sealedAction.toolUseId,
      name: target.control.sealedAction.toolName,
      input: target.control.sealedAction.originalInput,
    };
    const rationaleResumeContext: RationaleResumeExecutionContext = {
      request: target.request,
      runtime: opts.rationaleResumeRuntime,
    };
    try {
      return await this.executeOne(
        toolUse,
        // A sealed continuation is the original invocation, including when
        // replay is refused by its start gate. Keep its review identity.
        target.control.triggeringBatchDisposition.batchId,
        0,
        opts,
        undefined,
        rationaleResumeContext,
      );
    } finally {
      if (!rationaleResumeContext.started) {
        await opts.rationaleResumeRuntime?.revokeUnstartedResume?.(target.request);
      }
      // Once the host start CAS has committed, every exit path must close the
      // invocation. The ordinary success/error paths finalize below; this
      // guard covers callback, hook, and audit exceptions after start.
      if (rationaleResumeContext.started && !rationaleResumeContext.terminalizationAttempted) {
        rationaleResumeContext.terminalizationAttempted = true;
        rationaleResumeContext.terminalized = await finishRationaleResume(
          rationaleResumeContext.started,
          false,
        );
      }
    }
  }

  /**
   * Which calls of this batch may join a concurrent segment. A hook that runs after a handler can open its own card
   * (hook command approval) after the call's decision turn has passed on, so while any post-execution hook exists the
   * whole batch stays ordered and cards keep appearing one at a time in order.
   */
  private async parallelSafePredicate(toolUses: readonly ToolUseBlock[], opts: ExecuteOptions): Promise<(toolUse: ToolUseBlock) => boolean> {
    const context = parallelSafetyContext(opts, this.approvalGate !== undefined);
    const declared = (toolUse: ToolUseBlock) => isParallelSafeInvocation(this.toolRegistry.findByName(toolUse.name), context);
    const ordered = () => false;
    if (toolUses.filter(declared).length < 2) return ordered;
    const cwd = opts.executionCwd ?? currentToolExecutionCwd() ?? process.cwd();
    if (await this.scriptHookManager?.hasPostExecutionHooks(cwd)) return ordered;
    return declared;
  }

  /** Hands a segment member's decision turn to the invocation `startNow` begins (consumed once by invokeOne). */
  private startWithDecisionTurn<T>(toolUse: ToolUseBlock, turn: OrderedDecisionTurn, startNow: () => Promise<T>): Promise<T> {
    this.orderedDecisionTurns.set(toolUse, turn);
    return startNow();
  }


  private async executeOne(
    toolUse: ToolUseBlock,
    groupId: string,
    displayOrder: number,
    opts?: ExecuteOptions,
  ): Promise<ToolResult>;
  private async executeOne(
    toolUse: ToolUseBlock,
    groupId: string,
    displayOrder: number,
    opts: ExecuteOptions,
    rationaleBatchContext: RationaleBatchExecutionContext,
  ): Promise<ToolResult | RationaleRequiredExecuteOneOutcome>;
  private async executeOne(
    toolUse: ToolUseBlock,
    groupId: string,
    displayOrder: number,
    opts: ExecuteOptions,
    rationaleBatchContext: undefined,
    rationaleResumeContext: RationaleResumeExecutionContext,
  ): Promise<ToolResult>;
  private async executeOne(
    toolUse: ToolUseBlock,
    groupId: string,
    displayOrder: number,
    opts: ExecuteOptions = {},
    rationaleBatchContext?: RationaleBatchExecutionContext,
    rationaleResumeContext?: RationaleResumeExecutionContext,
  ): Promise<ToolResult | RationaleRequiredExecuteOneOutcome> {
    return this.deliverToolResult(
      rationaleBatchContext
        ? this.invokeOne(toolUse, groupId, displayOrder, opts, rationaleBatchContext)
        : rationaleResumeContext
          ? this.invokeOne(toolUse, groupId, displayOrder, opts, undefined, rationaleResumeContext)
          : this.invokeOne(toolUse, groupId, displayOrder, opts),
      opts,
    );
  }

  /** The result callback waits on the turn journal, so delivery stays outside the admission the quit joins. */
  private async deliverToolResult<T extends ToolResult | RationaleRequiredExecuteOneOutcome>(
    started: Promise<InvocationResult<T>>,
    opts: ExecuteOptions,
  ): Promise<T> {
    const { result, reapprove } = await started;
    if (!isRationaleRequiredExecuteOneOutcome(result)) await opts.onToolResult?.(result as ToolResult);
    await reapprove?.();
    return result;
  }

  private async invokeOne(
    toolUse: ToolUseBlock,
    groupId: string,
    displayOrder: number,
    opts?: ExecuteOptions,
  ): Promise<InvocationResult<ToolResult>>;
  private async invokeOne(
    toolUse: ToolUseBlock,
    groupId: string,
    displayOrder: number,
    opts: ExecuteOptions,
    rationaleBatchContext: RationaleBatchExecutionContext,
  ): Promise<InvocationResult<ToolResult | RationaleRequiredExecuteOneOutcome>>;
  private async invokeOne(
    toolUse: ToolUseBlock,
    groupId: string,
    displayOrder: number,
    opts: ExecuteOptions,
    rationaleBatchContext: undefined,
    rationaleResumeContext: RationaleResumeExecutionContext,
  ): Promise<InvocationResult<ToolResult>>;
  private async invokeOne(
    toolUse: ToolUseBlock,
    groupId: string,
    displayOrder: number,
    opts: ExecuteOptions,
    rationaleBatchContext: undefined,
    rationaleResumeContext: undefined,
    hostTerminalReapproval: HostTerminalReapproval,
  ): Promise<InvocationResult<ToolResult>>;
  private async invokeOne(
    toolUse: ToolUseBlock,
    groupId: string,
    displayOrder: number,
    opts: ExecuteOptions = {},
    rationaleBatchContext?: RationaleBatchExecutionContext,
    rationaleResumeContext?: RationaleResumeExecutionContext,
    hostTerminalReapproval?: HostTerminalReapproval,
  ): Promise<InvocationResult<ToolResult | RationaleRequiredExecuteOneOutcome>> {
    // Taken synchronously before any await, so a replay or reapproval (new tool-use objects) never inherits it.
    // The turn is released at handler entry; an invocation that ends without running its handler is released by the
    // segment once its outcome is known, so the segment can stop on a rationale demand or a throw first.
    const decisionTurn = this.orderedDecisionTurns.get(toolUse);
    this.orderedDecisionTurns.delete(toolUse);
    return this.invokeAdmitted(toolUse, groupId, displayOrder, opts, decisionTurn,
      rationaleBatchContext, rationaleResumeContext, hostTerminalReapproval);
  }

  private async invokeAdmitted(
    toolUse: ToolUseBlock,
    groupId: string,
    displayOrder: number,
    opts: ExecuteOptions,
    decisionTurn: OrderedDecisionTurn | undefined,
    rationaleBatchContext?: RationaleBatchExecutionContext,
    rationaleResumeContext?: RationaleResumeExecutionContext,
    hostTerminalReapproval?: HostTerminalReapproval,
  ): Promise<InvocationResult<ToolResult | RationaleRequiredExecuteOneOutcome>> {
    // Sealed-but-open work is admitted and writes its host-shutdown row; only a closed audit refuses without one.
    // A sealed start takes back the attempt its rationale card held.
    // Background invocations can outlive their card without an enclosing turn.
    // Keep the admitting profile bound through the last handler admission check.
    const signals = [opts.abortSignal, turnExtensionPolicyContext.getStore()?.abortSignal, sessionTurnOwnerSignal()];
    const admission = admitToolInvocationWhileOpen(toolUse.name, AbortSignal.any(signals.filter((signal) => signal !== undefined)),
      rationaleResumeContext ? toolUse.id : undefined);
    if (!admission) {
      return { result: {
        tool_use_id: toolUse.id,
        content: t("be_executor.toolExecutionCancelled"),
        is_error: true,
        durationMs: 0,
      } };
    }
    const continuation: { reapproval?: HostTerminalReapproval } = {};
    let result: Awaited<ReturnType<typeof runToolInvocation>>;
    try {
      result = await runToolInvocation(
        {
          executeReplay: (replay, replayOpts) => this.executeOne(replay, randomUUID(), 0, replayOpts),
          toolRegistry: this.toolRegistry,
          skillAdmissionCheck: this.skillAdmissionCheck,
          hookRunner: this.hookRunner,
          permissionManager: this.permissionManager,
          approvalGate: this.approvalGate,
          rateLimiter: this.rateLimiter,
          bashAstValidator: this.bashAstValidator,
          scriptHookManager: this.scriptHookManager,
          sandboxFsContainedProvider: this.sandboxFsContainedProvider,
          workspaceRootLifecycleProvider: this.workspaceRootLifecycleProvider,
          auditWriter: this.auditWriter,
          tryUserApprovalMemorySkip: this.tryUserApprovalMemorySkip.bind(this),
          pluginOperationGrants: this.pluginOperationGrants,
          pluginGenerationAccessProvider: this.pluginGenerationAccessProvider,
          pluginOperationIdentityProvider: this.pluginOperationIdentityProvider,
          invocationTerminal: admission.terminal,
          ...(decisionTurn ? { releaseOrderedDecision: decisionTurn.release } : {}),
        },
        toolUse,
        groupId,
        displayOrder,
        { ...opts, abortSignal: admission.signal },
        rationaleBatchContext,
        rationaleResumeContext,
        hostTerminalReapproval,
        reapproval => { continuation.reapproval = reapproval; },
      );
    } catch (error) {
      // An invocation that threw before its terminal row ends with the host's.
      admission.settle(error);
      throw error;
    }
    if (isRationaleRequiredExecuteOneOutcome(result)) admission.suspend(toolUse.id);
    admission.settle();
    if ("tool_use_id" in result && admission.terminal.denyKind === "cancelled") {
      if (isExtensionSwitchedOffAbort(admission.terminal.bindAbortSignal().reason)) {
        const texts = [t("be_executor.extensionSwitchedOff"), t("be_executor.extensionSwitchedOffBeforeRun")];
        return { result: texts.includes(result.content) ? result : decorateToolResult(result, { content: texts[0], is_error: true }) };
      }
      const cancelled = t("be_executor.toolExecutionCancelled");
      const content = result.content && result.content !== cancelled ? `${cancelled}\n${result.content}` : cancelled;
      return { result: decorateToolResult(result, { content, is_error: true }) };
    }
    const reapproval = continuation.reapproval;
    if (reapproval === undefined || !("tool_use_id" in result) || !result.is_error) return { result };
    return {
      result,
      reapprove: async () => {
        if (admission.signal.aborted || toolInvocationsSealed()) return;
        // The original result is already delivered. The new card is a separately admitted invocation.
        await this.invokeOne(
          { ...toolUse, id: randomUUID(), input: structuredClone(reapproval.input) },
          randomUUID(), 0, { ...opts, executionCwd: reapproval.executionCwd },
          undefined, undefined, reapproval,
        );
      },
    };
  }


}

/**
 * Queued tools are started at the seal so each is admitted, and writes its host-shutdown row, while the audit is
 * open; the loop still delivers their results in order.
 */
function claimQueuedAtSeal<T>(count: number, start: (index: number) => Promise<T> | undefined): {
  take(index: number, startNow: () => Promise<T>): Promise<T>;
  withdraw(): void;
} {
  const claimed = new Map<number, Promise<T>>();
  let next = 0;
  const runInContext = AsyncLocalStorage.snapshot();
  const withdraw = claimAtToolInvocationSeal(() => runInContext(() => {
    for (; next < count; next += 1) {
      const started = start(next);
      if (!started) continue;
      started.catch(() => {});
      claimed.set(next, started);
    }
  }));
  return {
    take(index, startNow) {
      const started = claimed.get(index);
      if (started) {
        claimed.delete(index);
        return started;
      }
      next = Math.max(next, index + 1);
      return startNow();
    },
    withdraw,
  };
}
