import { isHostExitAbort } from "../../shared/host-exit-abort.js";
import { isExtensionSwitchedOffAbort } from "../../shared/extension-switched-off-abort.js";
// Keep complementary containment relaxation and read-approval blocks together in invocation-authorization.
// A denied write must never become allowed; read relaxation must retain exactly the same conditions.
import {
  buildAllowedScope,
  buildRuntimeAllowedDirectories,
} from "../../permissions/allowed-directories.js";
import {
  createEffectLedger,
  currentEffectLedger,
  type EffectLedger,
} from "../../permissions/effect-ledger.js";
import type { PermissionCheckResult } from "../../permissions/permission-manager.js";
import type { ToolExecutionAuditMetadata } from "./permission-decision.js";
import { t } from "../../i18n/index.js";
import { isOwnComputerJob } from "../../shared/chat-origin.js";
import { withSharedLookups } from "../../shared/local-path-io.js";
import type { ToolSource, TrustLevel, ToolCategory } from "../types.js";
import type {
  ToolCallMeta,
  ToolExecutorCallbacks,
  ToolPermissionContext,
  ToolResult,
  ToolUseBlock,
} from "../executor.js";
import type { AuditWriter } from "./audit-writer.js";
import { commitTerminalRow, type InvocationTerminal, type TerminalRowWriter } from "../invocation-ledger.js";
import { extensionSwitchedOffRefusal, hostShutdownDenial, userAbortRefusal } from "./approval-outcome.js";
import { emitToolStart } from "./display-mask.js";

// Record per-invocation state while stage-local permission, category, and scope mutations remain coordinated at authorization boundaries.
interface InvocationContext {
  // Permission changes across reviewer, memory, approval, and coordinated containment relaxation.
  permissionResult: PermissionCheckResult | undefined;
  source: ToolSource;
  trust: TrustLevel;
  // Category may be host-reclassified before containment relaxation reads it.
  invocationCategory: ToolCategory;
  /** Layer-1 allowed scope; widened in place by applyApprovedDirectory. */
  allowedScope: { directories: string[] };
  // Runtime directories widen together with allowedScope after an approved grant.
  runtimeAllowedDirectories: string[];
  // Observability-only invocation ledger bound around execution.
  effectLedger: EffectLedger;
  /** Ambient parent ledger, captured BEFORE opening this invocation's own. */
  parentEffectLedger: EffectLedger | undefined;
  // Fresh additional-directory snapshot used as the merge base for grants.
  baseAdditionalDirectories: readonly string[];
}

export type InitialInvocationState = Pick<
  InvocationContext,
  | "baseAdditionalDirectories"
  | "allowedScope"
  | "runtimeAllowedDirectories"
  | "parentEffectLedger"
  | "effectLedger"
>;

export function createInvocationContext(
  permissionContext: ToolPermissionContext,
  executionCwd: string,
  correlationId: string,
): InitialInvocationState {
  // Refresh additional directories per invocation so earlier grants in an ordered batch are visible.
  const baseAdditionalDirectories: readonly string[] =
    permissionContext.getAdditionalDirectories?.()
    ?? permissionContext.additionalDirectories
    ?? [];
  const jobFolderOnly = isOwnComputerJob(permissionContext.remoteControllerAuthority);
  // Both lists check the same folders against the same protected rows, so each path is looked up once for the pair.
  const { allowedScope, runtimeAllowedDirectories } = withSharedLookups(() => ({
    allowedScope: buildAllowedScope(baseAdditionalDirectories, executionCwd, jobFolderOnly),
    runtimeAllowedDirectories: buildRuntimeAllowedDirectories(baseAdditionalDirectories, executionCwd, jobFolderOnly),
  }));
  // Capture the parent ledger first so delegated mutations propagate to wrappers and cannot appear read-only.
  const parentEffectLedger = currentEffectLedger();
  const effectLedger = createEffectLedger(correlationId, parentEffectLedger);
  return {
    baseAdditionalDirectories,
    allowedScope,
    runtimeAllowedDirectories,
    parentEffectLedger,
    effectLedger,
  };
}

export interface UserAbortDeps {
  // Attribute cancellation to post-hook finalInput when available.
  input: Record<string, unknown>;
  toolUse: ToolUseBlock;
  meta: ToolCallMeta;
  callbacks: ToolExecutorCallbacks | undefined;
  source: ToolSource;
  trust: TrustLevel;
  invocationCategory: ToolCategory;
  sessionId: string | undefined;
  permissionContext: ToolPermissionContext | undefined;
  executionCwd: string;
  startTime: number;
  auditWriter: AuditWriter;
  abortSignal?: AbortSignal;
  approvalCancellation?: { content: string; permission: PermissionCheckResult };
  audit?: ToolExecutionAuditMetadata;
  onCancelled?: () => void;
  /** The attempt's terminal ledger; its claim refuses a row the host already wrote. */
  terminal: InvocationTerminal;
}

// Emit cancellation result and its fixed cancellation row without participating in containment relaxation.
export async function returnUserAbort(deps: UserAbortDeps): Promise<ToolResult> {
  const {
    input,
    toolUse,
    meta,
    callbacks,
    source,
    trust,
    invocationCategory,
    sessionId,
    permissionContext,
    executionCwd,
    startTime,
    auditWriter,
    abortSignal,
    approvalCancellation,
    audit,
  } = deps;
  const hostShutdown = isHostExitAbort(abortSignal?.reason);
  const switchedOff = isExtensionSwitchedOffAbort(abortSignal?.reason);
  const classified = hostShutdown || switchedOff ? undefined : approvalCancellation;
  const msg = switchedOff ? t("be_executor.extensionSwitchedOffBeforeRun")
    : classified?.content ?? t("be_executor.toolExecutionCancelled");
  const durationMs = Date.now() - startTime;
  const abortedPermission = hostShutdown ? hostShutdownDenial()
    : switchedOff ? extensionSwitchedOffRefusal() : classified?.permission ?? userAbortRefusal();
  if (classified || switchedOff) meta.cancelled = true;
  emitToolStart(callbacks, toolUse.name, input, meta);
  callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
  // A user abort and the host's quit are cancellations: no permission refused the call.
  const write = (row: TerminalRowWriter) => auditWriter.auditToolCall(
    sessionId,
    toolUse.name,
    source,
    trust,
    input,
    msg,
    true,
    startTime,
    abortedPermission,
    Infinity,
    permissionContext,
    invocationCategory,
    executionCwd,
    undefined,
    hostShutdown ? "host-shutdown" : "user-abort",
    undefined,
    audit,
    { row, kind: "cancelled" },
  );
  const before = deps.terminal.state;
  await commitTerminalRow(deps.terminal, write);
  if (before === "open" && deps.terminal.denyKind === "cancelled") deps.onCancelled?.();
  return { tool_use_id: toolUse.id, content: msg, is_error: true, durationMs };
}
