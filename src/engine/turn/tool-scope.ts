import type { ToolSchema } from "../llm/types.js";
import type { RoutineScope } from "../../shared/routines-types.js";
import { TOOL_SEARCH_TOOL_NAME, type ToolRegistry } from "../../tools/registry.js";
import {
  canDeferBuiltins,
  EAGER_TOOL_EXPOSURE_CEILING,
  EAGER_TOOL_EXPOSURE_TOKEN_BUDGET,
} from "../../shared/tool-exposure-policy.js";
import { budgetTokens } from "../../shared/token-estimate.js";
import { createLogger } from "../../lib/logger.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import type { ConversationLoopDeps, ToolScope } from "./types.js";

const log = createLogger("ave");

export function routinePluginToolScope(scope: RoutineScope | undefined, registry: ToolRegistry): Required<
  Pick<ConversationLoopDeps, "allowedPluginIds" | "forcedActivePluginIds" | "forcedActiveToolNames">
> {
  const allowedPluginIds = new Set(scope?.pluginIds.mode === "allow" ? scope.pluginIds.ids : []);
  const forcedActivePluginIds = new Set(scope?.forcedPluginIds ?? []);
  const forcedActiveToolNames = new Set(registry.listAll()
    .filter((tool) => tool.source === "plugin" && tool.pluginId && forcedActivePluginIds.has(tool.pluginId))
    .map((tool) => tool.name));
  return { allowedPluginIds, forcedActivePluginIds, forcedActiveToolNames };
}

function isBuiltinToolInventoryQuestion(input: string): boolean {
  const text = input.toLowerCase();
  const mentionsTool = /tool|툴|도구/.test(text);
  const mentionsBuiltin = /builtin|built-in|빌트인|내장|기본/.test(text);
  const mentionsNonBuiltin = /plugin|플러그인|mcp/.test(text);
  return mentionsTool && mentionsBuiltin && !mentionsNonBuiltin;
}

export function rebuildToolSchemas(toolRegistry: ToolRegistry, scope: ToolScope,
): ToolSchema[] {
    const raw = toolRegistry.getToolSchemasForScope(scope);
    const result: ToolSchema[] = [];
    for (const s of raw) {
      try {
        result.push({
          name: s.name,
          // A tool list can span multiple model requests in one turn.
          get description() { return s.description; },
          inputSchema: s.input_schema as ToolSchema["inputSchema"],
        });
      } catch (err) {
      log.warn(`rebuildToolSchemas: tool '${s.name}' schema conversion failed, skipping: %s`,
        err,
      );
    }
    }
    return result;
  }

export function resolveToolScope(
  input: string,
  deps: ConversationLoopDeps,
  state: {
    lastTurnScope: Set<string> | null;
    lastTurnToolNames: Set<string> | null;
    sessionActivatedPluginIds: Set<string>;
    sessionToolSearches: number;
    approvalReasonPrefix?: string;
  },
  turnScopedPluginIds: ReadonlySet<string> = new Set(),
  workspace?: string,
  sessionId?: string,
): ToolScope {
    const resetCarryForward = isBuiltinToolInventoryQuestion(input);
    const activePluginIds = new Set(
    resetCarryForward ? new Set<string>() : (state.lastTurnScope ?? new Set<string>()),
  );
    for (const pluginId of deps.forcedActivePluginIds ?? []) {
      activePluginIds.add(pluginId);
    }
    const allowed = deps.allowedPluginIds;
    if (allowed) {
      const effectiveAllowed = new Set(allowed);
      for (const pluginId of deps.forcedActivePluginIds ?? []) {
        effectiveAllowed.add(pluginId);
      }
      for (const pluginId of [...activePluginIds]) {
        if (!effectiveAllowed.has(pluginId)) activePluginIds.delete(pluginId);
      }
    }

    // Disabled plugins stay loaded but leave model scope next turn.
    const pluginRuntime = deps.pluginRuntime;
    if (pluginRuntime) {
      for (const pluginId of [...activePluginIds]) {
        // Session-activated plugins keep scope without persisting registry enabled state.
        if (
          !pluginRuntime.isPluginEnabled(pluginId) &&
          !state.sessionActivatedPluginIds.has(pluginId)
        ) {
          activePluginIds.delete(pluginId);
        }
      }
    }

    // A user-selected plugin prompt scopes its plugin for this turn only: installed, enabled and allowed, or nothing.
    const turnOnlyPluginIds = new Set<string>();
    const installedPluginIds = new Set(turnScopedPluginIds.size > 0 ? pluginRuntime?.listPluginIds() ?? [] : []);
    for (const pluginId of turnScopedPluginIds) {
      if (activePluginIds.has(pluginId) || !installedPluginIds.has(pluginId)) continue;
      if (pluginRuntime?.isPluginEnabled(pluginId) === false) continue;
      if (filterAllowedPluginIds(deps, [pluginId]).length === 0) continue;
      activePluginIds.add(pluginId);
      turnOnlyPluginIds.add(pluginId);
    }

    // Count only eligible plugin/MCP tools; expose eagerly below the ceiling and defer at or above it.
    const deferral = shouldDeferToolSchemas(deps, activePluginIds, workspace);

    // Keep the loading order of surface tools even when a builtin inventory question resets plugin scope.
    const activeToolNames = new Set<string>();
    const forcedToolNames = new Set<string>();
    const inScopeToolNames = scopedToolNameSet(deps, activePluginIds, workspace);
    const visible = deps.toolRegistry.getModelVisibleTools(workspace);
    const registered = new Map(visible.map((tool) => [tool.name, tool]));
    for (const name of state.lastTurnToolNames ?? []) {
      if (registered.get(name)?.deferredInSession || (!resetCarryForward && inScopeToolNames.has(name))) {
        activeToolNames.add(name);
      }
    }
    // Forced names cannot expose tools excluded from the model-visible registry.
    for (const name of deps.forcedActiveToolNames ?? []) {
      if (registered.has(name)) {
        activeToolNames.add(name);
        forcedToolNames.add(name);
      }
    }

    // Pin the initial surface decision for the turn. Unattended stages refuse tools they were not shown.
    const policy = turnExtensionPolicyContext.getStore();
    const search = registered.get(TOOL_SEARCH_TOOL_NAME);
    const deferSurfaces = sessionId !== undefined && deps.headless !== true && !policy?.headless && !policy?.unattendedStage
      && canDeferBuiltins(0, state.sessionToolSearches, state.approvalReasonPrefix)
      && search?.source === "builtin" && search.offeredInSession?.(sessionId) !== false;
    const deferredBuiltinNames = new Set<string>();
    for (const tool of visible) {
      if (tool.source !== "builtin" || !tool.deferredInSession || activeToolNames.has(tool.name)) continue;
      if (deferSurfaces && tool.offeredInSession?.(sessionId) !== false && tool.deferredInSession(sessionId)) {
        deferredBuiltinNames.add(tool.name);
      } else {
        activeToolNames.add(tool.name);
      }
    }

    return {
      ...(workspace ? { workspace } : {}),
      ...(sessionId === undefined ? {} : { sessionId }),
      activePluginIds,
      activeToolNames,
      forcedToolNames,
      includeBuiltins: true,
      includeMcp: includesMcp(deps),
      // Unattended input is untrusted and cannot access arbitrary-egress builtins.
      includeEgress: deps.headless !== true,
      deferral,
      ...(deferredBuiltinNames.size > 0 ? { deferredBuiltinNames } : {}),
      ...(turnOnlyPluginIds.size > 0 ? { turnOnlyPluginIds } : {}),
    };
  }

// Plugin scope the next turn inherits: everything active except this turn's prompt-only scope.
export function carriedPluginIds(scope: ToolScope): Set<string> {
  const carried = new Set(scope.activePluginIds);
  for (const pluginId of scope.turnOnlyPluginIds ?? []) carried.delete(pluginId);
  return carried;
}

function includesMcp(deps: ConversationLoopDeps): boolean {
  return deps.headless !== true || deps.unattendedMcpEnabled === true;
}

function scopedToolNameSet(deps: ConversationLoopDeps, activePluginIds: Set<string>, workspace?: string,
): Set<string> {
    const includeMcp = includesMcp(deps);
    const names = new Set<string>();
  // Model-hidden app tools cannot count toward eager limits or become preloaded.
    for (const tool of deps.toolRegistry.getModelVisibleTools(workspace)) {
      if (tool.source === "plugin") {
        if (tool.pluginId && activePluginIds.has(tool.pluginId)) names.add(tool.name);
      } else if (tool.source === "mcp" && includeMcp) {
        names.add(tool.name);
      }
    }
    return names;
  }

export function shouldDeferToolSchemas(deps: ConversationLoopDeps, activePluginIds: Set<string>, workspace?: string,
): boolean {
    const inScope = scopedToolNameSet(deps, activePluginIds, workspace);
    // Count limits prevent pathological eager catalogs even without token estimates.
    if (inScope.size >= EAGER_TOOL_EXPOSURE_CEILING) return true;
    if (inScope.size === 0) return false;
    // Below the count ceiling, defer if actual in-scope schema tokens exceed budget; exclude builtins.
    const schemas = deps.toolRegistry
      .getToolSchemas(workspace)
      .filter((entry) => inScope.has(entry.name));
    const estimatedTokens = budgetTokens(JSON.stringify({ tools: schemas }));
    return estimatedTokens >= EAGER_TOOL_EXPOSURE_TOKEN_BUDGET;
  }

export function filterAllowedPluginIds(deps: ConversationLoopDeps, pluginIds: string[],
): string[] {
    const allowed = deps.allowedPluginIds;
    if (!allowed) return pluginIds;
    const effectiveAllowed = new Set(allowed);
    for (const pluginId of deps.forcedActivePluginIds ?? []) {
      effectiveAllowed.add(pluginId);
    }
    return pluginIds.filter((id) => effectiveAllowed.has(id));
  }

export function nextCarryForwardToolNames(
  deps: ConversationLoopDeps,
    scope: ToolScope,
    toolCalls: Array<{ name: string }>,
  ): Set<string> {
    const inScopeToolNames = scopedToolNameSet(deps, carriedPluginIds(scope));
    const next = new Set<string>();

    for (const name of scope.forcedToolNames) {
      if (inScopeToolNames.has(name)) next.add(name);
    }
    for (const call of toolCalls) {
      if (inScopeToolNames.has(call.name)) next.add(call.name);
    }
    // Surface-gated builtins this turn loaded stay loaded: closing the surface never shrinks the tools block.
    for (const name of scope.activeToolNames) {
      if (deps.toolRegistry.findByName(name)?.deferredInSession) next.add(name);
    }

    return next;
  }
