import type { ToolSchema } from "../llm/types.js";
import type { RoutineScope } from "../../shared/routines-types.js";
import { TOOL_SEARCH_TOOL_NAME, type ToolRegistry } from "../../tools/registry.js";
import {
  EAGER_TOOL_EXPOSURE_CEILING,
  EAGER_TOOL_EXPOSURE_TOKEN_BUDGET,
} from "../../shared/tool-exposure-policy.js";
import { estimateTokens } from "../auto-compact.js";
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

  // Restrict carried and explicit loaded names to tools whose owner plugin remains in scope.
  const activeToolNames = new Set<string>();
    const forcedToolNames = new Set<string>();
    const inScopeToolNames = scopedToolNameSet(deps, activePluginIds, workspace);
  for (const name of resetCarryForward ? [] : (state.lastTurnToolNames ?? [])) {
      if (inScopeToolNames.has(name)) activeToolNames.add(name);
    }
    // Forced names cannot expose tools excluded from the model-visible registry.
    const registeredToolNames = new Set(deps.toolRegistry.getModelVisibleTools(workspace).map((tool) => tool.name),
  );
    for (const name of deps.forcedActiveToolNames ?? []) {
      if (registeredToolNames.has(name)) {
        activeToolNames.add(name);
        forcedToolNames.add(name);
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
      ...withDeferredBuiltins(deps, state.lastTurnToolNames, workspace, sessionId),
      ...(turnOnlyPluginIds.size > 0 ? { turnOnlyPluginIds } : {}),
    };
  }

// A surface-gated builtin starts the turn deferred while its window surface is absent. Only where tool_search can load it,
// never headless or in an unattended stage or its children (they refuse calls they were not shown), and never again once
// loaded in this conversation, so the cached tools block never shrinks.
function withDeferredBuiltins(deps: ConversationLoopDeps, loadedBefore: ReadonlySet<string> | null, workspace?: string, sessionId?: string,
): { deferredBuiltinNames?: Set<string> } {
  const policy = turnExtensionPolicyContext.getStore();
  if (deps.headless === true || policy?.headless === true || policy?.unattendedStage || sessionId === undefined) return {};
  const visible = deps.toolRegistry.getModelVisibleTools(workspace);
  if (!visible.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME)) return {};
  const names = new Set<string>();
  for (const tool of visible) {
    if (tool.source !== "builtin" || !tool.deferredInSession || loadedBefore?.has(tool.name)) continue;
    if (tool.offeredInSession?.(sessionId) === false) continue;
    if (tool.deferredInSession(sessionId)) names.add(tool.name);
  }
  return names.size > 0 ? { deferredBuiltinNames: names } : {};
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
    const estimatedTokens = estimateTokens(JSON.stringify({ tools: schemas }));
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
    for (const tool of deps.toolRegistry.getModelVisibleTools()) {
      if (tool.source === "builtin" && tool.deferredInSession
        && (!scope.deferredBuiltinNames?.has(tool.name) || scope.activeToolNames.has(tool.name))) next.add(tool.name);
    }

    return next;
  }
