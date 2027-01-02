/**
 * Shared tool governance types. Single source of truth — referenced by
 * every module in src/tools/, the registry, the executor, the permission
 * manager, the MCP layer, and plugin registration.
 *
 * This module deliberately contains only data types + the pure
 * {@link trustFromSource} mapping. No classes, no registry, no
 * side effects. Import here when you need to:
 *   - Tag a tool with its origin (builtin/plugin/mcp).
 *   - Translate source → trust (§6.4 governance).
 *   - Describe the per-invocation execution context / result shape.
 *   - Carry §6.3 Layer 1 deny rules through the registry.
 */
import type { ChatInputOrigin } from "../shared/chat-origin.js";
import type { ToolCategory, ToolSource } from "../shared/permission-review-status.js";

// Owned by `shared/permission-review-status.ts` so renderer/lib code can name them without depending on the tools domain; re-exported here for tools callers.
export type { ToolCategory, ToolSource };
import type { HostShellExecutionPlan } from "../permissions/host-shell-execution-plan.js";
import type { HostShellExecutionPermit } from "../permissions/host-shell-execution-permit.js";
import type { ExecutionGrant } from "../permissions/execution-router.js";
import type { TargetSeal } from "../permissions/target-seal.js";
export type TrustLevel = "high" | "medium" | "low";

/** Builtin meta overrides either ask normally or execute an already-interactive question with audit; never add a second approval for asking the user. */
export type ToolDecisionOverride = "always-allow-with-audit" | "ask";

/** Derive trust origin at the concrete model/tool boundary, not from typed turn input or app claims.
 * Propagate it through audit, approval, reviewer prompts, and cache identity so trusted verdicts cannot authorize untrusted content. */
export type ToolTrustOrigin = ChatInputOrigin;

/** Source trust decreases from builtins to plugins to external servers.
 * Registered tool names use the manifest-mirrored underscore grammar; names remain verbatim except governance prefixes, while remote runtimes own their separate wire grammars. */
export const TOOL_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function isValidToolName(name: unknown): name is string {
  return typeof name === "string" && TOOL_NAME_PATTERN.test(name);
}

/** Thrown while deriving a call's identity when the tool cannot run here right now (no sandbox, terminal busy); the arguments are fine. */
export class ToolUnavailableError extends Error {
  override readonly name = "ToolUnavailableError";
}

export function trustFromSource(source: ToolSource): TrustLevel {
  switch (source) {
    case "builtin":
      return "high";
    case "plugin":
      return "medium";
    case "mcp":
      return "low";
  }
}

/** Per-invocation execution context threaded through the §4.5.6 tool executor pipeline. `cwd` is the session
 * working directory enforced by the sandbox path validator; `metadata` is a free-form bag for hooks and future plumbing. */
export interface ToolExecutionContext {
  /** For `agent_spawn` only: what the person allowed in this conversation, for the helper it starts. */
  conversationAnswers?: import("./executor-contract.js").ConversationAnswers;
  cwd: string;
  /** Control folders of repositories the permission check found absent; this command's isolation may create them. */
  newRepositories?: readonly string[];
  /** The permission check's reading of this command as everyday git work that nobody watches. */
  unattendedGit?: import("./unattended-git-line.js").UnattendedGitWork;
  /** Leave for this one isolated command to read one private folder of Ave. Set by the shell tools for a command of Ave's own. */
  privateRead?: import("../permissions/sandbox-home-registry.js").PrivateReadGrant;
  /** Host authority over the original operands of a local file operation. */
  fileTargetSeal?: TargetSeal;
  /** Host permission decision for each candidate of a scheduled grep. */
  authorizeGrepCandidate?: (lexical: string, runtimePath: string, signal?: AbortSignal) => boolean | Promise<boolean>;
  /** Native image path captured by the invocation's read judgment. */
  imageTargetPath?: string;
  /** Host-derived execution surface; UI-opening tools must refuse unattended calls. */
  headless?: boolean;
  /** Token cap for this call's result, from the model round's window (`toolResultTokenCap`). The executor always sets it;
   * with no model round behind the call it is `MIN_TOOL_RESULT_TOKENS`, which fits every window. */
  toolResultTokenCap?: number;
  /** Host-built per-hop permission gate for mediated network requests. */
  authorizeBrowserSite?: (url: string, signal?: AbortSignal) => Promise<void>;
  /** Host-built TOCTOU exact-origin this-site grant check for browser_eval and browser_fetch. */
  hasExactBrowserSiteGrant?: (url: string) => boolean;
  /** Subscribe to live session-site grant revocations matching an exact origin (or clear). */
  onBrowserSiteRevoked?: (urlOrOrigin: string, listener: () => void) => () => void;
  /** Host-built per-hop egress & network-rule check for read-only same-origin browser_fetch. */
  checkBrowserFetchTarget?: (url: URL, signal?: AbortSignal) => Promise<void>;
  /** A browser action reports its first page action, after any site card inside its handler resolved; throws instead
   * when its browser_execute run already stopped it. */
  browserActionActing?: () => void;
  /** Host-built single-path invocation runner for confined browser_execute SDK calls. */
  runBrowserCodeCall?: (
    targetToolName: import("../shared/browser-tools.js").BrowserToolName,
    targetInput: Record<string, unknown>,
    signal?: AbortSignal,
    /** Called right before the action executes, after its approval; a call not yet acting is stopped by a page dialog. */
    onActing?: () => void,
    /** Called at most once when the host refuses the action, as it decides, before the refused result returns. */
    onRefused?: () => void,
  ) => Promise<{ content: string; isError: boolean; hostRefused?: true; image?: ToolResultImage }>;
  authorizeNetworkTarget?: (url: URL, signal?: AbortSignal) => Promise<void>;
  /** Whether the user wrote this host and port of this computer in the conversation. */
  isTypedOwnAddress?: (url: URL) => boolean;
  /** User-authorized filesystem roots beyond `cwd` for this invocation. The executor derives this once from `permissions.additionalDirectories` and
   * every native file/shell tool reuses the same extra scope for its internal sandbox check. The full allow-list is `cwd ∪ extraAllowedDirectories`. */
  extraAllowedDirectories: readonly string[];
  /** Local filesystem roots this call may name itself, by the answer given for it. They are no folder scope: nothing below one is allowed by it. */
  answeredRoots?: ReadonlySet<string>;
  /** `permissions.blockReadsOutsideWorkingDirectories`; re-fence READ-tier path operands to the same allow-list writes are confined to. Threaded here because a shell tool re-runs the path policy on its own execution surface, and
   * running it with a different answer than the permission layer used would refuse at execute time exactly what the executor had just admitted. Absent is the shipped policy; reads are not confined; the setting ships off and has no UI. */
  blockReadsOutsideWorkingDirectories?: boolean;
  /** The saved rules that close files for reading or changing, for this call. */
  savedFileDenies?: import("../permissions/rules/scoped-rule-matcher.js").SavedFileDenies;
  /** The project of a call that nobody is there to answer for: the isolation closes its secret files. */
  secretsClosedIn?: string;
  /** A person approved this call after shell analysis exhausted its budget. The shell tool accepts that approval for the analysis limit only. */
  shellAnalysisLimitAdmitted?: true;
  /**
   * Owner plugin sandbox root (`~/.ave/plugins/<pluginId>/`) when the
   * invoking tool is plugin-owned, else undefined for builtins. Threaded
   * from the executor so the OS sandbox write-jail (see
   * {@link ../permissions/sandbox-write-jail.js deriveSandboxWritePaths})
   * can confine writes to the plugin's namespace rather than the bare cwd.
   */
  ownerPluginSandboxRoot?: string;
  /** Host-generated once before permission processing for builtin bash/PowerShell. Tool code must use this plan rather than recomputing a late fallback. */
  hostShellExecutionPlan?: HostShellExecutionPlan;
  /** Host-private, immutable, one-shot proof of the route selected for this exact shell action. It is created
   * after authorization and never originates in model input, plugin arguments, renderer payloads, or persisted state. */
  executionRouteGrant?: ExecutionGrant;
  windowsNativeInvocation?: import("../permissions/windows-native-invocation.js").WindowsNativeInvocation;
  preparedShellInvocation?: import("./prepared-shell-invocation.js").PreparedShellInvocation;
  /** Host-private: the route sealed for a command typed into the user's own host terminal. `recheck` re-proves, before each write to that
   * terminal, that the route is still the host and its path-policy relaxations are the ones the permission decision saw; it throws otherwise. */
  hostTerminalRoute?: { recheck(): Promise<void>; refusal(): string | undefined; ruleVersions?(): readonly import("../core-protocol/messages.js").TerminalRuleVersion[] | undefined; onLeaseAbandoned(generation: number): boolean };
  /** Host-issued native image and environment proof for this exact shell invocation. */
  verifiedHostRead?: true;
  verifiedShellCommand?: import("../permissions/verified-shell-command.js").VerifiedShellCommand;
  /** Opaque one-shot approval proof for a requested-sandbox plain-shell fallback. It is minted only after allow-once and is consumed by bash/PowerShell. */
  hostShellExecutionPermit?: HostShellExecutionPermit;
  /** Host-private cwd admission for a Windows container shell. Null records an admission without usable proof. */
  windowsContainerShellCwd?: import("../permissions/shell-working-directory-identity.js").ShellWorkingDirectoryIdentity | null;
  /** The host-plan PowerShell parse made before this invocation's card; used once, only for the same text, cwd and plan. */
  preCardPowerShellParse?: import("./shell-tools.js").PreCardPowerShellParse | undefined;
  /** The contained parse that outlasted its wait before the card; used once. The invocation stops it at its end. */
  runningPowerShellParse?: import("./shell-tools.js").RunningPowerShellParse | undefined;
  /** Per-invocation bookkeeping the executor threads to tools. `sessionId` is declared OPTIONAL on purpose: an invocation can be raised with no conversation behind it, and tools that cannot function unattributed
   * (`ask_user_question`, `skill_load`, `session_tasks`) refuse when it is missing. The executor therefore omits the key rather than substituting a placeholder, which would make every one of those refusals unreachable. */
  metadata: { sessionId?: string } & Record<string, unknown>;

  abortSignal?: AbortSignal;
}

/** An image a tool returns for the model to SEE (e.g. `view_image`). Carried on a sibling field of {@link ToolExecutionResult} so `output` stays a plain-text placeholder for every string-only consumer
 * (token estimation, persistence, renderer replay). Each transport maps the retained image to its native visual input while preserving the source tool result. `data` is raw base64 without a `data:` URL prefix. */
export interface ToolResultImage {
  data: string;
  mimeType: string;
  width?: number;
  height?: number;
  bytes?: number;
}

/** Canonical tool return shape. Executor Step 6 expects this triple and maps it to the tool_use_id-scoped LLM response + audit entry in Step 8. Tools
 * return `isError: true` for normal failures instead of throwing; throws are caught by the executor and surfaced as `is_error` tool results in the same way. */
export interface ToolExecutionResult {
  output: string;
  isError: boolean;
  metadata?: Record<string, unknown>;
  /** A host notice already stated in `output`. An executor that cuts `output` appends it whole after the cut. */
  notice?: string;
  /** Optional image for the model to see; see {@link ToolResultImage}. */
  image?: ToolResultImage;
  /** Display-only page thumbnail for the user; never sent to the model. Honored for builtin tools only. */
  browserPreview?: import("../shared/browser-workspace.js").BrowserPreviewImage;
  /** A helper's answer that holds nothing but what files gave, or nothing of the helper at all. Honored for builtin tools only. */
  onlyFileReads?: true;
  /** Host-private terminal control emitted by a trusted builtin. The executor accepts only controls
   * minted by the host; structural values returned by a plugin, MCP server, or test double are ignored. */
}

/** §6.3 Layer 1 deny rule. When a rule matches a tool name the tool is hidden from {@link
 * ToolRegistry.getVisibleTools} entirely; the LLM never sees its existence, which is the architectural security boundary for blocked tools. */
export interface DenyRule {
  /** Glob-like pattern: "meeting.*", "*.delete" */
  pattern: string;
}
