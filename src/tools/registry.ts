// Deny rules hide blocked tools; all model listings also exclude app-only tools.
// Keep app-only tools registered so card execution still traverses risk, approval, and audit.
import { isModelExposedTool, type Tool } from "./base.js";
import { onDemandBuiltins } from "./on-demand-builtins.js";
import type { DenyRule } from "./types.js";
import { compareSemver } from "../shared/semver-compare.js";
import { createLogger } from "../lib/logger.js";

const log = createLogger("tool-registry");

// Registry owns the stable search tool name; the conversation owns eager versus deferred exposure.
export const TOOL_SEARCH_TOOL_NAME = "tool_search";
export const CALL_TOOL_NAME = "call_tool";

export interface ToolSchemaEntry {
  name: string;
  description: string;
  /** Host text that goes with the definition; see {@link Tool.guidance}. */
  guidance?: () => readonly string[];
  input_schema: unknown;
  source: Tool["source"];
  category: Tool["category"];
  pluginId?: string;
  workerId?: string;
  mcpServerId?: string;
}

export interface ToolCatalogEntry {
  name: string;
  /** What its server calls it. */
  plainName?: string;
  description: string;
  /** Other words people use for it; only searched, never shown. */
  searchWords?: string;
  source: Tool["source"];
  pluginId?: string;
  workerId?: string;
  mcpServerId?: string;
}

export interface PreparedMcpRegistryReplacement {
  readonly replacementTools: readonly Tool[];
  publish(): void;
  cancel(): void;
}

export interface PreparedPluginRegistryReplacement {
  readonly replacementTools: readonly Tool[];
  publish(): void;
  cancel(): void;
}

// Keep catalogue descriptions to the first sentence and about 100 characters.
function trimCatalogDescription(description: string): string {
  const oneLine = description.replace(/\s+/g, " ").trim();
  const firstSentence = oneLine.split(/(?<=\.)\s/)[0] ?? oneLine;
  const candidate = firstSentence.length > 0 ? firstSentence : oneLine;
  return candidate.length > 100 ? `${candidate.slice(0, 97)}...` : candidate;
}

function offeredInSession(tool: Tool, sessionId: string | undefined): boolean {
  if (tool.offeredInSession === undefined) return true;
  return sessionId !== undefined && tool.offeredInSession(sessionId);
}

function schemaEntryForTool(tool: Tool, inputSchema: unknown): ToolSchemaEntry {
  return {
    name: tool.name,
    get description() { return tool.description; },
    ...(tool.guidance ? { guidance: tool.guidance } : {}),
    input_schema: inputSchema,
    source: tool.source,
    category: tool.category,
    ...(tool.pluginId ? { pluginId: tool.pluginId } : {}),
    ...(tool.workerId ? { workerId: tool.workerId } : {}),
    ...(tool.mcpServerId ? { mcpServerId: tool.mcpServerId } : {}),
  };
}

function schemaEntryOrNull(tool: Tool, converted?: ReadonlyMap<Tool, unknown>): ToolSchemaEntry | null {
  // Warn and drop malformed schemas without failing the whole turn's tool scope.
  try {
    return schemaEntryForTool(tool, converted?.has(tool) ? converted.get(tool) : tool.toJsonSchema());
  } catch (err) {
    log.warn(`toJsonSchema failed for '${tool.name}': %s`, (err as Error).message);
    return null;
  }
}

/** What a run offers and which of it stands in the tool list. */
export interface ToolOfferScope {
  workspace?: string;
  /** The conversation the request is for; a tool offered per conversation is withheld without one. */
  sessionId?: string;
  activePluginIds: Set<string> | string[];
  /** Tools a fixed list names: always in the tool list. */
  loadedToolNames?: ReadonlySet<string>;
  includeBuiltins: boolean;
  includeMcp: boolean;
  includeEgress: boolean;
  /** At either the count or token limit extension and MCP tools are held back; absent means they are. */
  deferral?: boolean;
  /** Builtins with {@link Tool.onDemand} are held back. */
  holdBuiltins?: boolean;
  /** The session was created with extra catalog entries for memory updates and skill resources. */
  referenceCatalog?: true;
  fileBatches?: true;
}

function referenceCatalogLine(tool: Tool) {
  if (tool.source === "builtin" && (tool.name === "memory_write" || tool.name === "skill_read")) return onDemandBuiltins[tool.name];
  return undefined;
}

function isHeldBack(tool: Tool, scope: ToolOfferScope, offered: readonly Tool[]): boolean {
  if (scope.loadedToolNames?.has(tool.name)) return false;
  if (tool.source !== "builtin") return scope.deferral !== false;
  if (scope.holdBuiltins !== true) return false;
  if (scope.fileBatches && ["multi_edit", "open_document", "powershell"].includes(tool.name)) return false;
  if (tool.onDemand) return true;
  // Recheck the live offer: a fixed list or a deny rule may remove either half of the lookup path.
  return scope.referenceCatalog === true && scope.sessionId !== undefined && scope.loadedToolNames === undefined
    && referenceCatalogLine(tool) !== undefined
    && [TOOL_SEARCH_TOOL_NAME, CALL_TOOL_NAME].every((name) =>
      offered.some((entry) => entry.source === "builtin" && entry.name === name && !entry.onDemand));
}

function catalogEntryForTool(tool: Tool): ToolCatalogEntry {
  const onDemand = tool.onDemand ?? referenceCatalogLine(tool)?.();
  return {
    name: tool.name,
    ...(tool.mcpRuleIdentity ? { plainName: tool.mcpRuleIdentity.tool } : {}),
    description: onDemand?.when ?? trimCatalogDescription(tool.description),
    ...(onDemand ? { searchWords: onDemand.searchWords } : {}),
    source: tool.source,
    ...(tool.pluginId ? { pluginId: tool.pluginId } : {}),
    ...(tool.workerId ? { workerId: tool.workerId } : {}),
    ...(tool.mcpServerId ? { mcpServerId: tool.mcpServerId } : {}),
  };
}

function toolOwnerKey(tool: Tool): string {
  if (tool.source === "builtin") return "builtin";
  if (tool.source === "plugin") {
    if (!tool.pluginId) {
      throw new Error(`Plugin tool '${tool.name}' is missing pluginId`);
    }
    return `plugin:${tool.pluginId}`;
  }
  if (tool.source === "mcp") {
    if (!tool.mcpServerId) {
      throw new Error(`MCP tool '${tool.name}' is missing mcpServerId`);
    }
    return `mcp:${tool.mcpServerId}`;
  }
  throw new Error(`Unsupported tool source for '${tool.name}': ${String(tool.source)}`);
}

function assertToolGovernanceShape(tool: Tool): void {
  const external = tool.source !== "builtin";
  const hasDecisionOverride = tool.decisionOverride !== undefined;
  const hasDynamicCategory = tool.categoryForInput !== undefined;

  if (external && tool.category === "meta") {
    throw new Error(`External tool '${tool.name}' cannot declare the host-only meta category`);
  }
  if (external && hasDecisionOverride) {
    throw new Error(`External tool '${tool.name}' cannot declare decisionOverride`);
  }
  if (external && hasDynamicCategory) {
    throw new Error(`External tool '${tool.name}' cannot declare categoryForInput`);
  }
  // Plugin and external tools are held back by the token limit alone.
  if (external && tool.onDemand !== undefined) {
    throw new Error(`External tool '${tool.name}' cannot declare onDemand`);
  }
  if (tool.category === "meta") {
    if (hasDynamicCategory) {
      throw new Error(`Meta tool '${tool.name}' cannot declare categoryForInput`);
    }
    if (
      tool.decisionOverride !== "ask" &&
      tool.decisionOverride !== "always-allow-with-audit"
    ) {
      throw new Error(
        `Builtin meta tool '${tool.name}' requires a supported decisionOverride`,
      );
    }
    return;
  }
  if (hasDecisionOverride) {
    throw new Error(`Non-meta builtin tool '${tool.name}' cannot declare decisionOverride`);
  }
}

export class ToolRegistry {
  // Cache the owner's semver-latest tool by name.
  private tools = new Map<string, Tool>();
  // Retain every registered version for pinned lookups while model listings use the latest.
  private versioned = new Map<string, Map<string, Tool>>();
  private denyRules: DenyRule[] = [];
  private generation = 0;
  private readonly reservedMcpToolNames = new Map<string, symbol>();
  private readonly reservedPluginOwners = new Map<string, symbol>();
  private readonly reservedMcpOwners = new Map<string, symbol>();
  // A sub-agent scope that names browser actions limits browser_execute's inner calls to them; unset reaches every action.
  private browserActionScope: ReadonlySet<string> | undefined;

  constructor(private readonly parentGeneration?: () => string) {}

  /** Limit the browser actions browser_execute may call through this registry to the named ones; a limit only narrows. */
  limitBrowserActions(names: Iterable<string>): void {
    const inherited = this.browserActionScope;
    this.browserActionScope = new Set([...names].filter((name) => inherited === undefined || inherited.has(name)));
  }

  /** Whether browser_execute may call this browser action through this registry. */
  allowsBrowserAction(name: string): boolean {
    return this.browserActionScope === undefined || this.browserActionScope.has(name);
  }

  // Reject duplicate name/version pairs; alternate versions must share an owner and cannot override another source.
  register(tool: Tool): void {
    if (this.reservedMcpToolNames.has(tool.name)) {
      throw new Error(`Tool name is reserved by an MCP generation transition: ${tool.name}`);
    }
    if (tool.pluginId && this.reservedPluginOwners.has(tool.pluginId)) {
      throw new Error(`Plugin tool owner is reserved by a generation transition: ${tool.pluginId}`);
    }
    if (tool.mcpServerId && this.reservedMcpOwners.has(tool.mcpServerId)) {
      throw new Error(`MCP tool owner is reserved by a generation transition: ${tool.mcpServerId}`);
    }
    const versionMap = this.addToVersioned(this.versioned, tool);
    this.tools.set(tool.name, this.pickLatest(versionMap));
    this.generation += 1;
  }

  registerBatch(tools: Tool[]): void {
    for (const tool of tools) assertToolGovernanceShape(tool);
    for (const tool of tools) this.register(tool);
  }

  unregisterByPlugin(pluginId: string): void {
    this.replacePluginTools([pluginId], []);
  }

  listPluginIds(): string[] {
    const ids = new Set<string>();
    for (const versionMap of this.versioned.values()) {
      for (const tool of versionMap.values()) {
        if (tool.source === "plugin" && tool.pluginId) ids.add(tool.pluginId);
      }
    }
    return [...ids];
  }

  // Validate replacements on cloned indexes so failures leave the live registry unchanged.
  replacePluginTools(pluginIds: Iterable<string>, replacementTools: Tool[]): void {
    const targetPluginIds = new Set([...pluginIds].filter((id) => id.length > 0));
    for (const pluginId of targetPluginIds) {
      if (this.reservedPluginOwners.has(pluginId)) {
        throw new Error(`Plugin tool owner is reserved by a generation transition: ${pluginId}`);
      }
    }
    if (targetPluginIds.size === 0) {
      if (replacementTools.length > 0) {
        throw new Error("replacePluginTools requires pluginIds for replacement tools");
      }
      return;
    }

    for (const tool of replacementTools) {
      if (tool.source !== "plugin" || !tool.pluginId) {
        throw new Error(`replacePluginTools expected plugin-sourced tool: ${tool.name}`);
      }
      if (this.reservedMcpToolNames.has(tool.name)) {
        throw new Error(`Tool name is reserved by a generation transition: ${tool.name}`);
      }
      if (!targetPluginIds.has(tool.pluginId)) {
        throw new Error(
          `replacePluginTools received tool '${tool.name}' for plugin '${tool.pluginId}' outside target set`,
        );
      }
    }

    const nextVersioned = this.cloneVersioned();
    for (const [name, versionMap] of nextVersioned) {
      for (const [version, tool] of versionMap) {
        if (tool.source === "plugin" && tool.pluginId && targetPluginIds.has(tool.pluginId)) {
          versionMap.delete(version);
        }
      }
      if (versionMap.size === 0) nextVersioned.delete(name);
    }

    for (const tool of replacementTools) {
      this.addToVersioned(nextVersioned, tool);
    }
    const nextTools = this.buildLatestMap(nextVersioned);

    this.versioned.clear();
    for (const [name, versionMap] of nextVersioned) {
      this.versioned.set(name, versionMap);
    }
    this.tools.clear();
    for (const [name, tool] of nextTools) {
      this.tools.set(name, tool);
    }
    this.generation += 1;
  }

  // Remove all tools for a server when its kill switch fires (tool-governance.md).
  unregisterByMcp(mcpServerId: string): void {
    if (this.reservedMcpOwners.has(mcpServerId)) {
      throw new Error(`MCP tool owner is reserved by a generation transition: ${mcpServerId}`);
    }
    let changed = false;
    for (const [name, versionMap] of this.versioned) {
      for (const [version, tool] of versionMap) {
        if (tool.mcpServerId === mcpServerId) {
          versionMap.delete(version);
          changed = true;
        }
      }
      this.syncLatest(name, versionMap);
    }
    if (changed) this.generation += 1;
  }

  // Reserve exact owner replacements before publishing one synchronous map swap, preventing name races.
  reserveMcpReplacement(
    predecessorServerIds: Iterable<string>,
    replacementTools: readonly Tool[],
  ): PreparedMcpRegistryReplacement {
    const predecessors = new Set(predecessorServerIds);
    const names = new Set(replacementTools.map((tool) => tool.name));
    for (const tool of replacementTools) {
      if (tool.source !== "mcp" || !tool.mcpServerId) {
        throw new Error(`MCP replacement expected an MCP-owned tool: ${tool.name}`);
      }
    }
    const replacementOwners = new Set(replacementTools.map((tool) => tool.mcpServerId!));
    const reservedOwners = new Set([...predecessors, ...replacementOwners]);
    for (const owner of reservedOwners) {
      if (this.reservedMcpOwners.has(owner)) {
        throw new Error(`MCP tool owner is already reserved: ${owner}`);
      }
    }
    const affectedNames = new Set(names);
    for (const [name, versionMap] of this.versioned) {
      if ([...versionMap.values()].some((tool) =>
        tool.source === "mcp" && tool.mcpServerId && predecessors.has(tool.mcpServerId)
      )) {
        affectedNames.add(name);
      }
    }
    for (const name of affectedNames) {
      if (this.reservedMcpToolNames.has(name)) {
        throw new Error(`MCP replacement tool name is already reserved: ${name}`);
      }
    }
    const validate = this.cloneVersioned();
    this.removeMcpOwners(validate, predecessors);
    for (const tool of replacementTools) this.addToVersioned(validate, tool);
    const nextTools = this.buildLatestMap(validate);
    const token = Symbol("mcp-generation-replacement");
    for (const name of affectedNames) this.reservedMcpToolNames.set(name, token);
    for (const owner of reservedOwners) this.reservedMcpOwners.set(owner, token);

    let settled = false;
    const releaseReservations = () => {
      for (const name of affectedNames) {
        if (this.reservedMcpToolNames.get(name) === token) this.reservedMcpToolNames.delete(name);
      }
      for (const owner of reservedOwners) {
        if (this.reservedMcpOwners.get(owner) === token) this.reservedMcpOwners.delete(owner);
      }
    };
    return Object.freeze({
      replacementTools: Object.freeze([...replacementTools]),
      publish: () => {
        if (settled) return;
        this.publishPreparedNames(validate, nextTools, affectedNames);
        this.generation += 1;
        settled = true;
        releaseReservations();
      },
      cancel: () => {
        if (settled) return;
        settled = true;
        releaseReservations();
      },
    });
  }

  /** Reserve a plugin replacement, including runtime methods omitted from discovery. */
  reservePluginReplacement(
    pluginId: string,
    replacementTools: readonly Tool[],
    predecessorMcpServerIds: Iterable<string> = [],
    runtimeMethodNames: Iterable<string> = [],
  ): PreparedPluginRegistryReplacement {
    if (!pluginId) throw new Error("Plugin registry replacement requires pluginId");
    if (this.reservedPluginOwners.has(pluginId)) {
      throw new Error(`Plugin tool owner is already reserved: ${pluginId}`);
    }
    for (const tool of replacementTools) {
      if (tool.source !== "plugin" || tool.pluginId !== pluginId) {
        throw new Error(`Plugin replacement expected '${pluginId}' tool: ${tool.name}`);
      }
    }
    const mcpPredecessors = new Set(predecessorMcpServerIds);
    const affectedNames = new Set(replacementTools.map((tool) => tool.name));
    for (const [name, versionMap] of this.versioned) {
      if ([...versionMap.values()].some((tool) =>
        (tool.source === "plugin" && tool.pluginId === pluginId) ||
        (tool.mcpServerId !== undefined && mcpPredecessors.has(tool.mcpServerId))
      )) {
        affectedNames.add(name);
      }
    }
    const reservedNames = new Set([...affectedNames, ...runtimeMethodNames]);
    const nextVersioned = this.cloneVersioned();
    for (const [name, versionMap] of nextVersioned) {
      for (const [version, tool] of versionMap) {
        if (
          (tool.source === "plugin" && tool.pluginId === pluginId) ||
          (tool.mcpServerId !== undefined && mcpPredecessors.has(tool.mcpServerId))
        ) {
          versionMap.delete(version);
        }
      }
      if (versionMap.size === 0) nextVersioned.delete(name);
    }
    for (const tool of replacementTools) this.addToVersioned(nextVersioned, tool);
    const nextTools = this.buildLatestMap(nextVersioned);
    const token = Symbol("plugin-generation-replacement");
    for (const owner of mcpPredecessors) {
      if (this.reservedMcpOwners.has(owner)) {
        throw new Error(`MCP tool owner is already reserved: ${owner}`);
      }
    }
    for (const name of reservedNames) {
      if (this.reservedMcpToolNames.has(name)) {
        throw new Error(`Tool name is already reserved: ${name}`);
      }
    }
    this.reservedPluginOwners.set(pluginId, token);
    for (const owner of mcpPredecessors) this.reservedMcpOwners.set(owner, token);
    for (const name of reservedNames) this.reservedMcpToolNames.set(name, token);
    let settled = false;
    const release = () => {
      if (this.reservedPluginOwners.get(pluginId) === token) this.reservedPluginOwners.delete(pluginId);
      for (const owner of mcpPredecessors) {
        if (this.reservedMcpOwners.get(owner) === token) this.reservedMcpOwners.delete(owner);
      }
      for (const name of reservedNames) {
        if (this.reservedMcpToolNames.get(name) === token) this.reservedMcpToolNames.delete(name);
      }
    };
    return Object.freeze({
      replacementTools: Object.freeze([...replacementTools]),
      publish: () => {
        if (settled) return;
        this.publishPreparedNames(nextVersioned, nextTools, affectedNames);
        this.generation += 1;
        settled = true;
        release();
      },
      cancel: () => {
        if (settled) return;
        settled = true;
        release();
      },
    });
  }

  findByName(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  findByNameVersion(name: string, version: string): Tool | undefined {
    return this.versioned.get(name)?.get(version);
  }

  listVersions(name: string): Tool[] {
    const map = this.versioned.get(name);
    if (!map) return [];
    return [...map.values()].sort((a, b) =>
      compareSemver(a.version, b.version),
    );
  }

  listAll(): Tool[] {
    return [...this.tools.values()];
  }

  // Executable non-denied tools include app-only tools; model visibility is a narrower surface.
  getVisibleTools(): Tool[] {
    return this.listAll().filter((tool) => !this.isDenied(tool.name));
  }

  // Apply deny and modelVisible filters here for every model listing across plugin and external sources.
  // Lookup still resolves app-only tools for governed card execution.
  getModelVisibleTools(workspace?: string): Tool[] {
    return this.getVisibleTools().filter((tool) => isModelExposedTool(tool) && (tool.availableInWorkspace?.(workspace) ?? true));
  }

  getToolSchemas(workspace?: string): ToolSchemaEntry[] {
    return this.getModelVisibleTools(workspace).filter((tool) => offeredInSession(tool, undefined)).map((tool) =>
      schemaEntryForTool(tool, tool.toJsonSchema()),
    );
  }

  /** Every tool this run may call, listed or held back. The one place that decides what a scope offers. */
  private offeredInScope(scope: ToolOfferScope): Tool[] {
    const active = scope.activePluginIds instanceof Set ? scope.activePluginIds : new Set(scope.activePluginIds);
    // Apply deny and model visibility before scope.
    return this.getModelVisibleTools(scope.workspace).filter((tool) => {
      if (!offeredInSession(tool, scope.sessionId)) return false;
      if (tool.source === "builtin") {
        if (!scope.includeBuiltins || (scope.fileBatches && tool.name === "apply_patch")) return false;
        // Server-data builtins must honor includeMcp so builtin identity cannot bypass headless restrictions.
        if (tool.requiresMcpScope && !scope.includeMcp) return false;
        // Withhold egress schemas at registry scope to resist tool requests from injected content.
        return !tool.arbitraryEgress || scope.includeEgress;
      }
      if (tool.source === "mcp") return scope.includeMcp;
      if (tool.source === "plugin") {
        // Missing plugin identity must exclude the tool rather than expose it with builtin authority.
        if (!tool.pluginId) {
          log.warn(`plugin tool '${tool.name}' missing pluginId — skipped in scope filter`);
          return false;
        }
        return active.has(tool.pluginId);
      }
      // Unknown source kinds fail closed out of scope.
      return false;
    });
  }

  /** The tool list of a request. It depends on the run alone, never on what the conversation looked up. */
  getToolSchemasForScope(scope: ToolOfferScope, converted?: ReadonlyMap<Tool, unknown>): ToolSchemaEntry[] {
    const entries = this.offeredInScope(scope).filter((tool, _, offered) => !isHeldBack(tool, scope, offered))
      .map((tool) => schemaEntryOrNull(tool, converted))
      .filter((entry): entry is ToolSchemaEntry => entry !== null);
    if (!scope.holdBuiltins || scope.loadedToolNames || scope.deferral !== false) return entries;
    // Reconnecting servers can register in a different order. Keep the builtin order and give the
    // external definitions and their system-prompt source lines the same locale-independent order.
    return entries.sort((a, b) => {
      if (a.source === "builtin") return b.source === "builtin" ? 0 : -1;
      if (b.source === "builtin") return 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
  }

  /** The offered tools that are not in the list: the model sees a line each, looks one up and calls it through call_tool. */
  getToolCatalogForScope(scope: ToolOfferScope): ToolCatalogEntry[] {
    return this.offeredInScope(scope).filter((tool, _, offered) => isHeldBack(tool, scope, offered)).map(catalogEntryForTool);
  }

  /** The full definition of a tool that is offered but held back; undefined for every other name. */
  getHeldBackDefinition(name: string, scope: ToolOfferScope): ToolSchemaEntry | undefined {
    const tool = this.offeredInScope(scope).find((each, _, offered) => each.name === name && isHeldBack(each, scope, offered));
    return tool === undefined ? undefined : schemaEntryOrNull(tool) ?? undefined;
  }

  /** Definitions of the held-back builtins whose surface the window shows now. */
  getShownDefinitions(scope: ToolOfferScope): ToolSchemaEntry[] {
    const { sessionId } = scope;
    if (sessionId === undefined) return [];
    return this.offeredInScope(scope).filter((tool, _, offered) => isHeldBack(tool, scope, offered) && tool.onDemand?.shownInSession?.(sessionId) === true)
      .map((tool) => schemaEntryOrNull(tool)).filter((entry): entry is ToolSchemaEntry => entry !== null);
  }

  setDenyRules(rules: DenyRule[]): void {
    this.denyRules = [...rules];
    this.generation += 1;
  }

  /** Monotonic host identity used to invalidate sealed rationale actions. */
  getGeneration(): string {
    const local = String(this.generation);
    return this.parentGeneration ? `${this.parentGeneration()}:${local}` : local;
  }

  get size(): number {
    return this.tools.size;
  }

  // Restrict sub-agent tools to named entries; deny rules are not inherited because the caller controls exposure.
  createScopedView(allowedNames: Set<string> | string[]): ToolRegistry {
    const allowed = new Set(allowedNames);
    const scoped = new ToolRegistry(() => this.getGeneration());
    for (const [name, tool] of this.tools) {
      if (allowed.has(name)) scoped.register(tool);
    }
    // A view of a view never regains browser actions its parent was limited from.
    if (this.browserActionScope !== undefined) scoped.limitBrowserActions(this.browserActionScope);
    return scoped;
  }

  private pickLatest(versionMap: Map<string, Tool>): Tool {
    return [...versionMap.values()].reduce((best, cur) =>
      compareSemver(cur.version, best.version) > 0 ? cur : best,
    );
  }

  private cloneVersioned(): Map<string, Map<string, Tool>> {
    const clone = new Map<string, Map<string, Tool>>();
    for (const [name, versionMap] of this.versioned) {
      clone.set(name, new Map(versionMap));
    }
    return clone;
  }

  private removeMcpOwners(
    index: Map<string, Map<string, Tool>>,
    serverIds: ReadonlySet<string>,
  ): void {
    for (const [name, versionMap] of index) {
      for (const [version, tool] of versionMap) {
        if (tool.source === "mcp" && tool.mcpServerId && serverIds.has(tool.mcpServerId)) {
          versionMap.delete(version);
        }
      }
      if (versionMap.size === 0) index.delete(name);
    }
  }

  private addToVersioned(index: Map<string, Map<string, Tool>>, tool: Tool): Map<string, Tool> {
    assertToolGovernanceShape(tool);
    const versionMap = index.get(tool.name) ?? new Map<string, Tool>();
    this.assertNameOwnerCompatible(versionMap, tool);
    if (versionMap.has(tool.version)) {
      throw new Error(`Tool already registered: ${tool.name}@${tool.version}`);
    }
    versionMap.set(tool.version, tool);
    index.set(tool.name, versionMap);
    return versionMap;
  }

  private buildLatestMap(index: Map<string, Map<string, Tool>>): Map<string, Tool> {
    const latest = new Map<string, Tool>();
    for (const [name, versionMap] of index) {
      if (versionMap.size > 0) latest.set(name, this.pickLatest(versionMap));
    }
    return latest;
  }

  /** Publish only prevalidated entries; unrelated registrations remain intact. */
  private publishPreparedNames(
    nextVersioned: ReadonlyMap<string, Map<string, Tool>>,
    nextTools: ReadonlyMap<string, Tool>,
    affectedNames: ReadonlySet<string>,
  ): void {
    for (const name of affectedNames) {
      const versions = nextVersioned.get(name);
      if (versions) this.versioned.set(name, versions);
      else this.versioned.delete(name);
      const latest = nextTools.get(name);
      if (latest) this.tools.set(name, latest);
      else this.tools.delete(name);
    }
  }

  private syncLatest(name: string, versionMap: Map<string, Tool>): void {
    if (versionMap.size === 0) {
      this.tools.delete(name);
      this.versioned.delete(name);
      return;
    }
    this.tools.set(name, this.pickLatest(versionMap));
  }

  private assertNameOwnerCompatible(versionMap: Map<string, Tool>, tool: Tool): void {
    const nextOwner = toolOwnerKey(tool);
    for (const existing of versionMap.values()) {
      const existingOwner = toolOwnerKey(existing);
      if (existingOwner !== nextOwner) {
        throw new Error(
          `Tool name collision: '${tool.name}' already owned by ${existingOwner}; cannot register ${nextOwner}`,
        );
      }
    }
  }

  isDenied(name: string): boolean {
    return this.denyRules.some((rule) =>
      this.matchPattern(rule.pattern, name),
    );
  }

  private matchPattern(pattern: string, name: string): boolean {
    const regex = new RegExp(
      "^" + pattern.replace(/\./g, "\\.").replace(/\*/g, ".*") + "$",
    );
    return regex.test(name);
  }
}
