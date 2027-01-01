/**
 * Portions adapted from OpenHarness (MIT License)
 * https://github.com/HKUDS/OpenHarness/blob/main/src/openharness/tools/base.py
 * Copyright (c) 2025 OpenHarness Contributors
 *
 * Tool interface + ergonomic bases.
 *
 * Every tool registered with the §6.4 {@link ./registry.js ToolRegistry}
 * implements {@link Tool}, regardless of whether it was hand-written as
 * a {@link ZodTool} subclass or generated dynamically via
 * {@link createDynamicTool} (plugin manifest, MCP discovery).
 *
 * This is the single source of truth for the tool contract — the
 * permission manager, the 8-step executor pipeline, the system prompt
 * builder, and the plugin/MCP lifecycle all consume this shape.
 */
import { z } from "zod";
import { markHostRefusal } from "./host-refusal.js";
import { isBrowserToolName } from "../shared/browser-tools.js";
import type {
  ToolSource,
  ToolCategory,
  ToolDecisionOverride,
  ToolExecutionContext,
  ToolExecutionResult,
} from "./types.js";
import type { PluginToolOperationPolicy } from "./plugin-operation-governance.js";
import type { ApprovalMemoryScope } from "../shared/permissions-events.js";

interface PluginToolGenerationOwner {
  readonly pluginId: string;
  readonly generationId: string;
}

// Re-export governance types so downstream modules can grab the full tool surface from a single import path (tools/base.js).
export type {
  ToolSource,
  ToolCategory,
  ToolDecisionOverride,
  ToolExecutionContext,
  ToolExecutionResult,
} from "./types.js";

export function toolSessionId(ctx: ToolExecutionContext): string | undefined {
  return typeof ctx.metadata?.sessionId === "string" ? ctx.metadata.sessionId : undefined;
}

export function toolErrorResult(error: string): { output: string; isError: true } {
  return { output: JSON.stringify({ error }), isError: true };
}

/**
 * Canonical tool contract used by the §6.4 {@link ToolRegistry}, the
 * §6.3 permission stack, the executor pipeline, and
 * {@link ../prompts/system-prompt-builder.js SystemPromptBuilder}.
 *
 * Implementations must be self-describing: {@link toJsonSchema} produces
 * the schema sent to LLM providers, {@link isReadOnly} drives the
 * approval-gate §S4 read-only short-circuit, and {@link execute}
 * validates + runs the tool against the shared execution context.
 */
/**
 * What a builtin's per-input policy hooks (`categoryForInput`,
 * `approvalMemoryScope`) may know besides the
 * input: the working directory, and the conversation the call belongs to
 * (absent for an unattributed call). Host-supplied, never from tool input.
 */
export interface ToolPolicyContext {
  readonly cwd?: string;
  readonly sessionId?: string;
  /** Sealed invocation target available to host policy hooks. */
  readonly approvalMemoryScope?: ApprovalMemoryScope;
}

/** What a tool's `parallelSafe` judgment may know: the execution metadata its handler will see for this batch
 * (`spawnDepth`, `stageSubAgents`, `supportsA2AParentDelivery`, `approvalSurface`), host-derived, never tool input. */
export interface ParallelSafetyContext {
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface Tool {
  readonly availableInWorkspace?: (workspace?: string) => boolean;
  /** Offered to the model only in a conversation for which this returns true, checked on every request; absent means every conversation. */
  readonly offeredInSession?: (sessionId: string) => boolean;
  /** Builtins only. Host texts on how to use the tool; they go wherever the definition goes, once for tools that share one. */
  readonly guidance?: () => readonly string[];
  /**
   * Builtins only. The tool stays out of the tool list: the prompt has one line for it, tool_search returns its definition,
   * and call_tool calls it.
   */
  readonly onDemand?: {
    /** When to use it, in the words of the person who asks. */
    readonly when: string;
    /** More words for tool_search, Korean and English in both app languages. Never sent to the model. */
    readonly searchWords: string;
    /** True while the window shows the surface the tool works on: the turn context then holds the definition, without a lookup. */
    readonly shownInSession?: (sessionId: string) => boolean;
  };
  readonly name: string;
  readonly description: string;
  readonly source: ToolSource;
  readonly category: ToolCategory;
  /** This tool needs attended stage authority, such as a foreground session. */
  readonly requiresAttendedStage?: true;
  /** Its successful result is one JSON object that Ave wrote and a card or the host parses. Never for the text of a file or a command. */
  readonly resultReadAsJson?: true;
  readonly unattendedEffect?: import("../permissions/tool-effect-evidence.js").ToolEffectEvidence;
  readonly effectAnnotations?: import("../permissions/tool-effect-evidence.js").ExternalEffectAnnotations;
  readonly categoryForInput?: (input: unknown, ctx?: ToolPolicyContext) => ToolCategory;
  /** Permission policy; declared only on `category === "meta"` tools. Tells the executor to take the explicit
   * short-circuit path rather than the standard Layer 3 decision matrix. See {@link ToolDecisionOverride} for semantics. */
  readonly decisionOverride?: ToolDecisionOverride;
  /** Builtin-only executor opt-in for tools whose adjacent invocations can safely run concurrently. Declare it only when the handler
   * neither writes, changes shared session state, nor opens a card of its own, and when its decision reads no state written as a
   * sibling's result is delivered; decisions still run one at a time in order (see
   * parallel-segment.ts). The default is strict ordered execution. */
  readonly parallelSafe?: boolean | ((context: ParallelSafetyContext) => boolean);
  /** Host-only builtin opt-in: wait for interrupted work and its cleanup to settle before publishing the interruption result. Settlement does not change the original timeout
   * or cancellation into success. The builtin must stop new work on abort and settle after cleanup; a stuck in-process operation can therefore delay the result indefinitely. */
  readonly awaitCancellationSettlement?: true;
  /** The tool's only purpose is returning an image, so a route whose model cannot take image input is not offered it. */
  readonly requiresImageInput?: true;
  /** Declares that this BUILTIN surfaces MCP-server data, so the turn scope's `includeMcp` switch applies to it as it does to `source: "mcp"` tools. Builtins are otherwise always eager and never scope-filtered, which is right for host-owned
   * capabilities; but a builtin that hands the model untrusted server content is an MCP surface wearing a builtin's badge. Headless loops (routines) deliberately run with no MCP tools; without this flag such a tool would route around that decision. */
  readonly requiresMcpScope?: boolean;
  /** BUILTIN-only: this tool can reach an arbitrary, model-chosen external URL. Such a tool is an EGRESS primitive, not a read: paired with any tool that can reach private data it completes the exfiltration path, and the model picks the
   * destination. Unattended lanes (routines) have no human to notice an unexpected destination, so they withhold it the same way they withhold MCP; at the registry, before the schema is ever shown, so an injected instruction cannot even name the tool. */
  readonly arbitraryEgress?: boolean;
  /** BUILTIN-only: this tool's result carries content Ave does not author and frames as untrusted data (another program's terminal output, a skill's bundled
   * resource, a child agent's report). Such a result, like any MCP, plugin or arbitrary-egress result, blocks memory writes and automatic memory capture for
   * the rest of the turn (owner decision 2026-12-21). */
  readonly externalContentResult?: true;
  /** BUILTIN-only: this tool's result is a window of an earlier tool result, named by its `toolUseId` input. For memory it is as external as the
   * tool that produced that result; a result whose producer is unknown counts as external (owner decision 2026-12-21). */
  readonly rereadsToolResult?: true;
  /** BUILTIN-only: this tool runs a bounded loop of its OWN whose length the user configures, so a fixed executor ceiling would silently re-impose the cap that setting exists to remove. Returns the wall-clock ceiling in ms for the next invocation; `resolveEffectiveCeilingMs` consults it in place of `globalCeilingMs`. `source: "builtin"` is checked at the
   * read site, so a plugin or MCP tool cannot grant itself more wall clock; neither adapter copies anything from the wire into this field, and neither can produce a builtin `Tool`. Implementations must return a finite host-derived bound, never a value taken from tool input: model input choosing its own deadline is exactly what the ceiling exists to bound. */
  readonly resolveHostCeilingMs?: () => number;
  readonly pluginId?: string;
  /** Exact immutable plugin generation that produced this registry entry. */
  readonly pluginGeneration?: PluginToolGenerationOwner;
  /** Host-owned plugin worker identity for plugin tools whose side effects are actually routed through a long-lived worker. Paired with `pluginId` so the permission reviewer can resolve the
   * real the sandbox runtime substrate for that specific worker. Manifest `_meta.workerId` alone must not populate this field; it is only safe when the host controls the invocation path into that worker. */
  readonly workerId?: string;
  readonly mcpServerId?: string;
  /** Original server tool identity and conservative annotation summary, set by the host adapter. */
  readonly mcpReadOnlyHint?: boolean;
  readonly mcpRuleIdentity?: { tool: string; nonDestructive: boolean };
  /** Host-only policy sidecar. It is never serialized onto MCP or passed to plugin input. */
  readonly operationPolicy?: PluginToolOperationPolicy;
  /** MCP Apps; may this tool's OWN app call it (`_meta.ui.visibility` ∋ `"app"`)? The spec's MUST for an app-initiated `tools/call`, materialized ONCE per tool at ingestion (`mcp-tool-adapter.ts` for external MCP servers, which applies the spec default `["model","app"]` when the server declares nothing).
   * The `oncalltool` external backend is the SOLE reader and fails closed on `undefined`; builtin/plugin registry tools leave this unset, and the plugin loopback path enforces the same MUST through `assertAppVisibleToolInvokable` instead (its own manifest-declared visibility), never through this field. */
  readonly appInvokable?: boolean;
  /** Registry membership enables governed app execution; model visibility separately controls what the model may call.
   * Derive both at ingestion, enforce exposure centrally, and treat undefined as visible for builtin tools. */
  readonly modelVisible?: boolean;
  /** Manifest-declared filesystem path fields. Used by the executor's Layer 0/1 path policy for dynamic
   * plugin/MCP tools whose argument names are not the built-in `path | file_path | filePath` convention. */
  readonly pathFields?: readonly string[];
  /** The value an omitted path field executes with. It is bound into the input before permission evaluation, so the
   * omitted field is judged as that explicit path. */
  readonly pathFieldDefaults?: Readonly<Record<string, string>>;
  /**
   * §6.4 Tool versioning — semver string (e.g. "1.0.0"). Required so the
   * registry can pick the latest implementation when multiple versions of the
   * same tool are registered. Hand-written tools default to "1.0.0" via
   * {@link ZodTool}.
   */
  readonly version: string;
  /** Optional user-approval cache identity for authority-sensitive tools. The executor prefixes this with `tool.name:` before handing it to the permission manager. Tools that declare this opt out of bare tool-name "allow always" reuse because
   * their arguments carry permission scope. This key scopes policy (deny rules, reviewer cache). It never widens a remembered user decision: those stay on exact-argument identity unless the tool ALSO opts in through {@link approvalMemoryScope}. */
  approvalCacheKey?(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): string | undefined;
  /** Builtins only. The project whose files the person may give to the schedule this call proposes; its card then has the switch. */
  scheduleFilesProject?(input: unknown, ctx: ToolPolicyContext): string | undefined;
  /** Opt-in to target-wide remembered decisions. Return the target a remembered allow/deny should cover for this input, or `undefined` to keep exact-argument identity. Return a scope only when nothing outside it
   * changes what the user consented to; arguments that differ inside the scope are still re-reviewed unless an explicit external-tool scope covers every argument. May await target observation before sealing the invocation's identity. */
  approvalMemoryScope?(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd"> & ToolPolicyContext): ApprovalMemoryScope | undefined | Promise<ApprovalMemoryScope | undefined>;

  /** JSON Schema describing the input shape; sent to LLM providers. */
  toJsonSchema(): unknown;

  /** Per-invocation read-only check; false = mutating. */
  isReadOnly(input: unknown): boolean;

  /** Validate + execute. Implementations parse `rawInput` to whatever typed shape they need. Returns a {@link
   * ToolExecutionResult} (with isError for downstream pipeline steps) instead of throwing for normal failures. */
  execute(rawInput: unknown, ctx: ToolExecutionContext): Promise<ToolExecutionResult>;
}

/**
 * THE MODEL-EXPOSURE BOUNDARY — the single predicate deciding whether a registered
 * tool appears in the list handed to the LLM. Applied in ONE place (the
 * {@link ToolRegistry}'s model-facing listings), which is why it covers BOTH arms:
 * a first-party plugin's loopback server and a foreign MCP server both reach the
 * registry through an adapter that materializes {@link Tool.modelVisible}.
 *
 * It is deliberately NOT applied to {@link ToolRegistry.findByName} (the executor's
 * lookup): an app-only tool is registered precisely so the governed executor CAN run
 * it for its card. Hidden from the model ≠ absent from the gate.
 */
export function isModelExposedTool(tool: Pick<Tool, "modelVisible">): boolean {
  return tool.modelVisible !== false;
}

/** Only fixed-category local reads are visible and executable in an unattended stage. */
export function isUnattendedReadTool(tool: Tool): boolean {
  return tool.source === "builtin" && tool.category === "read" && isModelExposedTool(tool)
    && !tool.requiresAttendedStage && !isBrowserToolName(tool.name)
    && !tool.arbitraryEgress && !tool.requiresMcpScope && !tool.appInvokable
    && tool.categoryForInput === undefined && tool.decisionOverride === undefined
    && tool.operationPolicy === undefined;
}

/** Ergonomic abstract base for hand-written tools backed by a Zod schema. Subclasses implement {@link executeTyped}; {@link execute} parses `rawInput` via the schema
 * first then dispatches typed. Override `source` / `category` with `override readonly` for plugin or dangerous tools; see {@link BashTool} for a complete example. */
export abstract class ZodTool<TSchema extends z.ZodTypeAny = z.ZodTypeAny>
  implements Tool
{
  abstract readonly name: string;
  abstract readonly description: string;
  abstract readonly inputSchema: TSchema;

  readonly source: ToolSource = "builtin";
  abstract readonly category: ToolCategory;
  readonly decisionOverride?: ToolDecisionOverride;
  readonly parallelSafe?: Tool["parallelSafe"];
  readonly awaitCancellationSettlement?: true;
  readonly requiresImageInput?: true;
  readonly pluginId?: string;
  readonly workerId?: string;
  readonly mcpServerId?: string;
  /** §6.4; default version for hand-written builtins. Override via `override readonly version = "2.0.0"`. */
  readonly version: string = "1.0.0";

  toJsonSchema(): unknown {
    // zod v4 ships with native JSON Schema export.
    return z.toJSONSchema(this.inputSchema);
  }

  isReadOnly(_input: unknown): boolean {
    return false;
  }

  async execute(
    rawInput: unknown,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const parsed = this.inputSchema.safeParse(rawInput);
    if (!parsed.success) throw markHostRefusal(parsed.error);
    return this.executeTyped(parsed.data as z.infer<TSchema>, ctx);
  }

  /** Typed execution after Zod parsing. Subclasses implement this; the public {@link execute} entry point threads raw LLM-supplied input through the zod schema before dispatching. */
  protected abstract executeTyped(
    input: z.infer<TSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult>;
}

/** Names in a call that the tool's schema does not have, with the field that was probably meant. Undefined when every name is a field. */
export function unknownFieldNote(tool: Pick<Tool, "name" | "toJsonSchema">, input: unknown): string | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const names = Object.keys(input);
  if (names.length === 0) return undefined;
  const schema = tool.toJsonSchema() as { properties?: Record<string, unknown>; additionalProperties?: unknown } | undefined;
  if (!schema?.properties || (schema.additionalProperties !== undefined && schema.additionalProperties !== false)) return undefined;
  const fields = Object.keys(schema.properties);
  const unknown = names.filter((name) => !fields.includes(name));
  if (unknown.length === 0) return undefined;
  const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return unknown.slice(0, 5).map((name) => {
    const written = plain(name);
    const meant = fields.filter((field) => written.length > 2 && (plain(field).includes(written) || written.includes(plain(field))));
    const hint = meant.length > 0 ? `Did you mean ${meant.map((field) => `\`${field}\``).join(" or ")}?`
      : `Its fields: ${fields.map((field) => `\`${field}\``).join(", ") || "none"}.`;
    return `\`${name.slice(0, 60)}\` is not a field of ${tool.name} and had no effect. ${hint}`;
  }).join("\n");
}

/** A result with a note for the model. In a result that is read as JSON the note is a field; any other text stays as it is, before the note. */
export function withInputNote(tool: Pick<Tool, "name" | "resultReadAsJson">, output: string, note: string): string {
  if (tool.resultReadAsJson && output.startsWith("{")) {
    try {
      return JSON.stringify({ ...JSON.parse(output) as object, inputNote: note });
    } catch {
      // An error in words, or a result cut to its budget.
    }
  }
  return `${output}\n\n[Input Note]\n${note}`;
}

/** Specification consumed by {@link createDynamicTool}. Runtime-built tools (plugin manifest
 * registration, MCP discovery) supply a raw JSON Schema and an execute callback rather than a Zod schema + subclass. */
export interface DynamicToolSpec {
  name: string;
  description: string;
  source: ToolSource;
  category: ToolCategory;
  categoryForInput?: (input: unknown, ctx?: ToolPolicyContext) => ToolCategory;
  decisionOverride?: ToolDecisionOverride;
  parallelSafe?: Tool["parallelSafe"];
  pluginId?: string;
  pluginGeneration?: PluginToolGenerationOwner;
  workerId?: string;
  mcpServerId?: string;
  mcpReadOnlyHint?: boolean;
  requiresAttendedStage?: Tool["requiresAttendedStage"];
  resultReadAsJson?: Tool["resultReadAsJson"];
  unattendedEffect?: Tool["unattendedEffect"];
  effectAnnotations?: Tool["effectAnnotations"];
  mcpRuleIdentity?: Tool["mcpRuleIdentity"];
  operationPolicy?: PluginToolOperationPolicy;
  /** MCP Apps app→server `tools/call` gate; see {@link Tool.appInvokable}. */
  appInvokable?: boolean;
  /** MCP-scoped builtin bit; see {@link Tool.requiresMcpScope}. */
  requiresMcpScope?: boolean;
  /** Arbitrary-egress builtin bit; see {@link Tool.arbitraryEgress}. */
  arbitraryEgress?: boolean;
  /** External-content result bit; see {@link Tool.externalContentResult}. */
  externalContentResult?: true;
  /** Earlier-tool-result window bit; see {@link Tool.rereadsToolResult}. */
  rereadsToolResult?: true;
  /** Builtin self-declared wall clock; see {@link Tool.resolveHostCeilingMs}. */
  resolveHostCeilingMs?: () => number;
  /** MCP Apps model-exposure bit; see {@link Tool.modelVisible}. */
  modelVisible?: boolean;
  pathFields?: readonly string[];
  /** §6.4; semver. Defaults to "1.0.0" when omitted. */
  version?: string;
  /** Permission policy #634; per-tool approval cache identity. */
  approvalCacheKey?: (input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">) => string | undefined;
  /** See {@link Tool.approvalMemoryScope}. */
  approvalMemoryScope?: Tool["approvalMemoryScope"];
  /** See {@link Tool.scheduleFilesProject}. */
  scheduleFilesProject?: Tool["scheduleFilesProject"];
  /** See {@link Tool.offeredInSession}. */
  offeredInSession?: Tool["offeredInSession"];
  /** See {@link Tool.guidance}. */
  guidance?: Tool["guidance"];
  /** See {@link Tool.onDemand}. */
  onDemand?: Tool["onDemand"];
  /** Raw JSON Schema; used when no Zod schema is available (plugin/MCP). */
  jsonSchema: object;
  execute: (
    rawInput: unknown,
    ctx: ToolExecutionContext,
  ) => Promise<ToolExecutionResult>;
  isReadOnly?: (input: unknown) => boolean;
}

/** Factory for runtime-built tools. Plugin manifest registration and MCP discovery call this to skip the abstract subclass
 * ceremony and pass a spec object; the returned value is a fully-fledged {@link Tool} ready for {@link ToolRegistry.register}. */
export function createDynamicTool(spec: DynamicToolSpec): Tool {
  return {
    name: spec.name,
    description: spec.description,
    source: spec.source,
    category: spec.category,
    categoryForInput: spec.categoryForInput,
    decisionOverride: spec.decisionOverride,
    parallelSafe: spec.parallelSafe,
    pluginId: spec.pluginId,
    pluginGeneration: spec.pluginGeneration,
    workerId: spec.workerId,
    mcpServerId: spec.mcpServerId,
    mcpReadOnlyHint: spec.mcpReadOnlyHint,
    ...(spec.requiresAttendedStage && { requiresAttendedStage: true }),
    ...(spec.resultReadAsJson && { resultReadAsJson: true }),
    unattendedEffect: spec.unattendedEffect,
    effectAnnotations: spec.effectAnnotations,
    mcpRuleIdentity: spec.mcpRuleIdentity,
    operationPolicy: spec.operationPolicy,
    appInvokable: spec.appInvokable,
    ...(spec.requiresMcpScope ? { requiresMcpScope: true } : {}),
    ...(spec.arbitraryEgress ? { arbitraryEgress: true } : {}),
    ...(spec.externalContentResult ? { externalContentResult: true } : {}),
    ...(spec.rereadsToolResult ? { rereadsToolResult: true } : {}),
    ...(spec.resolveHostCeilingMs
      ? { resolveHostCeilingMs: spec.resolveHostCeilingMs }
      : {}),
    modelVisible: spec.modelVisible,
    pathFields: spec.pathFields,
    version: spec.version ?? "1.0.0",
    approvalCacheKey: spec.approvalCacheKey,
    ...(spec.scheduleFilesProject ? { scheduleFilesProject: spec.scheduleFilesProject } : {}),
    ...(spec.approvalMemoryScope === undefined
      ? {}
      : { approvalMemoryScope: spec.approvalMemoryScope }),
    ...(spec.offeredInSession === undefined ? {} : { offeredInSession: spec.offeredInSession }),
    ...(spec.guidance === undefined ? {} : { guidance: spec.guidance }),
    ...(spec.onDemand === undefined ? {} : { onDemand: spec.onDemand }),
    toJsonSchema: () => spec.jsonSchema,
    isReadOnly: spec.isReadOnly ?? ((): boolean => false),
    execute: spec.execute,
  };
}
