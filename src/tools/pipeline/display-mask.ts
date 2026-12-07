import { isPiiRedactionEnabled, maskSensitiveData } from "../../audit/dlp-filter.js";
import {
  getHostShellExecutionPlanCacheIdentity,
  type HostShellExecutionPlanAuditProjection,
} from "../../permissions/host-shell-execution-plan.js";
import type { PermissionReviewEvent } from "../../shared/permission-review-status.js";
import type { ApprovalMemory, ApprovalMemoryScope } from "../../shared/permissions-events.js";
import { matchesMcpToolApprovalMemory } from "../../shared/mcp-tool-approval.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { projectRootKey } from "../../shared/project-identity.js";
import { resolvePhysicalFilesystemPath } from "../../shared/shell-filesystem-path.js";
import { parsePatchEnvelope } from "../../shared/patch-envelope.js";
import type { Tool } from "../base.js";
import { preserveUserOwnedBrowserScope } from "../../permissions/user-owned-browser-scope.js";
import type {
  ToolCallMeta,
  ToolExecutorCallbacks,
} from "../executor.js";

// Resolve privacy masking once per input so a mid-walk setting change cannot produce mixed display state.
function maskDisplayValue(value: unknown, pii: boolean): unknown {
  if (typeof value === "string") {
    return maskSensitiveData(value, { pii }).masked;
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskDisplayValue(item, pii));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, maskDisplayValue(item, pii)]),
    );
  }
  return value;
}

export function maskToolInputForDisplay(input: Record<string, unknown>): Record<string, unknown> {
  return maskDisplayValue(input, isPiiRedactionEnabled()) as Record<string, unknown>;
}

export function summarizeInputForDeferred(input: Record<string, unknown>): string {
  try {
    return maskSensitiveData(JSON.stringify(input), {
      pii: isPiiRedactionEnabled(),
    }).masked.slice(0, 1000);
  } catch {
    return "[unserializable input]";
  }
}

export interface InvocationApprovalIdentity {
  readonly approvalCacheKey: string | undefined;
  readonly approvalMemory: ApprovalMemory;
}

export const ARGS_APPROVAL_MEMORY: ApprovalMemory = Object.freeze({ kind: "args" });

// Only approvalMemoryScope enables target-wide memory; bind it to the sealed shell plan to prevent cross-substrate reuse.
async function approvalMemoryFor(
  tool: Tool,
  input: Record<string, unknown>,
  cwd: string,
  hostShellExecutionPlan?: HostShellExecutionPlanAuditProjection,
  sessionId?: string,
): Promise<ApprovalMemory> {
  const scope = await tool.approvalMemoryScope?.(input, sessionId === undefined ? { cwd } : { cwd, sessionId });
  return scope === undefined ? ARGS_APPROVAL_MEMORY : approvalMemoryForScope(tool, input, scope, hostShellExecutionPlan);
}

function approvalMemoryForScope(
  tool: Tool,
  input: Record<string, unknown>,
  scope: ApprovalMemoryScope,
  hostShellExecutionPlan?: HostShellExecutionPlanAuditProjection,
): ApprovalMemory {
  const executionPlan = hostShellExecutionPlan === undefined
    ? null
    : getHostShellExecutionPlanCacheIdentity(hostShellExecutionPlan);
  // Cached origin policy must use the live tab/document, never select a stale target.
  // Terminal decisions bind command, terminal, and directory to identify the sealed host target.
  const isFileWritePath = tool.source === "builtin" && scope.kind === "path" && executionPlan === null
    && ["write_file", "edit_file", "multi_edit", "apply_patch"].includes(tool.name);
  let fileWriteScope: { kind: "path"; path: string; nativePath: string } | undefined;
  if (isFileWritePath && scope.kind === "path" && process.platform === "win32") {
    // Keep case-distinct files apart in Windows directories that opt into case sensitivity.
    // Canonicalize the existing ancestor while preserving the case of any new components.
    let nativePath = scope.path;
    try {
      nativePath = resolvePhysicalFilesystemPath(scope.path, "", Number.POSITIVE_INFINITY);
    } catch {
      // An unverified spelling only shares the key with the same spelling.
    }
    fileWriteScope = { ...scope, path: projectRootKey(scope.path) ?? scope.path, nativePath };
  }
  const memoryScope = fileWriteScope ?? (scope.kind === "browser-origin"
    ? { kind: scope.kind, origin: scope.origin, tabOpener: scope.tabOpener }
    : scope.kind === "browser-agent-tabs" ? { kind: scope.kind }
      : scope.kind === "terminal-command" ? {
        // A host terminal command is never remembered; its key still names every sealed field so no two targets share one.
        kind: scope.kind,
        commandSha256: scope.commandSha256,
        tabId: scope.tabId,
        lane: scope.lane,
        terminalSessionId: scope.terminalSessionId,
        sessionId: scope.sessionId,
        turnId: scope.turnId,
        shell: scope.shell,
        physicalCwd: scope.physicalCwd,
        cwdDevice: scope.cwdDevice,
        cwdInode: scope.cwdInode,
        controlGeneration: scope.controlGeneration,
      }
        : scope);
  const patch = tool.source === "builtin" && tool.name === "apply_patch" && typeof input.patch === "string"
    ? parsePatchEnvelope(input.patch) : undefined;
  const deletesFile = patch?.ok === true && patch.operations.some((operation) => operation.kind === "delete");
  const memoryTool = deletesFile ? "apply_patch-delete" : tool.name;
  const frozenScope = Object.freeze({ ...scope });
  if (frozenScope.kind === "browser-origin") preserveUserOwnedBrowserScope(scope, frozenScope);
  return Object.freeze({
    kind: "key",
    key: `${isFileWritePath ? "file-write-path" : memoryTool}:${canonicalStringify({ scope: memoryScope, executionPlan })}`,
    scope: frozenScope,
  });
}

export async function approvalIdentityFor(
  tool: Tool,
  input: Record<string, unknown>,
  cwd: string,
  hostShellExecutionPlan?: HostShellExecutionPlanAuditProjection,
  sessionId?: string,
): Promise<InvocationApprovalIdentity> {
  const identity = {
    approvalCacheKey: approvalCacheKeyFor(tool, input, cwd, hostShellExecutionPlan),
    approvalMemory: await approvalMemoryFor(tool, input, cwd, hostShellExecutionPlan, sessionId),
  };
  if (identity.approvalMemory.kind === "key" && identity.approvalMemory.scope.kind === "mcp-tool" &&
      (!matchesMcpToolApprovalMemory({ source: tool.source, toolName: tool.name, mcpServerId: tool.mcpServerId, ...identity }) ||
       tool.mcpRuleIdentity?.tool !== identity.approvalMemory.scope.toolName)) {
    throw new Error("Tool approval scope does not match the registered tool");
  }
  return identity;
}

export function approvalCacheKeyFor(
  tool: Tool,
  input: Record<string, unknown>,
  cwd: string,
  hostShellExecutionPlan?: HostShellExecutionPlanAuditProjection,
): string | undefined {
  const rawKey = tool.approvalCacheKey?.(input, { cwd });
  const key = rawKey?.trim();
  if (rawKey !== undefined && !key) {
    throw new Error(`approvalCacheKey for ${tool.name} returned an empty key`);
  }
  const base = key === undefined ? undefined : `${tool.name}:${key}`;
  if (hostShellExecutionPlan === undefined) return base;

  const planIdentity = getHostShellExecutionPlanCacheIdentity(
    hostShellExecutionPlan,
  );
  // Partition canonical shell approvals by sealed execution plan even without a tool-specific cache key.
  return base === undefined
    ? `${tool.name}:${planIdentity}`
    : `${base}:${planIdentity}`;
}

export function emitToolStart(
  callbacks: ToolExecutorCallbacks | undefined,
  name: string,
  input: Record<string, unknown>,
  meta: ToolCallMeta,
): void {
  callbacks?.onToolStart?.(name, maskToolInputForDisplay(input), meta);
}

export function emitPermissionReview(
  callbacks: ToolExecutorCallbacks | undefined,
  event: PermissionReviewEvent,
): void {
  callbacks?.onPermissionReview?.(event);
}
