import { resolveTrustedPowerShellExecutable } from "../../shared/powershell-executable.js";
import { projectFileBatches } from "./file-batch-offer.js";
import { combineResultRead } from "./result-read.js";
import { compactBashHelp } from "../../tools/bash-help.js";
import { compactBuiltinHelp } from "../../tools/compact-builtin-help.js";
import { isRecord } from "../../shared/is-record.js";
import type { ToolSchema } from "../llm/types.js";
import type { RoutineScope } from "../../shared/routines-types.js";
import { CALL_TOOL_NAME, TOOL_SEARCH_TOOL_NAME, type ToolRegistry } from "../../tools/registry.js";
import { EAGER_TOOL_EXPOSURE_CEILING, EXTENSION_TOOL_TOKEN_LIMIT } from "../../shared/tool-exposure-policy.js";
import { estimateTokens } from "../../shared/token-estimate.js";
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

// Change annotations on a request-local copy. Validators and the registry retain the original schema.
function compactFieldHelp(schema: ToolSchema["inputSchema"], fields: Readonly<Record<string, string>>): ToolSchema["inputSchema"] {
  const properties = { ...schema.properties };
  for (const [name, text] of Object.entries(fields)) {
    const field = properties[name];
    if (!isRecord(field) || typeof field.description !== "string") continue;
    properties[name] = { ...field, description: text };
  }
  return { ...schema, properties };
}

export function rebuildToolSchemas(toolRegistry: ToolRegistry, scope: ToolScope, refuseImages = false,
): ToolSchema[] {
    const raw = toolRegistry.getToolSchemasForScope(scope).filter(s => {
      if (refuseImages && toolRegistry.findByName(s.name)?.requiresImageInput) return false;
      // The registry includes the optional interpreter even on systems without an installation.
      return !scope.fileBatches || s.source !== "builtin" || s.name !== "powershell" || process.platform === "win32"
        || resolveTrustedPowerShellExecutable() !== null;
    });
    const combined = scope.resultRead && raw.some(s => s.source === "builtin" && s.name === "read_file")
      && raw.some(s => s.source === "builtin" && s.name === "read_tool_result_chunk");
    const result: ToolSchema[] = [];
    for (const s of raw) {
      try {
        const help = s.source !== "builtin" ? undefined
          : combined && s.name === "bash" ? compactBashHelp(s)
          : scope.compactTools ? compactBuiltinHelp(s.name) : undefined;
        const schema = s.input_schema as ToolSchema["inputSchema"];
        result.push({
          name: s.name,
          // A tool list can span multiple model requests in one turn.
          get description() {
            const text = help?.description ?? s.description;
            if (!scope.resultRead || s.source !== "builtin") return text;
            if (s.name === "edit_file") return `${text} Include enough context for one match. Use replaceAll only to change every match.`;
            if (s.name === "apply_patch") return `${text} Use unique context in file order. Matching can ignore surrounding whitespace and pick the first match.`;
            return text;
          },
          inputSchema: help?.fields ? compactFieldHelp(schema, help.fields) : schema,
        });
      } catch (err) {
      log.warn(`rebuildToolSchemas: tool '${s.name}' schema conversion failed, skipping: %s`,
        err,
      );
    }
    }
    if (scope.fileBatches) return projectFileBatches(result, toolRegistry);
    return combined ? combineResultRead(result) : result;
  }

export function resolveToolScope(
  input: string,
  deps: ConversationLoopDeps,
  state: {
    lastTurnScope: Set<string> | null;
    sessionActivatedPluginIds: Set<string>;
    extensionToolsHeldBack?: boolean;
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

    const deferral = shouldDeferToolSchemas(deps, activePluginIds, workspace, state.extensionToolsHeldBack);

    // Decided by the kind of run alone, so that the tool list stays the same through a conversation. Unattended runs keep
    // every builtin in the list: a stage refuses what it was not shown.
    const holdBuiltins = sessionId !== undefined && deps.headless !== true && !turnExtensionPolicyContext.getStore()?.headless
      && canLookUpTools(deps, workspace, sessionId);

    return {
      ...(workspace ? { workspace } : {}),
      ...(sessionId === undefined ? {} : { sessionId }),
      activePluginIds,
      ...(deps.forcedActiveToolNames ? { loadedToolNames: deps.forcedActiveToolNames } : {}),
      includeBuiltins: true,
      includeMcp: includesMcp(deps),
      // Unattended input is untrusted and cannot access arbitrary-egress builtins.
      includeEgress: deps.headless !== true,
      deferral,
      holdBuiltins,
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
  // Model-hidden app tools cannot count toward the exposure limit.
    for (const tool of deps.toolRegistry.getModelVisibleTools(workspace)) {
      if (tool.source === "plugin") {
        if (tool.pluginId && activePluginIds.has(tool.pluginId)) names.add(tool.name);
      } else if (tool.source === "mcp" && includeMcp) {
        names.add(tool.name);
      }
    }
    return names;
  }

/** Whether this run can reach a tool that is not in its list. A run with a fixed list may lack the lookup, and an unattended
 * stage refuses what it was not shown. */
function canLookUpTools(deps: ConversationLoopDeps, workspace?: string, sessionId?: string): boolean {
  if (turnExtensionPolicyContext.getStore()?.unattendedStage) return false;
  const visible = new Map(deps.toolRegistry.getModelVisibleTools(workspace).map((tool) => [tool.name, tool]));
  return [TOOL_SEARCH_TOOL_NAME, CALL_TOOL_NAME].every((name) => {
    const tool = visible.get(name);
    return tool?.source === "builtin" && (sessionId === undefined || tool.offeredInSession?.(sessionId) !== false);
  });
}

/**
 * Whether the extension and MCP tools in scope are held back: once their number or total size reaches its limit. A
 * conversation that holds them back goes on doing so, also when a server leaves, so its tool list changes at most once for this.
 */
export function shouldDeferToolSchemas(deps: ConversationLoopDeps, activePluginIds: Set<string>, workspace?: string, alreadyHeldBack = false,
): boolean {
    if (!canLookUpTools(deps, workspace)) return false;
    if (alreadyHeldBack) return true;
    const inScope = scopedToolNameSet(deps, activePluginIds, workspace);
    if (inScope.size >= EAGER_TOOL_EXPOSURE_CEILING) return true;
    let tokens = 0;
    return inScope.size > 0 && deps.toolRegistry.getToolSchemas(workspace).some((entry) => {
      if (!inScope.has(entry.name)) return false;
      tokens += estimateTokens(JSON.stringify({ name: entry.name, description: entry.description, input_schema: entry.input_schema }));
      return tokens >= EXTENSION_TOOL_TOKEN_LIMIT;
    });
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
