import { proxyDoorEnvironment } from "../main/proxy-door.js";
import { programSearchPathPending } from "../main/program-search-path.js";
import { assertOwnFolder, prepareMcpDataFolder } from "./package-folders.js";
import type { McpStdioAccess } from "./stdio-access.js";
import type { InstalledMcpFolders, VerifiedMcpPackage } from "../marketplace/app/mcp-installer.js";
import { assertHostRouteAllowed, requireLocalOwner, reviewedHostImage, stdioRoute } from "./stdio-route.js";
import { validMcpRoute } from "./user-server-trust.js";
import { assertAveHomePrivacyForConfinement } from "../shared/ave-home.js";
import { assertWindowsExtensionStartIntegrity } from "../permissions/windows-extension-start-integrity.js";
import { startWindowsExtensionJob, windowsExtensionJobHolder, type WindowsExtensionJobHolder } from "../permissions/windows-extension-job.js";
import { startWindowsExtension, type WindowsExtensionProject, type WindowsExtensionMxcAdmission, type WindowsExtensionLocalEvidence } from "../permissions/windows-extension-launch.js";
import { isWindowsExtensionQuarantined, openWindowsExtensionAttempt, windowsExtensionKey, type WindowsExtensionAttempt, type WindowsExtensionKey } from "../permissions/windows-extension-lifecycle.js";
import { waitForMcpExit } from "./stdio-ownership.js";
import { MxcProcessCleanupError, MxcProcessContractError } from "../permissions/mxc-extension-errors.js";
import { mcpStartFailureText } from "./isolation-start-refusal.js";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { constants as bufferConstants } from "node:buffer";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { WindowsAveHomeDaclRefusedError } from "../shared/ave-home.js";
import type { AveHomeAuthorityEffect } from "../shared/ave-home-authority.js";
import { dispatchMcpRequest, runMcpAdmittedTurn, withMcpStartAdmission } from "./mcp-start-admission.js";
import { isHostMcpHttpHeader } from "./agent-plugin-http.js";
import type {
  McpHttpServerConfig,
  McpServerConfig,
  McpServerState,
  McpPromptSummary,
  McpResourceSummary,
  McpResourceTemplateSummary,
  McpStdioServerConfig,
  McpToolSchema,
  McpToolCallOutput,
  McpUiPayload,
  McpUiResourceMeta,
  McpUiResourceRead,
} from "./types.js";
import type { McpGovernance } from "./mcp-governance.js";
import type { ToolRegistry } from "../tools/registry.js";
import { mcpToolToTool } from "./mcp-tool-adapter.js";
import { MCP_SKILLS_EXTENSION, parseMcpSkill, mcpSkillFingerprint, verifyMcpSkillRead, type McpSkill } from "./mcp-skills.js";
import {
  NetworkGuardError,
  ensurePublicHttpUrl,
  fetchPublicHttpResponse,
  validateHttpUrl,
} from "../core/network-guard.js";
import {
  isCanonicalSkillResourceUri,
  isHostFetchRefusedUri,
  isUsableResourceUri,
  MCP_RESOURCE_DESCRIPTION_MAX_CHARS,
  MCP_RESOURCE_MAX_BLOCKS,
  MCP_RESOURCE_MAX_CHARS,
  MCP_RESOURCE_MAX_PAGES,
  MCP_RESOURCE_MAX_PER_SERVER,
  MCP_RESOURCE_NAME_MAX_CHARS,
  MCP_RESOURCE_URI_MAX_CHARS,
  MCP_TOOL_LIST_MAX_PAGES,
  usableResourceText,
} from "../shared/mcp-resource-bounds.js";
import {
  expandResourceUriTemplate,
  isUsableResourceUriTemplate,
  resourceTemplateVariables,
} from "../shared/mcp-resource-template-bounds.js";
import {
  isUsablePromptName,
  MCP_PROMPT_ARG_NAME_MAX_CHARS,
  MCP_PROMPT_MAX_BLOCKS,
  MCP_PROMPT_NAME_MAX_CHARS,
} from "../shared/mcp-prompt-bounds.js";
import { isMcpAppUiUri } from "../shared/mcp-app-partition.js";
import { raceWithAbort, sleep } from "../shared/abortable-deadline.js";
import { createLogger } from "../lib/logger.js";
import { batchFileRefusal, resolveContainedUvx, resolveHostLaunch, resolveStdioSpawnCommand, resolveWindowsNpx, type StdioSpawnCommand } from "./stdio-command.js";
export { resolveStdioSpawnCommand } from "./stdio-command.js";
import {
  assertManagedChildProcessAdmissionOpen,
  processExists,
  launchGateFailure,
  launchGateKeepsEnvironment,
  spawnGatedManagedProcess,
  trackManagedChildProcess,
} from "../main/managed-child-processes.js";
import { assertExtensionFoldersOpen, extensionFileDenies } from "../permissions/rules/scoped-rule-matcher.js";
import { assertExtensionStartAllowed, probeExtensionStart } from "../permissions/os-sandbox.js";
import { grantInstalledStart, mcpStdioStartIdentity, mcpStdioStartKey, takeExtensionStartGrant } from "../permissions/extension-start-consent.js";
import {
  assertMxcHolderNotBashForm,
  isMxcExtensionBackendSelected,
  MxcHolderQuarantinedError,
  spawnMxcBundledHolder,
  type MxcBundledHolder,
} from "../sandbox/wrap-bundled-command.js";
import { assertConfiguredLauncherEnvironment, sandboxTargetSetupFailed } from "../permissions/launcher-environment.js";
import { buildSafeChildEnv } from "../tools/safe-env.js";
import { findWindowsImage, HOST_PROGRAM_PATH_GUIDANCE, isRelativeHostProgram, isWindowsBatchFile, resolveHostProgram } from "../shared/host-program-path.js";
import { MCP_ISOLATED_EXIT, MCP_COMMAND_RELATIVE_PATH } from "../shared/mcp-error-code.js";
import type { Readable, Writable } from "node:stream";
import { terminateChildProcess } from "../tools/terminate-child-process.js";
import {
  isSandboxGateUndecidedAtBoot,
  markMcpServerWrapped,
  unmarkMcpServerWrapped,
  type McpWrappedOwner,
} from "../permissions/sandbox-capability.js";
import { scrubDiagnosticSecrets, scrubSecretsForLLM, scrubShortError } from "../shared/dlp.js";
import { redactHomePathsInText } from "../audit/dlp-filter.js";
import { t } from "../i18n/index.js";
import { errorMessage } from "../shared/error-message.js";
import { renderMcpContent } from "./mcp-tool-content.js";
import { awaitMcpTask, MCP_TASKS_EXTENSION } from "./task-protocol.js";
const log = createLogger("mcp-client");

/** JSON-RPC 2.0 request id. This client mints numbers, so `number` is the default; a server
 * (`plugin-mcp-server`, `stdio-server-loop`) must echo whatever its peer sent and instantiates these with the full wire union. */
export type JsonRpcId = number | string;

export interface JsonRpcRequest<Id extends JsonRpcId = number> {
  jsonrpc: "2.0";
  id: Id;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse<Id extends JsonRpcId = number> {
  jsonrpc: "2.0";
  id: Id;
  result?: unknown;

  error?: { code: number; message: string; data?: unknown };
  /** Present on an id-less SERVER notification delivered on the same inbound channel (stdio pipe / SSE response stream). A response never carries it. */
  method?: string;
  params?: Record<string, unknown>;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** A JSON-RPC error returned by the server, carrying the numeric `code` so the connect path can detect `-32601` (method-not-found → dual-era
 * fallback) and `callTool` can map `-32021`/`-32022` (design §8). The base runner previously collapsed these to a plain `Error`, losing the code. */
class McpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "McpRpcError";
  }
}

/** A non-2xx Streamable HTTP status whose body did NOT carry a routable JSON-RPC error. `modernErrorBody` records whether the body was a recognized (but id-less) modern JSON-RPC error; the final
 * spec's legacy-detection rule turns on exactly this distinction: 400/404/405 with a NON-modern body means "legacy server, fall back to initialize"; a modern body means "modern server, do not". */
class McpHttpStatusError extends Error {
  constructor(
    readonly status: number,
    body: string,
    readonly modernErrorBody: boolean,
  ) {
    super(`http transport HTTP ${status}: ${body}`);
    this.name = "McpHttpStatusError";
  }
}

/** The peer never answered within the request's own limit. */
class McpRequestTimeoutError extends Error {}

/** The peer answered, but not with something a connection can be built on. */
class McpInvalidAnswerError extends Error {
  constructor(method: string) {
    super(t("be_mcpClient.invalidAnswer", { method }));
  }
}

/** Both handshakes must name the server's capabilities: they decide what may be asked of it. Other missing fields are tolerated. */
function assertHandshakeAnswer(method: string, answer: { capabilities?: unknown } | null | undefined): void {
  const capabilities = answer?.capabilities;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) throw new McpInvalidAnswerError(method);
}

/** Say in the user's words why a start failed when the protocol error alone would not. */
function describeStartFailure(err: unknown): unknown {
  const key = err instanceof McpRequestTimeoutError ? "be_mcpClient.noAnswer"
    : err instanceof McpHttpStatusError && err.status === 401 ? "be_mcpClient.signInRequired" : undefined;
  return key ? new Error(t(key, { detail: errorMessage(err) }), { cause: err }) : err;
}

/** Only these codes prove a modern server. Pre-final servers answer the probe with any other code, commonly -32601, -32602 or -32000. */
function isModernErrorCode(code: number): boolean {
  return code === RPC_HEADER_MISMATCH || code === RPC_MISSING_REQUIRED_CLIENT_CAPABILITY || code === RPC_UNSUPPORTED_PROTOCOL_VERSION;
}

/** The server does not know the method: any JSON-RPC error that is not a recognized modern one, an unusable answer, silence on stdio, or an
 * HTTP 400/404/405 without a modern error. For the `server/discover` probe that is the final spec's sign of a pre-final server, which gets `initialize`. */
function isUnknownMethodSignal(err: unknown, transport: McpServerConfig["transport"]): boolean {
  if (err instanceof McpRpcError) return !isModernErrorCode(err.code);
  if (err instanceof McpInvalidAnswerError) return true;
  if (err instanceof McpRequestTimeoutError) return transport === "stdio";
  if (err instanceof McpHttpStatusError) {
    return !err.modernErrorBody && (err.status === 400 || err.status === 404 || err.status === 405);
  }
  return false;
}

/** Parse an HTTP error body as a JSON-RPC error response, or null. */
function parseJsonRpcErrorBody(body: string): JsonRpcResponse | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as JsonRpcResponse;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      parsed.jsonrpc === "2.0" &&
      parsed.error !== undefined &&
      typeof parsed.error.code === "number"
    ) {
      return parsed;
    }
  } catch {
    /* not JSON; legacy/proxy body */
  }
  return null;
}

/** Legacy `initialize` result; used ONLY on the dual-era external fallback. */
interface McpInitializeResult {
  protocolVersion: string;
  capabilities: {
    tools?: Record<string, unknown>;
    resources?: Record<string, unknown>;
    prompts?: Record<string, unknown>;
  };
  serverInfo?: {
    name: string;
    version: string;
  };
}

/** `server/discover` result (RC). `DiscoverResult extends CacheableResult`, so `resultType`/`ttlMs`/`cacheScope`
 * are required on the wire; we read only what this slice needs (`supportedVersions`/`capabilities`). */
interface McpDiscoverResult {
  resultType?: string;
  ttlMs?: number;
  cacheScope?: "public" | "private";
  supportedVersions: string[];
  capabilities: {
    tools?: Record<string, unknown>;
    resources?: Record<string, unknown>;
    prompts?: Record<string, unknown>;
    completions?: Record<string, unknown>;
    experimental?: Record<string, unknown>;
    extensions?: Record<string, unknown>;
  };
  /** Optional and self-reported; for the log only. */
  _meta?: Record<string, unknown>;
  instructions?: string;
}

/** The host's per-request client capabilities (advertised in `_meta`). */
export interface McpClientCapabilities {
  elicitation?: { form?: Record<string, never>; url?: Record<string, never> };
  experimental?: Record<string, unknown>;
  extensions?: Record<string, unknown>;
}

/** Derives the host's client capabilities for a SINGLE outbound request (milestone `governance-per-request`, design §3.6). Per-request; not connect- time; because what the host can offer varies with the active turn: an interactive turn can elicit (advertise `elicitation`); a headless/routine turn cannot (advertise none, so a server
 * requiring it gets a clean `-32021` instead of a hung approval). The exact deriving signals (turn consent state, headless/routine mode, #811 policy) are wired by the host; omitted ⇒ a fixed sound default. This is the client-side half of per-request governance; the per-request server-capability GATING half lands with the governance change. */
export type McpClientCapabilityProvider = () => McpClientCapabilities;

interface McpToolsListResult {
  tools: McpToolSchema[];
  nextCursor?: string;
}

/** `prompts/get` result. Content blocks mirror tool-result blocks: `text` is the only kind Ave renders inline;
 * image/audio/resource are surfaced as explicit placeholders so a server cannot smuggle unrendered bytes into the turn. */
interface McpPromptGetResult {
  description?: string;
  messages: Array<{
    role?: string;
    content?: {
      type?: string;
      text?: string;
      [key: string]: unknown;
    };
  }>;
}

interface McpPromptsListResult {
  prompts: Array<{
    name: string;
    title?: string;
    description?: string;
    arguments?: Array<{ name: string; description?: string; required?: boolean }>;
  }>;
  nextCursor?: string;
}

interface McpResourceTemplatesListResult {
  resourceTemplates?: Array<{
    uriTemplate?: unknown;
    name?: unknown;
    title?: unknown;
    description?: unknown;
    mimeType?: unknown;
  }>;
  nextCursor?: string;
}

interface McpResourcesListResult {
  resources?: Array<{
    uri?: unknown;
    name?: unknown;
    title?: unknown;
    description?: unknown;
    mimeType?: unknown;
    size?: unknown;
  }>;
  nextCursor?: string;
}

interface McpResourcesReadResult {
  contents?: Array<{
    uri?: unknown;
    mimeType?: unknown;
    text?: unknown;
    blob?: unknown;
  }>;
}

interface McpToolCallResult {
  /** RC result discriminator (§8): "complete" | "input_required" | "task" (the last is Tasks-extension only). Absent ⇒ treat as "complete" (legacy/dual-era). */
  resultType?: string;
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  isError?: boolean;
  /** MRTR (§8 `InputRequiredResult`); present only when `resultType === "input_required"`. `inputRequests` maps an opaque id → the server's
   * request (an `Elicit` / `CreateMessage` / `ListRoots`); `requestState` is opaque and MUST be echoed verbatim on the retry. ≥1 of the two is present. */
  inputRequests?: Record<string, Record<string, unknown>>;
  requestState?: string;
  /** MCP Apps spec §3.2; optional UI extension metadata. */
  _meta?: {
    ui?: {
      resourceUri?: string;
      slot?: string;
      height?: number;
      title?: string;
      // No `csp`; per spec it lives on the RESOURCE, not the tool result. A server that puts one here is ignored (see readResource).
    };
    [key: string]: unknown;
  };
}

/** Resolves ONE MRTR `inputRequest` (§8). The host wires this to its capability surfaces; elicitation → the approval-gate dock, sampling → the host LLM; and returns the response value placed under `inputResponses[id]` on
 * retry. The client owns the LOOP (detect / gather / echo `requestState` / retry / bound); the resolver owns WHAT each request means. Absent ⇒ the client cannot satisfy `input_required` and fails with a typed error (No-Fallback). */
export type McpInputRequestResolver = (
  id: string,
  request: Record<string, unknown>,
  // The end of the call that the server interrupted with this request. What the resolver shows a person ends with it.
  signal?: AbortSignal,
) => Promise<unknown>;

import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";

// #1230; the MCP 2026-07-28 stateless protocol, adopted at RC and now FINAL (docs/architecture/mcp-alignment-design.md §8). Ave speaks it by default: no initialize handshake, per-request `_meta` capability negotiation, `server/discover` for capabilities. MCP_LEGACY_PROTOCOL_VERSION is used
// ONLY by the documented dual-era exception (design §0) when an EXTERNAL server does not implement `server/discover` (a pre-final server). Ave's own plugins always speak the final revision, so that fallback never runs for first-party plugins. Wire constants live in the shared authority module.
import {
  MCP_PROTOCOL_VERSION,
  MCP_LEGACY_PROTOCOL_VERSION,
  MCP_SUPPORTED_LEGACY_VERSIONS,
  META_PROTOCOL_VERSION,
  META_CLIENT_INFO,
  META_CLIENT_CAPABILITIES,
  META_SERVER_INFO,
  RPC_HEADER_MISMATCH,
  RPC_METHOD_NOT_FOUND,
  RPC_MISSING_REQUIRED_CLIENT_CAPABILITY,
  RPC_UNSUPPORTED_PROTOCOL_VERSION,
} from "./protocol-constants.js";
import type { PendingJsonRpcRequest } from "../lib/json-rpc-pending-request.js";
import { getAveAppVersion } from "../shared/app-version.js";

const CLIENT_INFO = { name: "ave", version: getAveAppVersion() } as const;

/** MCP Apps extension key (§8 `io.modelcontextprotocol/ui`, 2026-01-26 snapshot). */
const MCP_APPS_UI_EXTENSION = "io.modelcontextprotocol/ui";

const DEFAULT_REQUEST_TIMEOUT_MS = TOOL_TIMEOUT_POLICY.mcpRequestDefaultMs;
const MAX_REQUEST_TIMEOUT_MS = TOOL_TIMEOUT_POLICY.mcpRequestMaxMs;

const HANDSHAKE_TIMEOUT_MS = 10_000;
/** A start the user asked for leaves time for a first download or a sign-in: one minute with the probe before it. */
const REQUESTED_INITIALIZE_TIMEOUT_MS = 50_000;
const HEALTH_CHECK_INTERVAL_MS = 30_000;
const MAX_BUFFERED_RESPONSES = 128;
/** MRTR runaway guard (§8): a server that returns `input_required` forever would loop the client indefinitely. Bound the rounds; exceeding it is a typed error. */
const MAX_MRTR_ROUNDS = 8;
/** Tasks extension (§8) polling bounds. The synchronous `callTool` await is capped by the per-call `timeoutMs` (already clamped to the 120s tool ceiling);
 * these bound the poll cadence within that window. Truly fire-and-forget tasks beyond the ceiling are a separate background-tracking UX, not this path. */
/** Absorbs `notifications/tools/list_changed` bursts into one re-fetch. */
const TOOLS_REFRESH_DEBOUNCE_MS = 500;
/** Capability-snapshot TTL clamp (§6a.2): the server's own `DiscoverResult.ttlMs` drives expiry, bounded
 * so a hostile 1ms cannot thrash re-discovery and a hostile `Infinity` cannot pin the snapshot forever. */
const SNAPSHOT_TTL_MIN_MS = 30_000;
const SNAPSHOT_TTL_MAX_MS = 86_400_000;
/** Synthetic, implementation-defined code (-32000..-32019 range) the HTTP transport uses to settle the unbounded
 * `subscriptions/listen` request when its stream ends; never sent on the wire, only delivered client-internally. */
const RPC_LISTEN_STREAM_ENDED = -32010;
/** Listen re-open backoff (§6a.3): capped exponential, reset on acknowledge. */
const LISTEN_BACKOFF_START_MS = 1_000;
const LISTEN_BACKOFF_MAX_MS = 60_000;

/** Minimal transport contract shared by stdio + HTTP. - `send` writes a JSON-RPC request/notification. - Incoming messages are delivered via `onMessage`. - `close` must resolve
 * all pending requests as rejected. - `isAlive` lets the health check poll without caring about the transport. Per-send transport options. Only the HTTP transport consumes them. */
export interface McpSendOptions {
  /** Extra HTTP headers for THIS request; the `Mcp-Param-{Name}` mirrors the final spec's `x-mcp-header`
   * extension requires of Streamable-HTTP clients. Names/values are pre-validated+encoded by `http-request-headers.ts`. */
  extraHeaders?: Readonly<Record<string, string>>;
  /** This request's SSE response stream is LONG-LIVED (`subscriptions/listen`): a dropped/ended stream is reported back as this
   * request's error response instead of killing the whole transport; losing the stream only degrades freshness (§6a.3), never the connection. */
  nonFatalStream?: boolean;
}

export interface McpTransport {
  readonly kind: "stdio" | "http" | "loopback";
  open(): Promise<void>;
  send(message: JsonRpcMessage, opts?: McpSendOptions): Promise<void>;
  close(waitForExit?: boolean): Promise<void>;
  isAlive(): boolean;
  onMessage(handler: (msg: JsonRpcResponse) => void): void;
  onClose(handler: (reason: string) => void): void;
  /** Fired by streaming transports whenever a chunk of data arrives. Lets the client reset per-request timeout timers so long-running SSE
   * responses (e.g., a streaming `tools/call`) don't trip the standard 30s timeout while data is still flowing. Optional; only HTTP+SSE uses it. */
  onActivity?(handler: () => void): void;
  /** The revision an older server negotiated; HTTP must name it on every later request. */
  setProtocolVersion?(version: string): void;
}

/** Timer is null for the one deliberately-unbounded request (`subscriptions/listen`). */
interface PendingRequest extends PendingJsonRpcRequest<NodeJS.Timeout | null> {
  /** Per-chunk activity window; gets reset by `resetPendingTimers` when SSE data flows so a long-running streaming response isn't killed mid-flight. */
  timeoutMs: number;
  /** Absolute wall-clock deadline (`Date.now()` ms) computed at request creation. Streaming activity reset cannot push the request past this point; the per-chunk
   * timer is clamped to `min(timeoutMs, deadlineMs - now)` so a hostile server cannot trickle one byte every (timeoutMs-1) to extend the request indefinitely. */
  deadlineMs: number;
  method: string;
}

interface StdioLifecycle {
  readonly onClose?: () => void;
  readonly retire: () => Promise<void>;
}

export class McpClient {
  private windowsStdioKey: WindowsExtensionKey | undefined;

  private readonly skills = new Map<string, McpSkill>();
  private nextRequestId = 1;
  private readonly pendingRequests = new Map<number, PendingRequest>();
  /** Per-tool validated `x-mcp-header` annotations (HTTP transport only), captured at discovery so
   * each `tools/call` can mirror the designated argument values into `Mcp-Param-{Name}` headers. */
  private readonly paramHeaderAnnotations = new Map<string, McpParamHeaderAnnotation[]>();
  /** Debounce/refresh state for `notifications/tools/list_changed`. */
  private toolsRefreshTimer: NodeJS.Timeout | null = null;
  private toolsRefreshRunning = false;
  /** `subscriptions/listen` re-open state (§6a.3). */
  private listenBackoffMs = LISTEN_BACKOFF_START_MS;
  private listenReopenTimer: NodeJS.Timeout | null = null;
  private listenUnsupported = false;

  private readonly bufferedResponses = new Map<number, JsonRpcResponse>();
  private healthTimer: NodeJS.Timeout | null = null;
  private transport: McpTransport | null = null;
  private retirement?: Promise<void>;
  private startup?: AbortController;
  private opening?: Promise<void>;
  /** Protocol era resolved at connect: "final" (the current 2026-07-28 stateless revision, per-request `_meta`) or "legacy" (the documented dual-era exception for an EXTERNAL
   * pre-final server). Defaults to "final" so the initial `server/discover` probe carries the stateless `_meta`; flips to "legacy" only when the probe signals a pre-final server. */
  private mode: "final" | "legacy" = "final";
  /** TTL-aware capability snapshot (§6a.2); the ONE authority for every "did the server advertise X" question, replacing the connect-time latched booleans. Expiry comes from the server's own `DiscoverResult.ttlMs`
   * (clamped); reads go through {@link capabilityAdvertised}, which refreshes single-flight on expiry. Null until the final-mode discover lands and in legacy mode (pre-final servers never advertise these surfaces). */
  private capabilitySnapshot: { discover: McpDiscoverResult; fetchedAt: number } | null = null;
  /** In-flight snapshot refresh (single-flight; concurrent reads await it). */
  private snapshotRefresh: Promise<void> | null = null;

  readonly state: McpServerState;

  constructor(
    private readonly config: McpServerConfig,
    private governance: McpGovernance,
    private toolRegistry: ToolRegistry,
    /** The host's outbound transport, handed to the HTTP transport it builds. */
    private readonly networkFetch: typeof fetch,
    /** Optional pre-built transport. When provided, `connect()` uses it instead of constructing a stdio/HTTP transport from `config`. This is the seam an in-process first-party plugin
     * uses to bind a {@link McpTransport} straight to its {@link PluginMcpServer} loopback (design §3.1 hybrid topology); the external stdio/HTTP path is unchanged when it is omitted. */
    private readonly transportOverride?: McpTransport,
    /** Optional MRTR resolver (milestone `mrtr-input-loop`). When a `tools/call` returns `input_required`, each `inputRequest` is resolved through this
     * and the responses are echoed back on retry. Omitted ⇒ the client fails closed on `input_required` (No-Fallback; it never fabricates a response). */
    private readonly inputResolver?: McpInputRequestResolver,
    /** Optional per-request client-capability provider (milestone `governance-per-request`). Called on EVERY outbound
     * request so the advertised capabilities track the active turn. Omitted ⇒ a fixed sound default (elicitation form+url). */
    private readonly capabilityProvider?: McpClientCapabilityProvider,
    private readonly admitStart?: AveHomeAuthorityEffect,
    private readonly windowsProject?: WindowsExtensionProject | null,
    private readonly marketplacePackage?: VerifiedMcpPackage,
    private readonly lifecycle?: StdioLifecycle,
    private readonly localWindowsEvidence?: WindowsExtensionLocalEvidence,
    private readonly stdioAccess?: { access?: McpStdioAccess; ownerApprovedMcp: boolean; folders?: InstalledMcpFolders; hostStartShown?: boolean },
  ) {
    this.state = {
      id: config.id,
      status: "disconnected",
      registeredTools: [],
    };
  }

  async connect(signal?: AbortSignal, options?: { requireVerifiedCleanup?: boolean; requested?: boolean; hostChoice?: { owner: () => boolean; image: string } }): Promise<void> {
    const searchPath = this.config.transport === "stdio" ? programSearchPathPending() : undefined;
    if (searchPath) await searchPath;
    signal?.throwIfAborted();
    const verifyCleanup = signal !== undefined || options?.requireVerifiedCleanup === true;

    if (!validMcpRoute(this.config)) throw new Error("invalid-mcp-route: Invalid server confinement setting");
    const validation = this.governance.validateServer(this.config);
    if (!validation.valid) {
      this.state.status = "error";
      this.state.lastError = validation.reason;
      throw new Error(`[mcp-client] ${t("be_mcpClient.governanceValidationFailed", { layer: String(validation.layer), reason: validation.reason })}`);
    }

    if (this.config.transport !== "stdio" && this.config.transport !== "http") {
      throw new Error(
        `[mcp-client] ${t("be_mcpClient.unsupportedTransport", { transport: (this.config as { transport: string }).transport })}`,
      );
    }

    if (this.retirement) {
      assertContainedNotQuarantined(this.config.id);
      if (this.windowsStdioKey && isWindowsExtensionQuarantined(this.windowsStdioKey)) throw new MxcProcessContractError("Trusted Windows extension start was refused");
      await waitForMcpExit(this.retirement);
      signal?.throwIfAborted();
      this.retirement = undefined;
    }
    this.state.status = "connecting";
    const startup = this.startup = new AbortController();
    const abort = () => {
      startup.abort(signal?.reason);
      if (this.lifecycle?.onClose) this.lifecycle.onClose();
      else void this.disconnect(true).catch(() => undefined);
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const admit = this.admitStart;
      const admitSpawn = admit ? () => runMcpAdmittedTurn(() => undefined, admit) : undefined;
      const bundled = process.platform === "win32" && this.config.transport === "stdio"
        ? this.governance.getApproval(this.config.id)?.bundled : undefined;
      const httpPackage = this.config.transport === "http"
        ? this.governance.getApproval(this.config.id)?.bundled?.package : undefined;
      const portableHttp = httpPackage?.startsWith("agent-plugin/") === true || httpPackage?.startsWith("local-agent-plugin/") === true;
      const key = windowsExtensionKey("mcp-stdio", bundled?.package ?? null, bundled?.server ?? this.config.id);
      if (process.platform === "win32" && this.config.transport === "stdio") this.windowsStdioKey = key;
      this.transport = this.transportOverride
        ?? (this.config.transport === "stdio"
          ? new StdioTransport(this.config as McpStdioServerConfig,
            openWindowsExtensionAttempt(key, this.lifecycle),
            admitSpawn, startup.signal, () => {
              if (!this.governance.validateServer(this.config).valid) throw new Error("MCP startup is refused by current policy");
            }, this.windowsProject, this.marketplacePackage, this.localWindowsEvidence, options?.hostChoice, this.stdioAccess)
          : new HttpTransport(this.config as McpHttpServerConfig, this.networkFetch,
            () => this.state.status === "connecting" ? admit : undefined, portableHttp, startup.signal));

      this.transport.onMessage((msg) => this.handleResponse(msg));
      this.transport.onClose((reason) => this.handleTransportClose(reason));
      // Streaming transports call this on every incoming chunk; reset per-request timers so long streaming responses don't hit timeout.
      this.transport.onActivity?.(() => this.resetPendingTimers());

      this.opening = this.transport.open();
      try { await raceWithAbort(this.opening, startup.signal); }
      finally { this.opening = undefined; }
      startup.signal.throwIfAborted();

      // RC handshake (#1230, design §3.6): stateless; no `initialize`. Probe `server/discover` (which carries the per-request
      // RC `_meta`) to read the server's capabilities. The probe runs in the default "final" mode so the `_meta` is stamped.
      let offersTools: boolean;
      try {
        const discover = await this.discover(
          this.stdioAccess?.access ? TOOL_TIMEOUT_POLICY.mcpRequestDefaultMs : HANDSHAKE_TIMEOUT_MS,
        );
        this.mode = "final";
        offersTools = discover.capabilities.tools != null;
        log.info(
          {
            protocol: MCP_PROTOCOL_VERSION,
            supportedVersions: discover.supportedVersions,
            server: discover._meta?.[META_SERVER_INFO],
            apps: discover.capabilities?.extensions?.[MCP_APPS_UI_EXTENSION] !== undefined,
          },
      `${this.config.id} RC discovery completed`,
        );
      } catch (err) {
        // Documented dual-era exception (design §0): only an EXTERNAL pre-final server gets `initialize`; see isUnknownMethodSignal.
        // Ave's own plugins always speak the final revision, so this never runs for first-party plugins.
        if (!isUnknownMethodSignal(err, this.config.transport)) {
          throw err;
        }
        this.mode = "legacy";
        const initResult = await this.sendRequest<McpInitializeResult>(
          "initialize",
          {
            protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
            // Older servers elicit with a request of their own, which this client does not answer.
            capabilities: { ...this.clientCapabilities(), elicitation: undefined },
            clientInfo: CLIENT_INFO,
          },
          options?.requested && this.config.transport === "stdio" && !this.stdioAccess?.access ? REQUESTED_INITIALIZE_TIMEOUT_MS : HANDSHAKE_TIMEOUT_MS,
        ).catch(refusal => {
          // A server that was only slow to start refuses `initialize`; the user needs to see the timeout.
          // One that exited meanwhile says so itself.
          const stillStarting = err instanceof McpRequestTimeoutError && (refusal instanceof McpRequestTimeoutError || refusal instanceof McpRpcError);
          throw stillStarting ? new Error(t("be_mcpClient.startTimeout", { detail: `${errorMessage(err)}; ${errorMessage(refusal)}` }), { cause: err }) : refusal;
        });
        assertHandshakeAnswer("initialize", initResult);
        offersTools = initResult.capabilities.tools != null;
        // Legacy negotiation: the server may counter with its own revision. We continue only on a revision whose transport
        // behavior this client actually implements; anything else is a mutual-incompatibility error, not something to limp through.
        if (!MCP_SUPPORTED_LEGACY_VERSIONS.includes(initResult.protocolVersion)) {
          throw new Error(
            `[mcp-client] '${this.config.id}' countered initialize with unsupported protocol ` +
              `'${initResult.protocolVersion}' (supported legacy: ${MCP_SUPPORTED_LEGACY_VERSIONS.join(", ")})`,
          );
        }
        this.transport?.setProtocolVersion?.(initResult.protocolVersion);
        await this.sendNotification("notifications/initialized", {});
        log.info(
          {
            protocol: initResult.protocolVersion,
            server: initResult.serverInfo,
            era: "legacy",
          },
      `${this.config.id} legacy initialize completed (dual-era exception)`,
        );
      }

      // Some servers have tools without declaring them, so ask anyway; one that offers none may not know the method.
      const tools = await this.listTools().catch((err: unknown) => {
        if (offersTools || !isUnknownMethodSignal(err, this.config.transport)) throw err;
        return [];
      });

      // Layer 3: 도구 등록 검증
      const existingToolNames = new Set(this.toolRegistry.listAll().map((t) => t.name));
      const toolValidation = this.governance.validateToolRegistration(
        this.config.id,
        tools,
        existingToolNames,
      );
      if (!toolValidation.valid) {
        throw new Error(
          `[mcp-client] ${t("be_mcpClient.toolRegistrationValidationFailed", { layer: String(toolValidation.layer), reason: toolValidation.reason })}`,
        );
      }

      // ToolRegistry에 등록 (네임스페이스 적용)
      if (this.config.sandboxEnabled !== undefined) admitSpawn?.();
      startup.signal.throwIfAborted();
      this.registerTools(tools);

      // Discover user-controlled prompts (non-fatal; gated advertised + approved).
      await this.discoverPrompts();
      // Same for application-driven resources.
      await this.discoverResources();
      await this.discoverResourceTemplates();
      await this.discoverSkills();

      startup.signal.throwIfAborted();
      if (this.config.sandboxEnabled !== undefined) admitSpawn?.();
      this.state.status = "connected";
      if (this.transport instanceof StdioTransport) this.transport.finishStartupLog(false);
      this.state.connectedAt = new Date().toISOString();

      this.startHealthCheck();

      // §6a.3; one long-lived notification stream when the server advertises any listChanged kind (no-op otherwise, and for legacy servers).
      this.openListenStream();

      log.info(
      `${this.config.id} connected: ${this.state.registeredTools.length} tools registered`,
      );
    } catch (cause) {
      const err = describeStartFailure(cause);
      this.state.status = "error";
      this.state.lastError = mcpStartFailureText(err, [this.config.transport === "stdio" ? this.config.pluginDataDir : undefined, this.stdioAccess?.folders?.data]);
      // Manager-owned starts retire through the same slot as Stop, even before publication.
      if (!this.lifecycle?.onClose) {
        this.clearDiscoveredSurfaces();
        const closing = this.closeTransport(verifyCleanup);
        if (this.isStdio) await waitForMcpExit(closing);
        else await closing;
      }
      throw err;
    } finally {
      this.startup = undefined;
      signal?.removeEventListener("abort", abort);
    }
  }

  /** Validated metadata only; files remain behind the skill loading path. */
  getSkillEntries(): readonly McpSkill[] {
    return [...this.skills.values()];
  }

  private async assertSkillsAdvertised(): Promise<void> {
    if (!await this.capabilityAdvertised("skills", { securityGate: true })) {
      throw new Error("Server did not advertise the skills extension and resources");
    }
  }

  private skillResult(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid skills response");
    const result = value as Record<string, unknown>;
    if (result.resultType !== "complete" || typeof result.ttlMs !== "number" || !Number.isFinite(result.ttlMs)
      || result.ttlMs < 0 || (result.cacheScope !== "public" && result.cacheScope !== "private")) {
      throw new Error("Invalid skills response envelope");
    }
    return result;
  }

  private async discoverSkills(): Promise<void> {
    if (!await this.capabilityAdvertised("skills", { securityGate: true })
      || !this.governance.validateRequestCapability(this.config.id, "skills/list", {}).valid) return;
    try {
      const next = new Map<string, McpSkill>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const result = this.skillResult(await this.sendRequest("skills/list", cursor ? { cursor } : {}));
        if (!Array.isArray(result.skills)) throw new Error("Invalid skills list");
        for (const value of result.skills) {
          const skill = parseMcpSkill(value);
          if (next.has(skill.uri)) throw new Error("Duplicate skill URI");
          next.set(skill.uri, skill);
          if (next.size > 256) throw new Error("Skill catalog exceeds 256 entries");
        }
        if (result.nextCursor === undefined) break;
        if (typeof result.nextCursor !== "string" || !result.nextCursor || cursors.has(result.nextCursor) || page === 19) {
          throw new Error("Invalid skills pagination");
        }
        cursor = result.nextCursor;
        cursors.add(cursor);
      }
      this.skills.clear();
      for (const [uri, skill] of next) this.skills.set(uri, skill);
    } catch (error) {
      this.skills.clear();
      log.warn("Skill discovery failed: %s", errorMessage(error));
    }
  }

  async getSkill(uri: string): Promise<McpSkill> {
    // An explicit refresh withdraws the old snapshot until a valid response replaces it.
    this.skills.delete(uri);
    if (!isCanonicalSkillResourceUri(uri)) throw new Error("Invalid skill URI");
    await this.assertSkillsAdvertised();
    const result = this.skillResult(await this.sendRequest("skills/get", { uri }));
    const skill = parseMcpSkill(result.skill);
    if (skill.uri !== uri) throw new Error("Skill response identity mismatch");
    this.skills.set(uri, skill);
    return skill;
  }

  async readSkillResource(skill: McpSkill, uri: string): Promise<Buffer> {
    try {
      await this.assertSkillsAdvertised();
      const current = this.skills.get(skill.uri);
      if (!current || mcpSkillFingerprint(current) !== mcpSkillFingerprint(skill)) throw new Error("Skill changed; reload and approve it again");
      // Reject unlisted reads before sending a request, including cross-origin references.
      if (skill.resources === "dynamic" || !skill.resources.some((file) => file.uri === uri)) throw new Error("Skill resource is not in the approved manifest");
      const bytes = verifyMcpSkillRead(skill, uri, await this.sendRequest("resources/read", { uri }));
      if (this.skills.get(skill.uri) !== current) throw new Error("Skill changed during read");
      return bytes;
    } catch (error) {
      this.skills.delete(skill.uri);
      throw error;
    }
  }

  /** Discover advertised, approved prompts without reading their content. Pagination is bounded. */
  private async discoverPrompts(): Promise<void> {
    if (!(await this.capabilityAdvertised("prompts"))) return;
    if (!this.governance.validateRequestCapability(this.config.id, "prompts/list", {}).valid) {
      return;
    }
    const MAX_PROMPT_PAGES = 20;
    try {
      const prompts: McpPromptSummary[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PROMPT_PAGES; page++) {
        const result = await this.sendRequest<McpPromptsListResult>(
          "prompts/list",
          cursor ? { cursor } : {},
          HANDSHAKE_TIMEOUT_MS,
        );
        for (const p of result.prompts ?? []) {
          // Everything here is WIRE data; the declared TS types are casts, not checks. A non-string name reaches the renderer and is rendered as a React child (throws); a name main
          // will later reject for length would render a field the user can fill but the host silently drops. Both are filtered at this boundary so one shape reaches every consumer.
          if (!isUsablePromptName(p.name, MCP_PROMPT_NAME_MAX_CHARS)) continue;
          const args = (Array.isArray(p.arguments) ? p.arguments : [])
            .filter((a) => a && isUsablePromptName(a.name, MCP_PROMPT_ARG_NAME_MAX_CHARS))
            .map((a) => ({
              name: a.name,
              ...(typeof a.description === "string" ? { description: a.description } : {}),
              required: a.required === true,
            }));
          prompts.push({
            name: p.name,
            ...(typeof p.title === "string" ? { title: p.title } : {}),
            ...(typeof p.description === "string" ? { description: p.description } : {}),
            ...(args.length > 0 ? { arguments: args } : {}),
          });
        }
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      this.state.prompts = prompts;
      log.info(`${this.config.id} discovered ${prompts.length} prompt(s)`);
    } catch (err) {
      log.warn(
        `${this.config.id} prompts/list discovery failed (non-fatal): ${errorMessage(err)}`,
      );
    }
  }

  /** Discover the resources a server declares (`resources/list`). Gated on the server having ADVERTISED the core `resources` capability AND governance approving it; two keys, same as prompts, so nothing leaves the host for a capability the user never approved. Non-fatal: resources are an
   * optional surface and a failure must not break the tool connection. Every field is validated HERE. `resources/list` output arrives as a cast, not a check, so a non-string uri or a control character in a name would otherwise reach host chrome and the audit log. One shape leaves this boundary. */
  private async discoverResources(): Promise<void> {
    if (!(await this.capabilityAdvertised("resources"))) return;
    if (!this.governance.validateRequestCapability(this.config.id, "resources/list", {}).valid) {
      return;
    }
    try {
      const resources: McpResourceSummary[] = [];
      const seen = new Set<string>();
      // Every entry the server published is counted, not just the malformed ones: a resource can also fail to appear by being a duplicate URI or by arriving past the per-server limit, and a log line that names only one of those reasons reads as
      // "everything else made it". A user asking where their resource went (`file:///C:/Program Files/x.md`, dropped for the raw space) needs the total to be honest, or the number they can see does not add up. Fail-closed is right; unexplained is not.
      let published = 0;
      let cursor: string | undefined;
      for (let page = 0; page < MCP_RESOURCE_MAX_PAGES; page++) {
        const result = await this.sendRequest<McpResourcesListResult>(
          "resources/list",
          cursor ? { cursor } : {},
          HANDSHAKE_TIMEOUT_MS,
        );
        const entries = Array.isArray(result.resources) ? result.resources : [];
        // Counted per PAGE, not per entry, so reaching the per-server limit still stops the walk instead of iterating a server-sized array to keep score.
        published += entries.length;
        for (const entry of entries) {
          if (resources.length >= MCP_RESOURCE_MAX_PER_SERVER) break;
          if (!entry || typeof entry !== "object") continue;
          if (!isUsableResourceUri(entry.uri)) continue;
          // De-duplicated by URI: the read path resolves a URI to at most one catalogue entry, and two entries sharing a URI would make which one the user picked unobservable.
          if (seen.has(entry.uri)) continue;
          const name = usableResourceText(entry.name, MCP_RESOURCE_NAME_MAX_CHARS)
            ?? usableResourceText(entry.uri, MCP_RESOURCE_NAME_MAX_CHARS);
          if (!name) continue;
          seen.add(entry.uri);
          const title = usableResourceText(entry.title, MCP_RESOURCE_NAME_MAX_CHARS);
          const description = usableResourceText(
            entry.description,
            MCP_RESOURCE_DESCRIPTION_MAX_CHARS,
          );
          const mimeType = usableResourceText(entry.mimeType, MCP_RESOURCE_NAME_MAX_CHARS);
          const size = typeof entry.size === "number"
            && Number.isSafeInteger(entry.size)
            && entry.size >= 0
            ? entry.size
            : undefined;
          resources.push({
            uri: entry.uri,
            name,
            ...(title ? { title } : {}),
            ...(description ? { description } : {}),
            ...(mimeType ? { mimeType } : {}),
            ...(size !== undefined ? { size } : {}),
            ...(isHostFetchRefusedUri(entry.uri) ? { hostFetchRefused: true } : {}),
          });
        }
        cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
        if (!cursor || resources.length >= MCP_RESOURCE_MAX_PER_SERVER) break;
      }
      this.state.resources = resources;
      const notCatalogued = published - resources.length;
      log.info(
        `${this.config.id} discovered ${resources.length} resource(s)`
          + `${notCatalogued > 0
            ? ` (${notCatalogued} of ${published} published not catalogued: unusable, duplicate,`
              + ` or past the ${MCP_RESOURCE_MAX_PER_SERVER} per-server limit)`
            : ""}`,
      );
    } catch (err) {
      log.warn(
        `${this.config.id} resources/list discovery failed (non-fatal): ${errorMessage(err)}`,
      );
    }
  }

  /** Discover the URI TEMPLATES a server declares (`resources/templates/list`). Same two-key gate as `resources/list`; advertised AND governance-approved; and gated on the same `resources` capability, because that is the capability the user actually approved. A separate capability for templates would ask them a question they have already answered. Every
   * field validated here, same as resources. The one that is NOT like resources: `uriTemplate` is checked with the TEMPLATE predicate, which refuses every RFC 6570 operator beyond plain `{var}`. A server publishing `{+path}` gets its template dropped rather than offered, because reserved expansion would not percent-encode what the user types into it. */
  private async discoverResourceTemplates(): Promise<void> {
    if (!(await this.capabilityAdvertised("resources"))) return;
    if (
      !this.governance.validateRequestCapability(
        this.config.id,
        "resources/templates/list",
        {},
      ).valid
    ) {
      return;
    }
    try {
      const templates: McpResourceTemplateSummary[] = [];
      const seen = new Set<string>();
      let published = 0;
      let cursor: string | undefined;
      for (let page = 0; page < MCP_RESOURCE_MAX_PAGES; page++) {
        const result = await this.sendRequest<McpResourceTemplatesListResult>(
          "resources/templates/list",
          cursor ? { cursor } : {},
          HANDSHAKE_TIMEOUT_MS,
        );
        const entries = Array.isArray(result.resourceTemplates) ? result.resourceTemplates : [];
        published += entries.length;
        for (const entry of entries) {
          if (templates.length >= MCP_RESOURCE_MAX_PER_SERVER) break;
          if (!entry || typeof entry !== "object") continue;
          if (!isUsableResourceUriTemplate(entry.uriTemplate)) continue;
          if (seen.has(entry.uriTemplate)) continue;
          const name = usableResourceText(entry.name, MCP_RESOURCE_NAME_MAX_CHARS)
            ?? usableResourceText(entry.uriTemplate, MCP_RESOURCE_NAME_MAX_CHARS);
          if (!name) continue;
          seen.add(entry.uriTemplate);
          const title = usableResourceText(entry.title, MCP_RESOURCE_NAME_MAX_CHARS);
          const description = usableResourceText(
            entry.description,
            MCP_RESOURCE_DESCRIPTION_MAX_CHARS,
          );
          const mimeType = usableResourceText(entry.mimeType, MCP_RESOURCE_NAME_MAX_CHARS);
          templates.push({
            uriTemplate: entry.uriTemplate,
            name,
            ...(title ? { title } : {}),
            ...(description ? { description } : {}),
            ...(mimeType ? { mimeType } : {}),
            // Derived ONCE, here, so no consumer re-parses the template to build a form. The expansion re-scans instead of reading this list, but both go
            // through the one grammar in the bounds module; a second parser is what would let a form and an expansion disagree about what the template asks for.
            variables: resourceTemplateVariables(entry.uriTemplate),
            // Set from the TEMPLATE, and it is a fact rather than a guess: the literal part is fixed at discovery, so if the scheme is literally `https:` then every expansion of it is too, and the read will refuse. Without this the picker offers the row, the user fills a form, and the
            // refusal arrives afterwards blaming the server for a host-side rule. A template whose SCHEME is itself a variable (`{s}://host/{p}`) is not flagged, because it genuinely is not known until expansion; which is why the read re-derives the refusal rather than trusting this flag.
            ...(isHostFetchRefusedUri(entry.uriTemplate) ? { hostFetchRefused: true } : {}),
          });
        }
        cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
        if (!cursor || templates.length >= MCP_RESOURCE_MAX_PER_SERVER) break;
      }
      this.state.resourceTemplates = templates;
      const notCatalogued = published - templates.length;
      log.info(
        `${this.config.id} discovered ${templates.length} resource template(s)`
          + `${notCatalogued > 0
            ? ` (${notCatalogued} of ${published} published not catalogued: unusable,`
              + ` duplicate, or past the ${MCP_RESOURCE_MAX_PER_SERVER} per-server limit)`
            : ""}`,
      );
    } catch (err) {
      // Non-fatal and SEPARATE from `resources/list`: a server may support one and not the other, and a template failure must not cost the user their plain resources.
      log.warn(
        `${this.config.id} resources/templates/list discovery failed (non-fatal): `
          + `${errorMessage(err)}`,
      );
    }
  }

  /** Match the declared template exactly before host-side expansion; never infer a template grant from an arbitrary expanded URI.
   * Percent-encode values and revalidate the resulting URI and scheme before reading. */
  async readDeclaredResourceTemplate(
    uriTemplate: string,
    values: ReadonlyMap<string, string>,
  ): Promise<{
    blocks: Array<{ uri?: string; mimeType?: string; text?: string; omittedKind?: string }>;
    droppedBlocks: number;
    truncated: boolean;
    /** The URI the host produced, for the audit row and the attachment header. */
    uri: string;
  }> {
    if (!(await this.capabilityAdvertised("resources"))) {
      throw new Error("[mcp-client] server did not advertise resources");
    }
    const declared = this.state.resourceTemplates?.find(
      (template) => template.uriTemplate === uriTemplate,
    );
    if (!declared) {
      throw new Error("[mcp-client] server did not declare this resource template");
    }
    const uri = expandResourceUriTemplate(uriTemplate, values);
    if (!uri) {
      throw new Error("[mcp-client] template expansion produced no usable uri");
    }
    if (isHostFetchRefusedUri(uri)) {
      throw new Error("[mcp-client] host does not fetch this resource scheme");
    }
    const read = await this.readResourceUri(uri);
    return { ...read, uri };
  }

  /** Core resource reads require advertised capability, exact listed URI, and an allowed scheme; governance rechecks at sendRequest.
   * Keep app resources separate and represent binary blocks explicitly instead of dropping content or treating bytes as text. */
  async readDeclaredResource(uri: string): Promise<{
    blocks: Array<{ uri?: string; mimeType?: string; text?: string; omittedKind?: string }>;
    droppedBlocks: number;
    /** True when the block cap or the character budget clipped the read. */
    truncated: boolean;
  }> {
    if (!(await this.capabilityAdvertised("resources"))) {
      throw new Error("[mcp-client] server did not advertise resources");
    }
    const declared = this.state.resources?.find((resource) => resource.uri === uri);
    if (!declared) {
      throw new Error("[mcp-client] server did not declare this resource");
    }
    if (declared.hostFetchRefused) {
      throw new Error("[mcp-client] host does not fetch this resource scheme");
    }
    return this.readResourceUri(uri);
  }

  /** The `resources/read` round trip and its bounds, shared by both declared paths. Extracted so the block cap, the character budget and the blob placeholder have ONE implementation: a template read that carried its own copy would be the place a
   * bound silently stops applying, and this is the boundary where an unbounded server response is supposed to stop. The GATES stay with each caller, because they differ; one matches a listed URI, the other matches a listed template and expands it. */
  private async readResourceUri(uri: string): Promise<{
    blocks: Array<{ uri?: string; mimeType?: string; text?: string; omittedKind?: string }>;
    droppedBlocks: number;
    truncated: boolean;
  }> {
    const result = await this.sendRequest<McpResourcesReadResult>("resources/read", { uri });
    const returned = Array.isArray(result.contents) ? result.contents : [];
    const kept = returned.slice(0, MCP_RESOURCE_MAX_BLOCKS);
    // The character budget is spent HERE, at the boundary, not by a later renderer: an unbounded text block should never be carried across the
    // host in the first place. Spent across blocks rather than per block, so a server cannot multiply the budget by splitting one document into many.
    let charBudget = MCP_RESOURCE_MAX_CHARS;
    let truncated = returned.length > kept.length;
    const blocks = kept.map((content) => {
      const blockUri = usableResourceText(content.uri, MCP_RESOURCE_URI_MAX_CHARS);
      const mimeType = usableResourceText(content.mimeType, MCP_RESOURCE_NAME_MAX_CHARS);
      if (typeof content.text === "string") {
        const text = content.text.slice(0, Math.max(0, charBudget));
        if (text.length < content.text.length) truncated = true;
        charBudget -= text.length;
        return {
          ...(blockUri ? { uri: blockUri } : {}),
          ...(mimeType ? { mimeType } : {}),
          text,
        };
      }
      return {
        ...(blockUri ? { uri: blockUri } : {}),
        ...(mimeType ? { mimeType } : {}),
        omittedKind: typeof content.blob === "string" ? "binary" : "unknown",
      };
    });
    return { blocks, droppedBlocks: returned.length - kept.length, truncated };
  }

  /** Fetch one server-declared prompt (`prompts/get`). Prompts are a USER-controlled primitive: this runs only from an explicit user selection, never from the model. The request is gated by the same per-request
   * capability check as every other call (`prompts` must be both advertised and approved), and the prompt must be one the server actually declared at discovery; a name the host never saw is refused rather than forwarded. */
  async getPrompt(
    name: string,
    args: Record<string, string>,
  ): Promise<{
    description?: string;
    blocks: Array<{ role: string; type: string; text?: string }>;
    /** Message blocks the host refused to carry past its cap. */
    droppedBlocks: number;
  }> {
    if (!(await this.capabilityAdvertised("prompts"))) {
      throw new Error(`[mcp-client] server '${this.config.id}' did not advertise prompts`);
    }
    const declared = this.state.prompts?.some((prompt) => prompt.name === name);
    if (!declared) {
      throw new Error(`[mcp-client] server '${this.config.id}' did not declare prompt '${name}'`);
    }
    const result = await this.sendRequest<McpPromptGetResult>("prompts/get", {
      name,
      ...(Object.keys(args).length > 0 ? { arguments: args } : {}),
    });
    // Sliced BEFORE mapping: `renderMcpPrompt`'s block cap applies to the mapped array, so a server returning a huge `messages` array would already have paid for the allocation by then. The clip is reported EXPLICITLY
    // rather than left for the renderer to infer from the array length; inferring it made the count depend on this slice over-reading by exactly one, which is the kind of arithmetic a later simplification silently breaks.
    const returnedBlocks = Array.isArray(result.messages) ? result.messages : [];
    const messages = returnedBlocks.slice(0, MCP_PROMPT_MAX_BLOCKS);
    const droppedBlocks = returnedBlocks.length - messages.length;
    const blocks = messages.map((message) => ({
      role: typeof message.role === "string" ? message.role : "user",
      type: typeof message.content?.type === "string" ? message.content.type : "text",
      ...(typeof message.content?.text === "string" ? { text: message.content.text } : {}),
    }));
    return {
      ...(typeof result.description === "string" ? { description: result.description } : {}),
      blocks,
      droppedBlocks,
    };
  }

  /** Change the destinations of future tool updates after a registry replacement publishes. */
  setPublicationTargets(toolRegistry: ToolRegistry, governance = this.governance): void {
    this.toolRegistry = toolRegistry;
    this.governance = governance;
  }

  get isStdio(): boolean {
    return this.config.transport === "stdio";
  }

  /** The owner keeps the raw proof alive beyond any individual caller's deadline. */
  async disconnect(waitForExit = false): Promise<void> {
    this.startup?.abort();
    this.stopHealthCheck();
    this.rejectAllPending(t("be_mcpClient.serverDisconnected"));

    // ToolRegistry에서 도구 제거 + 디스커버리 산출물 정리
    this.clearDiscoveredSurfaces();

    delete this.state.connectedAt;
    this.state.status = "disconnected";
    try {
      await this.closeTransport(waitForExit);
    } catch (error) {
      this.state.status = "error";
      this.state.lastError = errorMessage(error);
      throw error;
    }

    this.state.lastError = undefined;
    log.info(`${this.config.id} disconnected`);
  }

  /** MCP 도구 호출; ToolExecutor에서 사용 */
  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolCallOutput> {
    if (this.state.status !== "connected" || !this.transport?.isAlive()) {
      throw new Error(`[mcp-client] ${t("be_mcpClient.serverNotConnected", { id: this.config.id })}`);
    }

    const approval = this.governance.getApproval(this.config.id);
    const timeoutMs = Math.min(
      approval?.connectionTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      MAX_REQUEST_TIMEOUT_MS,
    );

    try {
      // MRTR loop (§8): a `tools/call` may return `input_required` instead of a `complete` result; the client gathers responses for each
      // `inputRequest` and retries the SAME logical call with `inputResponses` + the echoed (opaque) `requestState`, bounded by MAX_MRTR_ROUNDS.
      let params: Record<string, unknown> = { name, arguments: args };
      let rounds = 0;
      // `x-mcp-header` mirroring (final spec, HTTP only): the server designated these argument values for
      // HTTP-header duty at discovery; the transport MUST carry them on the POST or a conformant server rejects with -32020.
      const annotations = this.paramHeaderAnnotations.get(name);
      let sendOpts: McpSendOptions | undefined =
        annotations !== undefined
          ? { extraHeaders: extractParamHeaders(annotations, args) }
          : undefined;
      let headerRetryDone = false;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        let result: McpToolCallResult;
        try {
          result = await this.sendRequest<McpToolCallResult>("tools/call", params, timeoutMs, sendOpts);
        } catch (err) {
          // Spec client behavior on HeaderMismatch when we mirrored `Mcp-Param-*` headers: the tool's inputSchema may have
          // changed; refresh `tools/list` (annotations re-validated), rebuild the mirrors, and retry ONCE. A second -32020 propagates.
          if (
            !headerRetryDone &&
            err instanceof McpRpcError &&
            err.code === RPC_HEADER_MISMATCH &&
            sendOpts?.extraHeaders !== undefined
          ) {
            headerRetryDone = true;
            await this.refreshTools();
            const refreshed = this.paramHeaderAnnotations.get(name);
            sendOpts =
              refreshed !== undefined
                ? { extraHeaders: extractParamHeaders(refreshed, args) }
                : undefined;
            continue;
          }
          throw err;
        }

        if (result.resultType === "input_required") {
          rounds += 1;
          if (rounds > MAX_MRTR_ROUNDS) {
            throw new Error(
              `[mcp-client] tool '${name}' on '${this.config.id}' exceeded ${MAX_MRTR_ROUNDS} input_required rounds (possible runaway server)`,
            );
          }
          params = await this.resolveInputRequired(name, args, result, signal);
          // The call may have ended while a person was asked: nothing is sent for a call that is over, whatever was answered.
          signal?.throwIfAborted();
          continue;
        }
        if (result.resultType === "task") {
          // Tasks extension (§8 `io.modelcontextprotocol/tasks`): a long-running tool returns a `CreateTaskResult` (Result & Task); poll to terminal.
          const completed = await awaitMcpTask(result, (method, params, budget) => this.sendRequest(method, params, budget), timeoutMs);
          return this.renderToolResult(completed as unknown as McpToolCallResult);
        }

        return this.renderToolResult(result);
      }
    } catch (err) {
      // Map the RC capability/version errors (§8) to clearer host messages.
      if (err instanceof McpRpcError && err.code === RPC_MISSING_REQUIRED_CLIENT_CAPABILITY) {
        throw new Error(
          `[mcp-client] '${this.config.id}' requires a client capability the host did not advertise for tool '${name}' (-32021): ${err.message}`,
        );
      }
      if (err instanceof McpRpcError && err.code === RPC_UNSUPPORTED_PROTOCOL_VERSION) {
        throw new Error(
          `[mcp-client] '${this.config.id}' does not support protocol ${MCP_PROTOCOL_VERSION} for tool '${name}' (-32022): ${err.message}`,
        );
      }
      const message = errorMessage(err);
      throw new Error(`[mcp-client] ${t("be_mcpClient.toolCallFailed", { id: this.config.id, name, message })}`);
    }
  }

  /** Resolve one MRTR `input_required` round (§8): gather a response for each `inputRequest` via the injected resolver, then build the retry params for the SAME logical call; `{ name,
   * arguments, inputResponses, requestState }` with `requestState` echoed verbatim (opaque). Fails closed (typed error) if no resolver is wired; the client never fabricates a response (No-Fallback). */
  private async resolveInputRequired(
    name: string,
    args: Record<string, unknown>,
    result: McpToolCallResult,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (!this.inputResolver) {
      throw new Error(
        `[mcp-client] tool '${name}' on '${this.config.id}' returned resultType="input_required" but no MRTR input resolver is wired (elicitation/sampling unavailable in this context)`,
      );
    }
    const inputResponses: Record<string, unknown> = {};
    for (const [id, request] of Object.entries(result.inputRequests ?? {})) {
      signal?.throwIfAborted();
      inputResponses[id] = await this.inputResolver(id, request, signal);
    }
    const retry: Record<string, unknown> = { name, arguments: args, inputResponses };
    // requestState is opaque and MUST be echoed verbatim when present (§8).
    if (result.requestState !== undefined) retry.requestState = result.requestState;
    return retry;
  }

  /** Render a `complete` CallToolResult to text (+ MCP Apps UI). Image blocks are lifted out undecoded (see `mcp-tool-content.ts`). Throws on isError. */
  private async renderToolResult(
    result: McpToolCallResult,
  ): Promise<McpToolCallOutput> {
    const content = result.content ?? [];
    if (result.isError) {
      throw new Error(renderMcpContent(content).text);
    }
    const { text, images } = renderMcpContent(content);
    // MCP Apps permission gate (§3.7): ignore `_meta.ui` unless the server's CURRENT advertisement
    // includes the ui extension. Security gate; fails closed on a stale-and-unrefreshable snapshot (§6a.2).
    const uiMeta = (await this.capabilityAdvertised("appsUi", { securityGate: true }))
      ? result._meta?.ui
      : undefined;
    let uiPayload: McpUiPayload | undefined;
    // Reject malformed UI metadata at extraction using the same URI predicate as reads; drop only the card, never the tool's text result.
    if (isMcpAppUiUri(uiMeta?.resourceUri)) {
      uiPayload = {
        serverId: this.config.id,
        resourceUri: uiMeta.resourceUri,
        slot: (uiMeta.slot as McpUiPayload["slot"]) ?? "chat",
        height: uiMeta.height,
        title: uiMeta.title,
      };
    } else if (uiMeta?.resourceUri) {
      log.warn(
        `${this.config.id} dropped a tool result's ui card: `
          + `resourceUri is not a usable ui:// resource`,
      );
    }
    return { text, ...(uiPayload ? { uiPayload } : {}), ...(images.length > 0 ? { images } : {}) };
  }

  /** 서버 상태 조회 */
  transportEndpoint(): string | undefined {
    return this.config.transport === "http" ? this.config.url : undefined;
  }

  getState(): McpServerState {
    // A server id quarantined by an unverified contained termination stays refused until restart; the row says so before
    // any reconnect attempt surfaces the refusal.
    const quarantined = quarantinedContainedMcpServers.has(this.config.id)
      || (this.windowsStdioKey !== undefined && isWindowsExtensionQuarantined(this.windowsStdioKey));
    return quarantined ? { ...this.state, containedQuarantined: true } : { ...this.state };
  }

  /** Enforce ui:// in main before app-resource requests; renderer checks and method-level governance cannot distinguish this path from core reads. */
  async readResource(uri: string): Promise<McpUiResourceRead> {
    if (!isMcpAppUiUri(uri)) {
      throw new Error("[mcp-client] the MCP-Apps read path serves ui:// resources only");
    }
    if (this.state.status !== "connected" || !this.transport?.isAlive()) {
      throw new Error(`[mcp-client] ${t("be_mcpClient.serverNotConnected", { id: this.config.id })}`);
    }

    interface McpResourceReadResult {
      contents: Array<{
        type?: string;
        text?: string;
        blob?: string;
        uri?: string;
        mimeType?: string;
        /** MCP Apps: the resource's own security metadata (csp / permissions). */
        _meta?: { ui?: McpUiResourceMeta };
      }>;
    }

    const result = await this.sendRequest<McpResourceReadResult>("resources/read", { uri });
    const textPart = result.contents.find((c) => c.text !== undefined);
    if (!textPart?.text) {
      throw new Error(`[mcp-client] ${t("be_mcpClient.resourceReadNoText", { uri })}`);
    }

    // §3.7 permission gate; same rule as tool `_meta.ui`: ignore the ui extension unless the server's CURRENT advertisement includes
    // it. Security gate; fails closed on a stale-and-unrefreshable snapshot, so an un-advertised server cannot open its own CSP (§6a.2).
    const meta = (await this.capabilityAdvertised("appsUi", { securityGate: true }))
      ? textPart._meta?.ui
      : undefined;

    return { html: textPart.text, csp: meta?.csp, permissions: meta?.permissions, hostCapabilities: meta?.["ai.agent-connector.ave/hostCapabilities"] };
  }

  /** The `listChanged` kinds the CURRENT snapshot advertises. */
  private advertisedListChangedFilter(): Record<string, boolean> {
    const capabilities = this.capabilitySnapshot?.discover.capabilities;
    const filter: Record<string, boolean> = {};
    if (capabilities?.tools?.listChanged) filter.toolsListChanged = true;
    if (capabilities?.prompts?.listChanged) filter.promptsListChanged = true;
    if (capabilities?.resources?.listChanged) filter.resourcesListChanged = true;
    return filter;
  }

  /** Open the ONE long-lived notification stream (§6a.3), opting into exactly the kinds the server advertises. The request is unbounded (no timers); its settle means the stream ended; re-open with
   * capped backoff while still connected. A `-32601` marks the server as not implementing listen (an advertisement without a channel): stop trying, snapshot-expiry refreshes still bound staleness. */
  private openListenStream(): void {
    if (this.mode !== "final" || this.listenUnsupported) return;
    const filter = this.advertisedListChangedFilter();
    if (Object.keys(filter).length === 0) return;
    void this.sendRequest("subscriptions/listen", { notifications: filter })
      .then(() => this.scheduleListenReopen())
      .catch((err: unknown) => {
        if (err instanceof McpRpcError && err.code === RPC_METHOD_NOT_FOUND) {
          this.listenUnsupported = true;
          log.warn(
            `${this.config.id} advertises listChanged but does not implement subscriptions/listen`,
          );
          return;
        }
        this.scheduleListenReopen();
      });
  }

  private scheduleListenReopen(): void {
    // Also bail when the transport is gone: teardown rejections settle the listen promise DURING
    // disconnect (at its close await), and a timer armed there would outlive the clear in clearDiscoveredSurfaces.
    if (this.state.status !== "connected" || !this.transport?.isAlive() || this.listenReopenTimer) {
      return;
    }
    const delay = this.listenBackoffMs;
    this.listenBackoffMs = Math.min(this.listenBackoffMs * 2, LISTEN_BACKOFF_MAX_MS);
    this.listenReopenTimer = setTimeout(() => {
      this.listenReopenTimer = null;
      if (this.state.status === "connected") this.openListenStream();
    }, delay);
    this.listenReopenTimer.unref?.();
  }

  /** The snapshot's effective TTL: the server's own `ttlMs`, clamped. */
  private snapshotTtlMs(): number {
    const raw = this.capabilitySnapshot?.discover.ttlMs;
    // Absent/malformed ttlMs (non-conformant server) → max clamp: no thrash, and the snapshot still refreshes daily rather than living forever.
    const ttl = typeof raw === "number" && Number.isFinite(raw) ? raw : SNAPSHOT_TTL_MAX_MS;
    return Math.min(Math.max(ttl, SNAPSHOT_TTL_MIN_MS), SNAPSHOT_TTL_MAX_MS);
  }

  private snapshotExpired(): boolean {
    if (!this.capabilitySnapshot) return true;
    return Date.now() - this.capabilitySnapshot.fetchedAt > this.snapshotTtlMs();
  }

  /** Ask the server what it offers. The snapshot (§6a.2) is the one authority every later "did the server advertise X" read
   * consults, including the §3.7 Apps `_meta.ui` honor gate. It expires per the server's own ttlMs. */
  private async discover(timeoutMs: number): Promise<McpDiscoverResult> {
    const discover = await this.sendRequest<McpDiscoverResult>("server/discover", {}, timeoutMs);
    assertHandshakeAnswer("server/discover", discover);
    this.capabilitySnapshot = { discover, fetchedAt: Date.now() };
    // Usage guidance is untrusted wire data: every downstream consumer sees only string | undefined.
    this.state.instructions = typeof discover.instructions === "string" ? discover.instructions : undefined;
    return discover;
  }

  /** Single-flight `server/discover` re-issue; concurrent reads share one. */
  private refreshCapabilitySnapshot(): Promise<void> {
    if (this.snapshotRefresh) return this.snapshotRefresh;
    this.snapshotRefresh = this.discover(HANDSHAKE_TIMEOUT_MS).then(() => undefined).finally(() => {
      this.snapshotRefresh = null;
    });
    return this.snapshotRefresh;
  }

  /** Whether the server currently advertises `kind` (§6a.2). On an expired snapshot this refreshes single-flight first. Refresh FAILURE splits by consumer: an availability read keeps serving the stale snapshot (a fetch hiccup must not disable
   * working surfaces); the Apps `_meta.ui` honor gate passes `securityGate` and fails CLOSED instead; it decides whether server-authored UI is honored, so a stale-and-unrefreshable claim is not good enough. Legacy servers never advertise these surfaces. */
  private async capabilityAdvertised(
    kind: "appsUi" | "prompts" | "resources" | "skills",
    opts?: { securityGate?: boolean },
  ): Promise<boolean> {
    if (this.mode === "legacy") return false;
    if (this.snapshotExpired()) {
      try {
        await this.refreshCapabilitySnapshot();
      } catch (err) {
        if (opts?.securityGate) {
          log.warn(
            `${this.config.id} capability snapshot refresh failed — failing the capability gate closed: %s`,
            err,
          );
          return false;
        }
        log.warn(`${this.config.id} capability snapshot refresh failed — serving stale: %s`, err);
      }
    }
    const capabilities = this.capabilitySnapshot?.discover.capabilities;
    if (!capabilities) return false;
    switch (kind) {
      case "skills": {
        const extension = capabilities.extensions?.[MCP_SKILLS_EXTENSION];
        return capabilities.resources !== undefined && extension !== null
          && typeof extension === "object" && !Array.isArray(extension);
      }
      case "appsUi":
        return capabilities.extensions?.[MCP_APPS_UI_EXTENSION] !== undefined;
      case "prompts":
        return capabilities.prompts !== undefined;
      case "resources":
        // The CORE `resources` capability, not the MCP-Apps `ui://` extension; different surfaces with different containment rules.
        return capabilities.resources !== undefined;
    }
  }

  /** `x-mcp-header` conformance (final spec, Streamable HTTP only): validate each discovered tool's annotations, keep the valid annotation sets for per-call header mirroring, and EXCLUDE a tool whose annotations
   * violate any constraint; the spec's required failure isolation (one malformed tool must not block the rest). Non-HTTP transports MAY ignore the extension; we do, and legacy-era servers predate it entirely. */
  private applyParamHeaderConformance(tools: McpToolSchema[]): McpToolSchema[] {
    this.paramHeaderAnnotations.clear();
    if (this.transport?.kind !== "http" || this.mode !== "final") return tools;
    const kept: McpToolSchema[] = [];
    for (const tool of tools) {
      const outcome = collectParamHeaderAnnotations(tool.inputSchema);
      if (outcome.reason !== undefined) {
        log.warn(
          `${this.config.id} tool '${tool.name}' rejected (x-mcp-header): ${outcome.reason}`,
        );
        continue;
      }
      if (outcome.annotations.length > 0) {
        this.paramHeaderAnnotations.set(tool.name, outcome.annotations);
      }
      kept.push(tool);
    }
    return kept;
  }

  /** The host's per-request client capabilities (RC `_meta`). This slice advertises a fixed sound default; the
   * `mrtr-input-loop`/`governance-per-request` milestones derive it from the active turn's consent state + #811 policy (design §3.6). `elicitation` declares the host CAN gather approvals. */
  private clientCapabilities(): McpClientCapabilities {
    // Per-request when a provider is wired (the active turn decides); otherwise a fixed sound default. `withRequestMeta` calls this on every request.
    const capabilities = this.capabilityProvider?.() ?? { elicitation: { form: {}, url: {} } };
    return {
      ...capabilities,
      extensions: {
        ...capabilities.extensions,
        [MCP_TASKS_EXTENSION]: {},
        [MCP_APPS_UI_EXTENSION]: { mimeTypes: ["text/html;profile=mcp-app"] },
      },
    };
  }

  /** Stamp the three required RC reserved `_meta` keys (protocolVersion, clientInfo, clientCapabilities) onto a request's params. In the
   * dual-era "legacy" mode the params are returned unchanged (a pre-RC external server uses the old handshake and does not expect the RC `_meta`). */
  private withRequestMeta(params: Record<string, unknown>): Record<string, unknown> {
    if (this.mode === "legacy") return params;
    const existingMeta =
      params._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
        ? (params._meta as Record<string, unknown>)
        : {};
    return {
      ...params,
      _meta: {
        ...existingMeta,
        [META_PROTOCOL_VERSION]: MCP_PROTOCOL_VERSION,
        [META_CLIENT_INFO]: CLIENT_INFO,
        [META_CLIENT_CAPABILITIES]: this.clientCapabilities(),
      },
    };
  }

  private sendRequest<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
    sendOpts?: McpSendOptions,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const transport = this.transport;
      if (!transport || !transport.isAlive()) {
        reject(new Error(`[mcp-client] ${t("be_mcpClient.transportNotActive")}`));
        return;
      }

      // Per-request capability gate (milestone `governance-per-request`): every request is checked against the capability it exercises, not just a
      // connect-time whitelist. Discovery/control methods pass; a tools/resources/ prompts request on a server not approved for that capability is denied.
      const capabilityCheck = this.governance.validateRequestCapability(this.config.id, method, params);
      if (!capabilityCheck.valid) {
        reject(new Error(`[mcp-client] ${capabilityCheck.reason}`));
        return;
      }

      const maxConcurrentRequests = this.governance.getApproval(this.config.id)?.maxConcurrentRequests;
      if (
        typeof maxConcurrentRequests === "number"
        && maxConcurrentRequests > 0
        && this.pendingRequests.size >= maxConcurrentRequests
      ) {
        reject(
          new Error(
            `[mcp-client] ${t("be_mcpClient.concurrentRequestLimitExceeded", { max: String(maxConcurrentRequests), method })}`,
          ),
        );
        return;
      }

      const id = this.nextRequestId++;
      const timeout = Math.min(timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, MAX_REQUEST_TIMEOUT_MS);

      // `subscriptions/listen` is the one deliberately-UNBOUNDED request (§6a.3): its "response" only arrives
      // when the notification stream ends, so it carries no timers and its transport stream is non-fatal on drop.
      const unbounded = method === "subscriptions/listen";
      const timer = unbounded
        ? null
        : setTimeout(() => {
            this.pendingRequests.delete(id);
            reject(
              new McpRequestTimeoutError(
                `[mcp-client] ${t("be_mcpClient.requestTimeout", { timeout: String(timeout), method })}`,
              ),
            );
          }, timeout);

      this.pendingRequests.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        timeoutMs: timeout,
        deadlineMs: Date.now() + timeout,
        method,
      });

      // Race condition 대응: 이미 버퍼에 응답이 도착해 있으면 즉시 처리
      const buffered = this.bufferedResponses.get(id);
      if (buffered) {
        this.bufferedResponses.delete(id);
        this.handleResponse(buffered);
        return;
      }

      const request: JsonRpcRequest = { jsonrpc: "2.0", id, method, params: this.withRequestMeta(params) };
      const effectiveSendOpts: McpSendOptions | undefined = unbounded
        ? { ...sendOpts, nonFatalStream: true }
        : sendOpts;
      transport.send(request, effectiveSendOpts).catch((err: Error) => {
        // send 실패 → pending 정리 후 reject
        const pending = this.pendingRequests.get(id);
        if (!pending) return;
        this.pendingRequests.delete(id);
        if (pending.timer) clearTimeout(pending.timer);
        pending.reject(err);
      });
    });
  }

  private async sendNotification(method: string, params: Record<string, unknown>): Promise<void> {
    const transport = this.transport;
    if (!transport || !transport.isAlive()) return;
    const notification: JsonRpcNotification = { jsonrpc: "2.0", method, params };
    try {
      await transport.send(notification);
    } catch {
      // notification failure is non-fatal per spec
    }
  }

  private handleResponse(response: JsonRpcResponse): void {
    if (response.id === undefined || response.id === null) {
      // Id-less inbound = a server NOTIFICATION (stdio push / SSE request-scoped event). These were previously dropped
      // wholesale, which made every advertised `listChanged` capability and every `notifications/progress` unobservable.
      if (typeof response.method === "string") {
        this.handleNotification(response.method, response.params);
      }
      return;
    }
    if (typeof response.method === "string") {
      this.answerServerRequest(response.id, response.method);
      return;
    }

    const pending = this.pendingRequests.get(response.id);
    if (!pending) {
      // Race condition: 응답이 pendingRequests 등록 전에 도착한 경우 큐에 보관 (서버가 두 응답을 한 chunk로 보낼 때 발생)
      this.bufferBufferedResponse(response);
      return;
    }

    this.pendingRequests.delete(response.id);
    if (pending.timer) clearTimeout(pending.timer);

    if (response.error) {
      pending.reject(
        new McpRpcError(
          response.error.code,
          `${t("be_mcpClient.jsonRpcError", { code: String(response.error.code), message: response.error.message })}`,
          response.error.data,
        ),
      );
    } else {
      pending.resolve(response.result);
    }
  }

  /** A server's own request; its id is unrelated to this client's ids. Only older servers may send one, and Ave offers them nothing but `ping`. */
  private answerServerRequest(id: JsonRpcResponse["id"], method: string): void {
    if (this.mode !== "legacy") {
      log.debug(`${this.config.id} ignored server request '${method}'`);
      return;
    }
    const reply: JsonRpcResponse = method === "ping" ? { jsonrpc: "2.0", id, result: {} }
      : { jsonrpc: "2.0", id, error: { code: RPC_METHOD_NOT_FOUND, message: `Method not found: ${method}` } };
    this.transport?.send(reply).catch((err: unknown) => log.debug(`${this.config.id} reply to '${method}' failed: %s`, err));
  }

  /** Server-notification dispatch. Only notifications with a live meaning here are acted on; the rest are
   * logged at debug so a dropped kind is diagnosable (the previous behavior was a silent wholesale drop). */
  private handleNotification(method: string, _params?: Record<string, unknown>): void {
    switch (method) {
      case "notifications/progress":
        // A progress tick is proof of life for whatever is pending. The SSE chunk path already resets per-request activity timers for HTTP; this covers stdio, where nothing else does.
        this.resetPendingTimers();
        return;
      case "notifications/tools/list_changed":
        this.scheduleToolsRefresh();
        return;
      case "notifications/subscriptions/acknowledged":
        // The server accepted the listen filter; the stream is live; reset the re-open backoff so a later drop recovers quickly.
        this.listenBackoffMs = LISTEN_BACKOFF_START_MS;
        return;
      case "notifications/prompts/list_changed":
        void this.discoverPrompts().catch((err) => {
          log.warn(`${this.config.id} prompts refresh after list_changed failed: %s`, err);
        });
        return;
      case "notifications/resources/list_changed":
        void this.discoverResources()
          .then(() => this.discoverResourceTemplates())
          .catch((err) => {
            log.warn(`${this.config.id} resources refresh after list_changed failed: %s`, err);
          });
        return;
      default:
        log.debug(`${this.config.id} unhandled server notification '${method}'`);
    }
  }

  /** Debounced `tools/list` re-fetch after `notifications/tools/list_changed`. Debounce absorbs notification bursts; the guard keeps one refresh
   * in flight. A refresh failure keeps the PREVIOUS registration (the notification is advisory; a fetch hiccup must not tear down working tools). */
  private scheduleToolsRefresh(): void {
    if (this.toolsRefreshTimer) return;
    this.toolsRefreshTimer = setTimeout(() => {
      this.toolsRefreshTimer = null;
      if (this.toolsRefreshRunning) {
        // A burst landed during a running refresh; go again after it.
        this.scheduleToolsRefresh();
        return;
      }
      this.toolsRefreshRunning = true;
      void this.refreshTools()
        .catch((err) => {
          log.warn(`${this.config.id} tools refresh after list_changed failed: %s`, err);
        })
        .finally(() => {
          this.toolsRefreshRunning = false;
        });
    }, TOOLS_REFRESH_DEBOUNCE_MS);
    this.toolsRefreshTimer.unref?.();
  }

  /** Read every page. An empty list is an answer; a result without a `tools` array is not. */
  private async listTools(): Promise<McpToolSchema[]> {
    const tools = new Map<string, McpToolSchema>();
    const cursors = new Set<string>();
    const maxTools = this.governance.getApproval(this.config.id)?.maxTools ?? Infinity;
    let cursor: string | undefined;
    do {
      const result = await this.sendRequest<Partial<McpToolsListResult> | null>("tools/list", cursor ? { cursor } : {}, HANDSHAKE_TIMEOUT_MS);
      if (!Array.isArray(result?.tools)) throw new McpInvalidAnswerError("tools/list");
      for (const tool of result.tools) if (!tools.has(tool.name)) tools.set(tool.name, tool);
      cursor = typeof result.nextCursor === "string" && !cursors.has(result.nextCursor) ? result.nextCursor : undefined;
      if (cursor) cursors.add(cursor);
      // Over the tool limit, the registration check refuses the list; more pages would not change that.
    } while (cursor && tools.size <= maxTools && cursors.size < MCP_TOOL_LIST_MAX_PAGES);
    if (cursor && tools.size <= maxTools) throw new Error(t("be_mcpClient.toolPageLimit", { max: String(MCP_TOOL_LIST_MAX_PAGES) }));
    return this.applyParamHeaderConformance([...tools.values()]);
  }

  private async refreshTools(): Promise<void> {
    if (this.state.status !== "connected") return;
    const tools = await this.listTools();

    // Validate against the registry MINUS this server's own registrations; otherwise the refresh would collide with itself on every unchanged name.
    const ownNames = new Set(this.state.registeredTools);
    const existingToolNames = new Set(
      this.toolRegistry
        .listAll()
        .map((tool) => tool.name)
        .filter((name) => !ownNames.has(name)),
    );
    const validation = this.governance.validateToolRegistration(
      this.config.id,
      tools,
      existingToolNames,
    );
    if (!validation.valid) {
      throw new Error(
        `[mcp-client] ${t("be_mcpClient.toolRegistrationValidationFailed", { layer: String(validation.layer), reason: validation.reason })}`,
      );
    }

    // Swap: registerTools rolls its own batch back on a partial failure, so the worst post-validation outcome is an empty (never half-updated) set.
    this.toolRegistry.unregisterByMcp(this.config.id);
    this.state.registeredTools = [];
    this.registerTools(tools);
    log.info(`${this.config.id} tools refreshed: ${this.state.registeredTools.length} registered`);
  }

  /** Drop everything discovery produced. Called by BOTH teardown paths, because a catalogue that outlives its connection is worse than an empty one: every consumer keeps offering
   * names and URIs whose call can only fail, and the failure surfaces far from the cause. `handleTransportClose` used to clear the tools and leave prompts and resources behind. */
  private clearDiscoveredSurfaces(): void {
    this.skills.clear();
    if (this.toolsRefreshTimer) {
      clearTimeout(this.toolsRefreshTimer);
      this.toolsRefreshTimer = null;
    }
    // The capability snapshot describes THIS connection's server; a torn-down connection has no advertisement (reconnect re-discovers).
    this.capabilitySnapshot = null;
    if (this.listenReopenTimer) {
      clearTimeout(this.listenReopenTimer);
      this.listenReopenTimer = null;
    }
    this.listenBackoffMs = LISTEN_BACKOFF_START_MS;
    this.listenUnsupported = false;
    this.toolRegistry.unregisterByMcp(this.config.id);
    this.state.registeredTools = [];
    this.state.prompts = undefined;
    this.state.resources = undefined;
    this.state.resourceTemplates = undefined;
    this.state.instructions = undefined;
  }

  private handleTransportClose(reason: string): void {
    if (this.state.status === "disconnected") return; // normal shutdown

    delete this.state.connectedAt;
    this.state.status = "error";
    this.state.lastError = reason;
    this.startup?.abort(new Error(reason));
    this.rejectAllPending(reason);
    this.clearDiscoveredSurfaces();
    this.stopHealthCheck();
    this.lifecycle?.onClose?.();
  }

  private async closeTransport(waitForExit: boolean): Promise<void> {
    const transport = this.transport;
    this.transport = null;
    // Retries, failed startup and handoff observe the same terminal result, including lost proof.
    if (transport?.kind === "stdio") {
      // Cancellation may race an asynchronous acquisition. Its result still belongs to this incarnation.
      this.retirement = this.opening
        ? this.opening.then(() => transport.close(true), () => transport.close(true))
        : transport.close(true);
    }
    try {
      if (this.retirement) await this.retirement;
      else await transport?.close(waitForExit);
    } catch (error) {
      if (waitForExit) {
        if (!this.retirement) this.transport ??= transport;
        throw error;
      }
    }
  }

  private rejectAllPending(reason: string): void {
    for (const [, pending] of this.pendingRequests) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(`[mcp-client] ${reason}`));
    }
    this.pendingRequests.clear();
    this.bufferedResponses.clear();
  }

  private bufferBufferedResponse(response: JsonRpcResponse): void {
    if (this.bufferedResponses.has(response.id)) {
      this.bufferedResponses.delete(response.id);
    }
    this.bufferedResponses.set(response.id, response);
    while (this.bufferedResponses.size > MAX_BUFFERED_RESPONSES) {
      const oldest = this.bufferedResponses.keys().next().value;
      if (oldest === undefined) break;
      this.bufferedResponses.delete(oldest);
    }
  }

  /** Reset per-request timeout timers. Called by streaming transports on each incoming chunk so that long-running SSE responses (e.g., a streaming `tools/call`) aren't killed by the standard timeout while data is still flowing. The new window is clamped by the
   * request's absolute deadline (set at creation); a hostile server cannot trickle one byte every (timeoutMs - 1) ms to extend the request beyond `MAX_REQUEST_TIMEOUT_MS`. When the deadline has already passed at chunk arrival, the request is rejected immediately. */
  private resetPendingTimers(): void {
    const now = Date.now();
    for (const [id, pending] of this.pendingRequests) {
      // The unbounded listen request has no timers to reset; by design it outlives every window.
      if (pending.timer === null) continue;
      clearTimeout(pending.timer);
      const method = pending.method;
      const timeoutMs = pending.timeoutMs;
      const remaining = pending.deadlineMs - now;
      if (remaining <= 0) {
        this.pendingRequests.delete(id);
        pending.reject(
          new Error(`[mcp-client] ${t("be_mcpClient.requestAbsoluteTimeout", { timeout: String(timeoutMs), method })}`),
        );
        continue;
      }
      const effectiveWindowMs = Math.min(timeoutMs, remaining);
      const newTimer = setTimeout(() => {
        this.pendingRequests.delete(id);
        pending.reject(
          new McpRequestTimeoutError(`[mcp-client] ${t("be_mcpClient.requestTimeout", { timeout: String(timeoutMs), method })}`),
        );
      }, effectiveWindowMs);
      pending.timer = newTimer;
    }
  }

  private registerTools(tools: McpToolSchema[]): void {
    const serverId = this.config.id;
    const newlyRegistered: string[] = [];

    try {
      for (const tool of tools) {
        const namespacedName = this.governance.applyToolNamespace(serverId, tool.name);
        this.toolRegistry.register(
          mcpToolToTool(serverId, namespacedName, tool, (toolName, args, signal) => this.callTool(toolName, args, signal),
            this.stdioAccess?.access !== undefined),
        );
        this.state.registeredTools.push(namespacedName);
        newlyRegistered.push(namespacedName);
      }
    } catch (err) {
      this.toolRegistry.unregisterByMcp(serverId);
      this.state.registeredTools = this.state.registeredTools.filter(
        (toolName) => !newlyRegistered.includes(toolName),
      );
      throw err;
    }
  }

  private startHealthCheck(): void {
    if (this.healthTimer) return;
    this.healthTimer = setInterval(() => {
      this.checkHealth();
    }, HEALTH_CHECK_INTERVAL_MS);
  }

  private stopHealthCheck(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  private checkHealth(): void {
    const transport = this.transport;
    if (!transport || !transport.isAlive()) {
      log.warn(`${this.config.id} health check failed: transport inactive`);
      this.handleTransportClose(t("be_mcpClient.healthCheckTransportInactive"));
      return;
    }

    // No active probe on ANY transport. `ping` was removed from the protocol in the final `2026-07-28` revision, and it was already redundant here:
    // stdio detects death via the child `exit` event, http via `send()` failure / SSE-stream termination. The `isAlive()` check above is the whole check.
  }
}

/** Servers whose contained incarnation could not be confirmed stopped. Each keeps its leases, and its reconnect is refused
 * until the host restarts (a row-6 disclosure item). Keyed by server id: a replacement would share its roots. */
const quarantinedContainedMcpServers = new Set<string>();
/** The pending termination of each server's last contained incarnation; a replacement starts only after it settles. */
const terminatingContainedMcpServers = new Map<string, Promise<void>>();
const MAX_STARTUP_STDERR_BYTES = 256 * 1024;

function assertContainedNotQuarantined(id: string): void {
  if (quarantinedContainedMcpServers.has(id)) throw new MxcHolderQuarantinedError(`mcp:${id}`);
}

class StdioTransport implements McpTransport {
  readonly kind = "stdio" as const;
  /** The contained incarnation (`spawnMxcBundledHolder`) when the extension container backend is selected. */
  private native: MxcBundledHolder | WindowsExtensionJobHolder | null = null;
  private nativeEnded = false;
  private release?: Promise<void>;
  private lostProof?: Error;
  private process: ChildProcess | null = null;
  private stdoutParts: Buffer[] = [];
  private stdoutBytes = 0;
  private messageHandler: ((msg: JsonRpcResponse) => void) | null = null;
  private closeHandler: ((reason: string) => void) | null = null;
  private closedExternally = false;
  /** Error output of a gated start until the server's first answer. The gate writes there why it could not start the program. */
  private launchOutput: string | undefined;
  // A credential can span writes. Never shorten or log a fragment of startup stderr before redaction.
  private startupStderr: Buffer[] | undefined = [];
  private startupStderrBytes = 0;
  private drainingStartupLog = false;
  private wrappedOwner: McpWrappedOwner | null = null;
  /** Streams carrying MCP requests and responses. */
  private processStdin: Writable | null = null;
  private processStdout: Readable | null = null;

  constructor(
    private readonly config: McpStdioServerConfig,
    private readonly attempt: WindowsExtensionAttempt,
    private readonly admitStart?: AveHomeAuthorityEffect,
    private readonly startSignal?: AbortSignal,
    private readonly assertWindowsLaunchAllowed?: () => void,
    private readonly windowsProject?: WindowsExtensionProject | null,
    private readonly marketplacePackage?: VerifiedMcpPackage,
    private readonly localWindowsEvidence?: WindowsExtensionLocalEvidence,
    private readonly hostChoice?: { owner: () => boolean; image: string },
    private readonly stdioAccess?: { access?: McpStdioAccess; ownerApprovedMcp: boolean; folders?: InstalledMcpFolders; hostStartShown?: boolean },
  ) {}
  onMessage(handler: (msg: JsonRpcResponse) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandler = handler;
  }

  async open(): Promise<void> {
    try {
      const pending = terminatingContainedMcpServers.get(this.config.id);
      if (pending) await waitForMcpExit(pending);
      assertContainedNotQuarantined(this.config.id);
      await this.openRoute();
    } catch (error) {
      if (error instanceof MxcProcessCleanupError) {
        this.lostProof = new Error("mcp-stop-unverified: Startup cleanup is unverified. Restart Ave.", { cause: error });
      }
      throw error;
    } finally {
      this.attempt.abandon();
    }
  }
  private async openRoute(): Promise<void> {
    if (!this.config.command) {
      throw new Error(`[mcp-client] ${t("be_mcpClient.stdioCommandRequired")}`);
    }
    // Every route below decides confinement from the boot gate's outcome; before the gate runs, a requested
    // confinement still reads as off, so spawning now would run the server unconfined. Fail closed.
    if (isSandboxGateUndecidedAtBoot()) {
      throw new Error(
        `[mcp-client] stdio MCP server '${this.config.id}' cannot start before the OS sandbox gate has decided this boot's confinement`,
      );
    }
    const spawnCommand = this.resolveSpawnCommand();
    if (isRelativeHostProgram(spawnCommand.command)) {
      throw new Error(`${MCP_COMMAND_RELATIVE_PATH}: ${HOST_PROGRAM_PATH_GUIDANCE}`);
    }
    const holderEnv = this.launchVariables();
    const baseEnv = this.overlayEnvironment({
      PATH: process.env.PATH,
      HOME: process.env.HOME ?? process.env.USERPROFILE,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      LANG: process.env.LANG,
      LC_CTYPE: process.env.LC_CTYPE,
    }, holderEnv);
    const cwd = this.config.cwd ?? this.config.sandboxRoot;
    if (this.config.sandboxEnabled !== undefined) {
      this.assertLaunchCurrent();
      if (this.config.sandboxEnabled) {
        const holder = await this.prepareContained(spawnCommand, this.safeLaunchEnvironment(holderEnv), holderEnv, {});
        this.attachContained(holder);
        return;
      }
      return this.openOrdinary(spawnCommand, baseEnv, false);
    }
    const identity = mcpStdioStartIdentity(this.config);
    const startKey = mcpStdioStartKey(this.config.id);
    return startWindowsExtension(cwd === undefined || this.windowsProject === null ? undefined : {
      kind: "mcp-stdio", componentId: this.config.id, attempt: this.attempt, waitingKey: startKey,
      ...(this.startSignal ? { signal: this.startSignal } : {}),
      ...(this.assertWindowsLaunchAllowed ? { assertDenyRules: this.assertWindowsLaunchAllowed } : {}),
      assertCurrent: () => {
        if (this.closedExternally) throw new Error("MCP transport is closing");
        this.startSignal?.throwIfAborted();
        this.assertLaunchCurrent();
      },
    }, {
      mxcSelected: isMxcExtensionBackendSelected,
      ordinary: deferred => this.openOrdinary(spawnCommand, baseEnv, deferred),
      managed: async start => {
        const result = await start({
          mxc: admission => {
            const variables = this.launchVariables();
            return this.prepareContained(this.resolveSpawnCommand(), this.safeLaunchEnvironment(variables), variables, admission);
          },
          readDefinition: () => {
            if (cwd === undefined) throw new Error("Windows stdio MCP start requires a working directory");
            const command = this.config.command;
            if (!command) throw new Error("Windows stdio MCP command is missing");
            const current = this.resolveSpawnCommand();
            const currentVariables = this.launchVariables();
            assertConfiguredLauncherEnvironment(currentVariables);
            const currentEnvironment = this.safeLaunchEnvironment(currentVariables);
            return {
              source: this.config.bundledPayloadRoot ?? this.config.marketplacePayloadRoot ?? "user",
              generation: this.marketplacePackage ? JSON.stringify([identity, this.marketplacePackage.digest]) : identity,
              ...(this.marketplacePackage ? { packageHash: this.marketplacePackage.digest, assertPackageCurrent: this.marketplacePackage.assertCurrent } : {}),
              command: resolveHostProgram(current.command, currentEnvironment), commandDefinition: command,
              ...(this.localWindowsEvidence ? {
                ...this.localWindowsEvidence,
                generation: JSON.stringify([identity, this.localWindowsEvidence.generation]),
              } : {}),
              args: current.args, cwd: this.config.cwd ?? this.config.sandboxRoot ?? cwd, environment: currentEnvironment,
              ...(this.windowsProject ? { project: this.windowsProject } : {}),
            };
          },
        });
        this.attachContained(result.route === "mxc" ? result.process : windowsExtensionJobHolder(result.process));
      },
    });
  }

  private get isPortable(): boolean {
    return this.config.bundledPayloadRoot !== undefined && this.config.pluginDataDir !== undefined;
  }

  private resolveSpawnCommand(): StdioSpawnCommand {
    const { command, args = [] } = this.config;
    // Portable commands are one token. Only the exact bare launcher uses the packaged adapter.
    if (this.isPortable && command !== "uvx") return { command, args };
    return resolveStdioSpawnCommand(command, args);
  }

  private overlayEnvironment<T extends string | undefined>(
    base: Record<string, T>, extra: Record<string, T>,
  ): Record<string, T> {
    const env = { ...base, ...extra };
    if (!this.isPortable || process.platform !== "win32") return env;
    return Object.fromEntries([...Object.entries(base), ...Object.entries(extra)]
      .map(([name, value]) => [name.toUpperCase(), value]));
  }

  private launchVariables(): Record<string, string> {
    const configured = {
      ...(process.env.NODE_ENV !== undefined ? { NODE_ENV: process.env.NODE_ENV } : {}),
      ...this.config.env,
    };
    const { apiKey, apiKeyEnv } = this.config;
    return this.overlayEnvironment(configured, apiKey && apiKeyEnv ? { [apiKeyEnv]: apiKey } : {});
  }

  private safeLaunchEnvironment(variables: Record<string, string>): Record<string, string> {
    return this.overlayEnvironment(buildSafeChildEnv(), variables);
  }

  private readonly assertLaunchCurrent = (): void => {
    this.admitStart?.();
    this.stdioAccess?.access?.assertCurrent();
    this.startSignal?.throwIfAborted();
    if (this.closedExternally || isSandboxGateUndecidedAtBoot()) throw new Error("MCP start retired");
    this.assertWindowsLaunchAllowed?.();
    if (this.config.sandboxEnabled === undefined) return;
    if (!this.config.sandboxEnabled) {
      requireLocalOwner(this.hostChoice?.owner);
      assertHostRouteAllowed();
      assertAveHomePrivacyForConfinement();
      assertWindowsExtensionStartIntegrity("ordinary-host");
    } else if (stdioRoute(true, true) !== "contained") {
      throw new Error("mcp-policy-refused: Requested MCP route is unavailable");
    }
  };

  /** The entered proxy for an unconfined server, `npx` and `uvx` included. Proxy variables in the server's own settings win; a confined server has its own relay. */
  private async withProxy(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
    if (Object.keys(env).some((name) => /^(https?|all)_proxy$/iu.test(name))) return env;
    const door = await proxyDoorEnvironment();
    // Node's own `fetch` reads the variables only when asked to.
    if (!door) return env;
    // Windows keeps one spelling of a name, and not always the server's own.
    const own = new Set(Object.keys(env).map((name) => name.toLowerCase()));
    const added = Object.entries({ NODE_USE_ENV_PROXY: "1", ...door }).filter(([name]) => !own.has(name.toLowerCase()));
    return { ...Object.fromEntries(added), ...env };
  }

  private async openOrdinary(
    spawnCommand: { command: string; args: string[] },
    baseEnv: NodeJS.ProcessEnv,
    retry: boolean,
  ): Promise<void> {
    if (retry) {
      throw new MxcProcessContractError("Windows MCP admission requires the managed entry");
    }
    // One crossing for this server start: it takes the consent waiting for it, if any, and spends it.
    const startKey = mcpStdioStartKey(this.config.id);
    const identity = mcpStdioStartIdentity(this.config);
    const start = this.config.sandboxEnabled === false ? undefined
      : { key: startKey, identity, authority: takeExtensionStartGrant(startKey)
        ?? (this.stdioAccess?.hostStartShown ? grantInstalledStart({ key: startKey, identity }, probeExtensionStart()) : undefined) };
    if (start) assertExtensionStartAllowed({ start: { ...start, spend: false } });

    const environment = await this.withProxy(baseEnv);
    assertManagedChildProcessAdmissionOpen(`mcp:${this.config.id}`);
    // A user-configured bare name resolves on PATH only, never in the server or host cwd.
    const launch = resolveHostLaunch(spawnCommand, baseEnv);
    const { command: executable, args, script } = launch;
    if (process.platform === "win32" && isWindowsBatchFile(executable)) throw batchFileRefusal(spawnCommand.command);
    const closedFiles = await extensionFileDenies();
    const assertHostCreate = () => {
      this.assertLaunchCurrent();
      assertManagedChildProcessAdmissionOpen(`mcp:${this.config.id}`);
      if (this.hostChoice?.image !== reviewedHostImage(this.config, launch).identity) {
        throw new Error("mcp-trust-stale: Server executable changed");
      }
      assertExtensionFoldersOpen(closedFiles, [executable, script, this.config.cwd ?? this.config.sandboxRoot].filter(path => path !== undefined));
    };
    const jobInput = () => ({
      attempt: this.attempt, args,
      environment: Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      signal: this.startSignal ?? new AbortController().signal,
    });
    if (!start && process.platform === "win32") {
      const cwd = this.config.cwd ?? this.config.sandboxRoot;
      if (!cwd) throw new Error("MCP host start requires a working directory");
      this.attempt.enterHost();
      this.attempt.assertPrepare("host", true);
      assertHostCreate();
      const job = await startWindowsExtensionJob({
        ...jobInput(), cwd, image: executable,
        beforeCreate: () => this.attempt.handoff("host"), assertCreate: assertHostCreate,
      });
      this.attachContained(windowsExtensionJobHolder(job));
      return;
    }
    this.attempt.assertPrepare("legacy", true);
    if (this.attempt.needsHandoff("legacy")) {
      this.admitStart?.();
      await this.attempt.handoff("legacy");
      if (this.closedExternally) throw new Error("MCP transport is closing");
      this.startSignal?.throwIfAborted();
      assertManagedChildProcessAdmissionOpen(`mcp:${this.config.id}`);
    }
    const assertCreate = () => {
      if (!start) return assertHostCreate();
      this.assertLaunchCurrent();
      assertExtensionStartAllowed({ start: { ...start, spend: true } });
    };
    const image = process.platform === "win32" ? findWindowsImage(executable) : undefined;
    const cwd = resolve(this.config.cwd ?? ".");
    // Without a startable file and folder, the plain start below runs the app execution alias or gives the reason.
    if (image !== undefined && statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      // Killing a launcher such as npx or uv leaves the server it started. The job ends them together.
      this.assertLaunchCurrent();
      let refusal: { error: unknown } | undefined;
      const job = await startWindowsExtensionJob({
        ...jobInput(), cwd, image, route: "legacy",
        assertCreate: () => {
          try { assertCreate(); } catch (error) { refusal = { error }; throw error; }
        },
      }).catch((error: unknown) => { throw refusal ? refusal.error : error; });
      this.attachContained(windowsExtensionJobHolder(job));
      return;
    }
    // Killing a launcher such as npx or uv leaves the server it started. Their own process group ends them together.
    const processGroup = process.platform !== "win32";
    // The gate's watcher also ends that group when Ave is killed. It cannot hand on every variable name a config may set.
    const gated = processGroup && launchGateKeepsEnvironment(environment);
    const label = `mcp:${this.config.id}`;
    const options: SpawnOptions = {
      stdio: ["pipe", "pipe", "pipe"],
      detached: processGroup,
      // Windows: 콘솔 창 생성 방지 (창이 뜨면 stdout 파이프 동작이 달라짐)
      windowsHide: true,
      env: environment,
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
    };
    let released: Promise<ChildProcess> | undefined;
    try {
      this.process = this.attempt.createChild("legacy", () => {
        assertCreate();
        if (!gated) return spawn(executable, args, options);
        let launched: ChildProcess | undefined;
        released = spawnGatedManagedProcess(executable, args, options,
          { label, onSpawn: (child) => { launched = child; }, assertStillValid: () => this.assertLaunchCurrent() });
        released.catch(() => undefined);
        if (!launched) throw new Error("MCP server launch gate did not start");
        return launched;
      });
    } catch (error) {
      // The gate's own refusal says why there is no process.
      await released;
      throw error;
    }

    this.launchOutput = gated ? "" : undefined;
    if (!gated) trackManagedChildProcess(this.process, { label, killProcessGroup: processGroup });
    this.processStdin = this.process.stdin;
    this.processStdout = this.process.stdout;
    this.setupProcessHandlers();
    await released;
  }


  /** The container form: native pipes carry the MCP framing, and the server keeps its sandbox/data write roots and payload
   * read root. An installed package also writes its own data directory. A configured cwd is honored only inside those roots, never added to them. A replacement waits for the
   * previous incarnation's verified termination and is refused for good when that termination is unverified. */
  private async prepareContained(
    spawnCommand: { command: string; args: string[] },
    baseEnv: NodeJS.ProcessEnv,
    holderEnv: Record<string, string>,
    admission: WindowsExtensionMxcAdmission,
  ): Promise<MxcBundledHolder> {
    // The per-server sandbox root is persistent and already write-granted, so it is the default working directory; the
    // private staging HOME (removed with every incarnation) is the default only for a server without one.
    const cwd = this.config.cwd ?? this.config.sandboxRoot;
    const id = this.config.id;
    const label = `mcp:${id}`;
    this.attempt.assertPrepare("mxc", true);
    // Git Bash cannot start in a Windows container; a POSIX shell is an ordinary macOS holder command.
    if (process.platform === "win32") assertMxcHolderNotBashForm(spawnCommand.command);
    const access = this.stdioAccess?.access;
    const ownerApprovedMcp = process.platform === "win32" && this.stdioAccess?.ownerApprovedMcp === true;
    const launch = ownerApprovedMcp && this.config.sandboxEnabled === true && this.config.command === "uvx"
      ? await resolveContainedUvx(spawnCommand)
      : ownerApprovedMcp ? resolveWindowsNpx(spawnCommand, baseEnv) : spawnCommand;
    const script = "script" in launch && typeof launch.script === "string" ? launch.script : undefined;
    const { data, program } = this.stdioAccess?.folders ?? {};
    if (data) await prepareMcpDataFolder(data);
    if (program) assertOwnFolder(program);
    const allowWrite = [...(access?.scope.folders ?? []), ...(this.config.sandboxRoot ? [this.config.sandboxRoot] : []),
      ...(this.config.pluginDataDir ? [this.config.pluginDataDir] : []), ...(data ? [data] : [])];
    const payloadRoot = this.config.bundledPayloadRoot ?? (process.platform === "win32" ? this.config.marketplacePayloadRoot : program);
    const payload = payloadRoot ? [payloadRoot] : [];
    return await spawnMxcBundledHolder({
      label,
      ...(this.config.sandboxEnabled === true ? { requiresMcpHolder: true } : {}),
      command: launch.command,
      args: launch.args,
      baseEnv,
      holderEnv,
      ...(ownerApprovedMcp ? { ownerApprovedMcp: true } : {}),
      ...(script ? { interpretedFiles: [script] } : {}),
      ...(access ? { profileHome: access.home, approvedWrites: access.scope.folders } : {}),
      ...(cwd ? { cwd } : {}),
      allowRead: payload,
      allowWrite,
      ownedReadRoots: payload,
      ...(data && process.platform === "win32" ? { dataOnlyDirectory: data } : {}),
      ...(this.startSignal ? { signal: this.startSignal } : {}),
      egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: id,
        ...(access ? { mcpAccess: { sites: access.scope.sites, deniedSites: access.scope.deniedSites, onBlocked: access.onBlocked } } : {}) },
      ...(process.platform === "win32" ? {
        ...(this.localWindowsEvidence ? { localPackage: true } : {}),
        ...(launch.command === "bun" && this.localWindowsEvidence ? { componentFiles: this.localWindowsEvidence.componentFiles } : {}),
        ...(admission.allowProtectedNameLimitation ? { allowProtectedNameLimitation: true } : {}),
        ...(admission.allowExternalImageLimitation && !ownerApprovedMcp ? { allowExternalImageLimitation: true } : {}),
        ...(this.config.sandboxEnabled === true || this.admitStart || this.isPortable ? { assertStillValid: this.assertLaunchCurrent } : {}),
        windowsAttempt: this.attempt,
        ...(admission.assertDefinitionCurrent ? { assertDefinitionCurrent: admission.assertDefinitionCurrent } : {}),
        ...(this.attempt.needsHandoff("mxc") ? { beforeCreate: () => this.attempt.handoff("mxc") } : {}),
      } : this.config.sandboxEnabled === true || this.admitStart || this.isPortable ? { assertStillValid: this.assertLaunchCurrent } : {}),
    });
  }

  private attachContained(holder: MxcBundledHolder | WindowsExtensionJobHolder): void {
    const id = this.config.id;
    this.native = holder;
    this.nativeEnded = false;
    this.processStdin = holder.process.stdin;
    this.processStdout = holder.process.stdout;
    holder.process.stdin.on("error", (err: Error) => log.warn(`${id} stdin error: %s`, err.message));
    holder.process.stdout.on("data", (chunk: Buffer) => {
      try {
        this.handleStdout(chunk);
      } catch (err) {
        log.error(`${id} stdout processing error: %s`, err);
      }
    });
    holder.process.stderr.on("data", (chunk: Buffer) => this.logStderr(chunk));
    void holder.process.completion.then(
      (result) => this.containedEnded(holder, `code=${result.exitCode} timedOut=${result.timedOut}`, true),
      (error: unknown) => this.containedEnded(holder, `stream fault: ${errorMessage(error)}`, false),
    ).catch((error: unknown) => log.error(`${id} contained exit handling failed: %s`, errorMessage(error)));
  }

  private containedEnded(holder: MxcBundledHolder | WindowsExtensionJobHolder, detail: string, exited: boolean): void {
    if (this.native !== holder || this.nativeEnded) return;
    this.nativeEnded = true;
    this.drainStartupLog(holder.process.stderr);
    // Read before the marker goes: only an answer sets it.
    const isolatedUnanswered = exited && holder.confinement !== "unconfined" && this.wrappedOwner === null;
    log.warn(`${this.config.id} contained process exited: ${detail}`);
    this.revokeContainedMarker();
    this.releaseContained(holder);
    const reason = t("be_mcpClient.processExitedUnexpectedly");
    if (!this.closedExternally) this.closeHandler?.(isolatedUnanswered ? `${MCP_ISOLATED_EXIT}: ${reason}` : reason);
  }

  /** `windows-mxc` is reported only once the native pipes carried a JSON-RPC 2.0 response (an id with a result or an
   * error), not any JSON line, and withdrawn at revocation. */
  private confirmContainedTransport(message: unknown): void {
    const response = message as { jsonrpc?: unknown; id?: unknown } | null;
    const isResponse = typeof response === "object" && response !== null && response.jsonrpc === "2.0"
      && (typeof response.id === "number" || typeof response.id === "string")
      && (Object.hasOwn(response, "result") || Object.hasOwn(response, "error"));
    if (isResponse && this.native !== null && this.native.confinement !== "unconfined" && !this.nativeEnded && this.wrappedOwner === null) {
      this.wrappedOwner = markMcpServerWrapped(this.config.id);
    }
  }

  private revokeContainedMarker(): void {
    if (this.wrappedOwner === null) return;
    unmarkMcpServerWrapped(this.config.id, this.wrappedOwner);
    this.wrappedOwner = null;
  }

  private quarantineContained(error: unknown): void {
    const id = this.config.id;
    quarantinedContainedMcpServers.add(id);
    log.error(`${id} contained process termination is unverified; reconnect refused until restart: %s`, errorMessage(error));
  }

  private releaseContained(holder: MxcBundledHolder | WindowsExtensionJobHolder): void {
    const id = this.config.id;
    if (holder.confinement === "unconfined") {
      // Request termination once. Only the job's terminal report and matching launcher exit prove it.
      void this.attempt.stop(holder.release).catch((error: unknown) => log.warn(`${id} job stop unconfirmed: %s`, errorMessage(error)));
      return;
    }
    const pending = this.attempt.stop(holder.release).catch((error: unknown) => {
      this.lostProof = new Error("mcp-stop-unverified: MCP holder teardown could not be verified. Restart Ave.", { cause: error });
      this.quarantineContained(error);
    });
    this.release = pending;
    terminatingContainedMcpServers.set(id, pending);
    void pending.finally(() => {
      if (terminatingContainedMcpServers.get(id) === pending) terminatingContainedMcpServers.delete(id);
    });
  }
  async send(message: JsonRpcMessage): Promise<void> {
    if ((this.process === null && (this.native === null || this.nativeEnded)) || !this.processStdin?.writable) {
      throw new Error(`[mcp-client] ${t("be_mcpClient.stdinNotWritable")}`);
    }
    // MCP stdio transport: one JSON-RPC message per line, no embedded newlines. JSON.stringify
    // escapes every newline inside strings, so the serialized message is always a single line.
    const line = `${JSON.stringify(message)}\n`;
    try {
      this.processStdin.write(line);
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  private logStderr(chunk: Buffer): void {
    if (this.startupStderr) {
      // Discard an oversized diagnostic as a whole rather than retaining a partial secret.
      if (this.startupStderrBytes > MAX_STARTUP_STDERR_BYTES) return;
      this.startupStderrBytes += chunk.length;
      if (this.startupStderrBytes > MAX_STARTUP_STDERR_BYTES) this.startupStderr.length = 0;
      else if (chunk.length) this.startupStderr.push(chunk);
      return;
    }
    if (this.drainingStartupLog) return;
    const text = chunk.toString("utf-8").trim();
    if (text) log.warn(`${this.config.id} stderr: %s`, scrubSecrets(text));
  }

  finishStartupLog(earlyExit: boolean): void {
    if (!earlyExit && this.drainingStartupLog) return;
    const chunks = this.startupStderr;
    this.startupStderr = undefined;
    if (!chunks || !this.startupStderrBytes) return;
    if (!chunks.length) {
      log.warn(`${this.config.id} stderr: %s`, "[oversized startup output omitted]");
      return;
    }
    const text = Buffer.concat(chunks).toString("utf-8").trim();
    if (!text) return;
    const safe = redactHomePathsInText(scrubSecretsForLLM(scrubDiagnosticSecrets(text)));
    const excerpt = safe.length <= 1_000 ? safe : `${safe.slice(0, 498)} … ${safe.slice(-499)}`;
    log.warn(`${this.config.id} stderr: %s`, earlyExit ? excerpt : scrubSecrets(safe));
  }

  /** Exit can precede the last pipe read. Don't delay retirement or log a partial credential if the pipe stays open. */
  private drainStartupLog(stderr: Readable | null): void {
    if (!this.startupStderr || this.drainingStartupLog) return;
    this.drainingStartupLog = true;
    if (!stderr || stderr.readableEnded) {
      this.finishStartupLog(true);
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      stderr.off("end", finish);
      stderr.off("close", finish);
      if (stderr.readableEnded) {
        this.finishStartupLog(true);
        return;
      }
      this.startupStderr = undefined;
      if (!this.nativeEnded) stderr.destroy();
      log.warn(`${this.config.id} stderr: %s`, "[incomplete startup output omitted]");
    };
    const timer = setTimeout(finish, TOOL_TIMEOUT_POLICY.mcpStdioStopMs);
    timer.unref();
    if (stderr.closed) { finish(); return; }
    stderr.once("end", finish);
    stderr.once("close", finish);
  }

  async close(): Promise<void> {
    this.closedExternally = true;
    if (this.lostProof) throw this.lostProof;
    const contained = this.native;
    if (contained !== null) {
      this.drainStartupLog(contained.process.stderr);
      // Revoke first; disposal, not a signal, establishes the container's termination.
      this.native = null;
      this.revokeContainedMarker();
      const stdin = this.processStdin;
      this.processStdin = null;
      try {
        stdin?.end();
      } catch {
        // A broken stdin must not suppress termination below.
      }
      if (!this.nativeEnded) {
        this.nativeEnded = true;
        this.releaseContained(contained);
      }
      if (contained.confinement === "unconfined") {
        await contained.process.completion.catch((cause: unknown) => {
          throw new Error("mcp-stop-unverified: Cannot verify job termination. Restart Ave.", { cause });
        });
      } else {
        await this.release;
        if (contained.quarantined || this.lostProof) {
          throw new Error("mcp-stop-unverified: MCP holder teardown could not be verified. Restart Ave.");
        }
      }
      return;
    }
    const proc = this.process;
    const procStdin = this.processStdin;
    this.processStdin = null;
    if (!proc) return;
    try {
      procStdin?.end();
    } catch {
      // A broken stdin must not suppress process termination below.
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      // A descendant can keep the pipes open after the server exits. A signal alone proves nothing.
      const processGroup = process.platform !== "win32";
      const stop = () => terminateChildProcess(proc, TOOL_TIMEOUT_POLICY.pluginChildForceKillMs, { processGroup });
      if (proc.pid !== undefined) {
        const exited = new Promise<void>((resolve, reject) => {
          const onExit = () => { proc.off("close", onClose); resolve(); };
          const onClose = () => {
            proc.off("exit", onExit);
            reject(new Error("mcp-stop-unverified: No server exit record. Restart Ave."));
          };
          proc.once("exit", onExit);
          proc.once("close", onClose);
        });
        const timer = this.attempt.stop(stop);
        try {
          await exited;
          // Keep escalation armed while a server outlives its launcher.
          while (processGroup && processExists(-proc.pid)) await sleep(TOOL_TIMEOUT_POLICY.processGroupExitPollMs);
        } finally {
          clearTimeout(timer);
        }
      } else {
        this.attempt.stop(stop);
      }
    }
    this.process = null;
    proc.stdout?.destroy();
    if (!this.drainingStartupLog || !this.startupStderr) proc.stderr?.destroy();
  }

  isAlive(): boolean {
    if (this.native !== null) return !this.nativeEnded;
    return this.process !== null && this.process.exitCode === null;
  }

  private setupProcessHandlers(): void {
    if (!this.process) return;
    const proc = this.process;
    this.processStdout?.on("data", (chunk: Buffer) => {
      this.launchOutput = undefined;
      try {
        this.handleStdout(chunk);
      } catch (err) {
      log.error(`${this.config.id} stdout processing error: %s`, err);
      }
    });

    // A server that closes its input or ends early fails a write after `send` returned. Unheard, that ends the app.
    this.processStdin?.on("error", (err: Error) => log.warn(`${this.config.id} stdin error: %s`, err.message));

    this.process.stderr?.on("data", (chunk: Buffer) => {
      if (this.launchOutput !== undefined && this.launchOutput.length < 4_096) this.launchOutput += chunk.toString("utf-8");
      this.logStderr(chunk);
    });

    this.process.on("exit", (code, signal) => {
      this.drainStartupLog(proc.stderr);
      log.warn(`${this.config.id} process exited: code=${code}, signal=${signal}`);
      const setupStatus = sandboxTargetSetupFailed(proc);
      if (setupStatus === undefined) {
        const reason = launchGateFailure(this.launchOutput ?? "");
        if (!this.closedExternally) this.closeHandler?.(reason
          ? t("be_mcpClient.processError", { message: scrubSecrets(reason) }) : t("be_mcpClient.processExitedUnexpectedly"));
        return;
      }
      void setupStatus.then(failed => {
        if (failed) log.warn(`${this.config.id} sandbox target environment setup failed`);
        if (this.closedExternally) return;
        this.closeHandler?.(t(failed ? "be_mcpClient.sandboxEnvironmentSetupFailed" : "be_mcpClient.processExitedUnexpectedly"));
      });
    });

    this.process.on("error", (err) => {
      log.error(`${this.config.id} process error: %s`, err.message);
      // `error` is not definitive termination: signal or IPC delivery can fail while the child remains alive. `exit`/`close` retain cleanup ownership.
      this.closeHandler?.(t("be_mcpClient.processError", { message: err.message }));
    });

  }

  private handleStdout(chunk: Buffer): void {
    const bufferedBytes = this.stdoutBytes + chunk.length;
    // Preserve the Buffer.concat size check before dispatching any lines in this chunk.
    if (bufferedBytes > bufferConstants.MAX_LENGTH) Buffer.allocUnsafe(bufferedBytes);
    // Scan only the new bytes and keep a split line in bytes until it can be decoded whole.
    let start = 0;
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
      const tail = chunk.subarray(start, end);
      start = end + 1;
      const line = this.stdoutParts.length === 0 ? tail : Buffer.concat([...this.stdoutParts, tail]);
      this.stdoutParts = [];
      const messageStr = line.toString("utf-8").replace(/\r$/u, "");
      if (messageStr.trim().length === 0) continue;

      try {
        const parsed = JSON.parse(messageStr) as JsonRpcResponse;
        this.confirmContainedTransport(parsed);
        this.messageHandler?.(parsed);
      } catch {
        log.warn(`${this.config.id} JSON parse failed: %s`, messageStr.slice(0, 200));
      }
    }
    if (start < chunk.length) this.stdoutParts.push(chunk.subarray(start));
    this.stdoutBytes = start === 0 ? bufferedBytes : chunk.length - start;
  }
}

/** Send JSON-RPC by POST; accept JSON or matching-ID SSE responses and forward other notifications; empty notification responses may be 200 or 202.
 * Revalidate DNS and every redirect per request; permitted private-network mode still rejects redirects. */
class HttpTransport implements McpTransport {
  readonly kind = "http" as const;
  /** Server-minted legacy session id (`Mcp-Session-Id`); null outside the dual-era lane. */
  private sessionId: string | null = null;
  private legacyVersion: string | null = null;
  private alive = false;
  private messageHandler: ((msg: JsonRpcResponse) => void) | null = null;
  private closeHandler: ((reason: string) => void) | null = null;
  private activityHandler: (() => void) | null = null;
  /** Tracks in-flight SSE AbortControllers so `close` can cancel them. */
  private readonly inflight = new Set<AbortController>();

  constructor(
    private readonly config: McpHttpServerConfig,
    /** The transport this host makes its requests on; Chromium's stack, which reads the machine's proxy configuration and its trust store. Passed in rather than imported because
     * `electron` cannot be imported by a module a test loads, and rather than read off `config` because the config describes the SERVER while this describes how this host reaches it. */
    private readonly networkFetch: typeof fetch,
    private readonly startAdmission: () => AveHomeAuthorityEffect | undefined,
    private readonly portable: boolean,
    private readonly startSignal?: AbortSignal,
  ) {}

  onMessage(handler: (msg: JsonRpcResponse) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandler = handler;
  }

  onActivity(handler: () => void): void {
    this.activityHandler = handler;
  }

  setProtocolVersion(version: string): void {
    this.legacyVersion = version;
  }

  async open(): Promise<void> {
    if (!this.config.url) {
      throw new NetworkGuardError("http transport requires a url");
    }
    // Syntactic check first; gives a clean error for malformed URLs.
    validateHttpUrl(this.config.url);

    if (!this.config.allowPrivateNetworks) {
      try {
        await raceWithAbort(runMcpAdmittedTurn(() => ensurePublicHttpUrl(this.config.url), this.startAdmission()), this.startSignal);
      } catch (err) {
        if (err instanceof NetworkGuardError) {
          throw new NetworkGuardError(`network guard: ${err.message}`);
        }
        throw err;
      }
    }
    this.startSignal?.throwIfAborted();
    this.alive = true;
  }

  async send(message: JsonRpcMessage, opts?: McpSendOptions): Promise<void> {
    if (!this.alive) {
      throw new Error(`[mcp-client] http transport closed`);
    }

    const controller = new AbortController();
    this.inflight.add(controller);

    // Timeout covers the initial HTTP round-trip (until response headers arrive). Cleared once the server responds; SSE body reads continue asynchronously and are reset per chunk so long-running streaming
    // tool calls do not trip the request timer while data is flowing. Note: the reason passed to abort() is stored on signal.reason and is useful for debugging, but fetch() always throws a generic AbortError.
    const timeoutId = setTimeout(
      () => controller.abort(new Error(`[mcp-client] request timeout after ${DEFAULT_REQUEST_TIMEOUT_MS}ms`)),
      DEFAULT_REQUEST_TIMEOUT_MS,
    );

    // Build and validate request headers. `config.headers` comes from admin governance but we still strip CRLF-injection attempts; no trusted source should be immune from hardening. HIGH:
    // normalize all header names to lowercase to prevent case-collision between admin-supplied headers and apiKey injection (e.g. both `Authorization` and `authorization` co-existing in the same object).
    const headers = Object.assign(Object.create(null) as Record<string, string>, {
      "content-type": "application/json",
      // Streamable HTTP servers may return either JSON or SSE.
      accept: "application/json, text/event-stream",
    });
    for (const [k, v] of Object.entries(this.config.headers ?? {})) {
      if (this.portable && isHostMcpHttpHeader(k)) continue;
      headers[k.toLowerCase()] = v;
    }
    if (this.config.apiKey) {
      if (this.config.apiKeyHeader) {
        // Single write using normalized key; no double-set risk
        const normalizedKey = this.config.apiKeyHeader.toLowerCase();
        headers[normalizedKey] = this.config.apiKey;
      } else if (!hasAuthorization(headers)) {
        headers.authorization = `Bearer ${this.config.apiKey}`;
      }
    }

    // Request-metadata headers (final `2026-07-28` Streamable HTTP): the standard trio is derived FROM the message body so header and body can never disagree (a mismatch is a
    // server-side -32020 rejection), and the caller's `Mcp-Param-{Name}` mirrors ride the same request. Stamped LAST so an admin-supplied header can never desynchronize them from the body.
    for (const [k, v] of Object.entries(deriveStandardHeaders(message))) {
      headers[k] = v;
    }
    for (const [k, v] of Object.entries(opts?.extraHeaders ?? {})) {
      headers[k] = v;
    }
    // Dual-era session echo: a pre-final (2025-03-26..2025-11-25) server may mint a session on initialize and require it on every later request. Echo
    // whatever the server minted; a final-spec server never mints one (and per spec ignores a stray echo), so this stays inert outside the legacy lane.
    if (this.sessionId !== null) {
      headers["mcp-session-id"] = this.sessionId;
    }
    if (this.legacyVersion !== null) headers["mcp-protocol-version"] = this.legacyVersion;

    const body = JSON.stringify(message);
    const init: RequestInit = {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
      // Raw fetch must refuse redirects. Guarded fetch handles redirects explicitly.
      redirect: "error",
    };

    let response: Response;
    try {
      if (this.config.allowPrivateNetworks) {
        // Governance has already gated `allowPrivateNetworks` behind an admin-policy flag (see
        // McpGovernance.validateServer). Bypass NetworkGuard here for on-prem / loopback deployments.
        response = await this.dispatch(this.config.url, init);
      } else {
        // Every request re-validates DNS via fetchPublicHttpResponse, which re-runs ensurePublicHttpUrl on the
        // initial URL and on each redirect hop. This closes the DNS-rebinding window between open() and send().
        const admit = this.startAdmission();
        response = await fetchPublicHttpResponse(this.config.url, {
          ...init,
          fetchImpl: this.dispatch,
          // Portable headers and attached credentials are bound to the declared origin.
          ...(this.portable ? { maxRedirects: 0 } : {}),
          ...(admit ? { authorizeTarget: () => runMcpAdmittedTurn(() => Promise.resolve(), admit) } : {}),
          // `fetchPublicHttpResponse` owns its own AbortController but honours an external `signal`. Keep the caller's signal so close() still cancels in-flight requests.
          signal: controller.signal,
          // Its internal timeout covers each hop; we still want the overall request guarded by the McpClient-level timer above, so match it.
          timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
        });
      }
    } catch (err) {
      clearTimeout(timeoutId);
      this.inflight.delete(controller);
      if (err instanceof WindowsAveHomeDaclRefusedError) throw err;
      if (err instanceof NetworkGuardError) {
        throw new NetworkGuardError(`network guard: ${err.message}`);
      }
      const reason = errorMessage(err);
      throw new Error(`${t("be_mcpClient.httpFetchFailed", { reason })}`);
    }

    // Response headers received; cancel the initial-response timeout.
    clearTimeout(timeoutId);

    // Capture a legacy server's minted session for the echo above. Only ever set by pre-final servers; the final revision removed sessions entirely.
    const mintedSession = response.headers.get("mcp-session-id");
    if (mintedSession !== null && mintedSession.length > 0) {
      this.sessionId = mintedSession;
    }

    // Notifications (no id) and replies (no method) expect no answer; release and return.
    if (!("id" in message) || message.method === undefined) {
      this.inflight.delete(controller);
      // Drain the body to free the socket; ignore errors.
      try {
        await response.arrayBuffer();
      } catch {
        /* ignore */
      }
      if (!response.ok && response.status !== 202) {
        throw new Error(`http transport notification HTTP ${response.status}`);
      }
      return;
    }

    if (!response.ok) {
      this.inflight.delete(controller);
      const body = await response.text().catch(() => "");
      // Final-spec backward compat: a MODERN server also answers with 4xx for UnsupportedProtocolVersion / HeaderMismatch / unknown method; carrying a JSON-RPC error body. Route a
      // parseable, id-bearing error through the normal response path so the pending request rejects with its REAL code (and the connect probe can tell "modern error" from "legacy server").
      const rpcError = parseJsonRpcErrorBody(body);
      if (rpcError !== null && rpcError.id !== undefined && rpcError.id !== null) {
        this.messageHandler?.(rpcError);
        return;
      }
      // Scrub obvious secret material before surfacing server error bodies.
      throw new McpHttpStatusError(
        response.status,
        scrubSecrets(body),
        rpcError?.error !== undefined && isModernErrorCode(rpcError.error.code),
      );
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      if (opts?.nonFatalStream && "id" in message) {
        // Long-lived listen stream (§6a.3): drop/end is EXPECTED (proxies, idle timeouts) and must not kill the transport. Whatever ends the stream, settle
        // THIS request with a synthetic error so the client's re-open logic runs; every notification the stream carried has already flowed through `onMessage`.
        void this.consumeSse(response, controller)
          .catch((err) => {
            log.info(`${this.config.id} listen stream error (non-fatal): %s`, err);
          })
          .finally(() => {
            this.messageHandler?.({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: RPC_LISTEN_STREAM_ENDED, message: "listen stream ended" },
            });
          });
        return;
      }
      // Fire-and-forget stream reader; messages arrive asynchronously through the normal `onMessage` path, matching stdio semantics.
      void this.consumeSse(response, controller).catch((err) => {
        log.warn(`${this.config.id} SSE read error: %s`, err);
        // A failed SSE stream means the transport is effectively dead; pending requests would otherwise only time out
        // individually. Signal the client so it can reject everything and transition to the error state immediately.
        if (this.alive) {
          this.alive = false;
          this.closeHandler?.("SSE stream terminated unexpectedly");
        }
      });
      return;
    }

    // application/json (or server omitted the header) → single JSON-RPC body.
    this.inflight.delete(controller);
    const text = await response.text();
    if (!text) return;
    try {
      const parsed = JSON.parse(text) as JsonRpcResponse;
      this.messageHandler?.(parsed);
    } catch (err) {
      throw new Error(`${t("be_mcpClient.httpJsonParseFailed", { message: (err as Error).message })}`);
    }
  }

  private readonly dispatch: typeof fetch = (input, init) => {
    const admit = this.startAdmission();
    return withMcpStartAdmission(admit, () => dispatchMcpRequest(this.networkFetch, input, init, admit));
  };

  async close(): Promise<void> {
    this.alive = false;
    for (const ctrl of this.inflight) {
      try {
        ctrl.abort();
      } catch {
        /* ignore */
      }
    }
    this.inflight.clear();
  }

  isAlive(): boolean {
    return this.alive;
  }

  /** Parses an SSE `text/event-stream` body. Each event block ends on a blank line. `data:` payloads are
   * concatenated (spec-compliant multi-line data). A complete block fires `messageHandler` with the parsed JSON-RPC message. */
  private async consumeSse(
    response: Response,
    controller: AbortController,
  ): Promise<void> {
    try {
      if (!response.body) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      const parts: string[] = [];
      const delimiter = /\n\n|\r\n\r\n/g;
      let tail = "";
      let eventLength = 0;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        // Fire activity so McpClient can reset per-request timeout timers. Long-streaming tool calls otherwise hit the 30s timeout even while data is still flowing.
        this.activityHandler?.();
        const decoded = decoder.decode(value, { stream: true });
        eventLength += decoded.length;
        // The previous string buffer rejected an oversized append before dispatching any events.
        if (eventLength > bufferConstants.MAX_STRING_LENGTH) throw new RangeError("Invalid string length");
        const text = tail + decoded;
        let start = 0;
        delimiter.lastIndex = 0;
        for (let match = delimiter.exec(text); match !== null; match = delimiter.exec(text)) {
          parts.push(text.slice(start, match.index));
          this.dispatchSseEvent(parts.join(""));
          parts.length = 0;
          start = delimiter.lastIndex;
        }
        // Keep up to three characters to recognize a delimiter split across chunks.
        const tailStart = Math.max(start, text.length - 3);
        if (start < tailStart) parts.push(text.slice(start, tailStart));
        tail = text.slice(tailStart);
        if (start !== 0) eventLength = text.length - start;
      }
      parts.push(tail, decoder.decode());
      const trailing = parts.join("");
      if (trailing.trim().length > 0) this.dispatchSseEvent(trailing);
    } finally {
      this.inflight.delete(controller);
    }
  }

  private dispatchSseEvent(raw: string): void {
    const lines = raw.split(/\r?\n/);
    let eventName = "message";
    const dataParts: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") eventName = value;
      else if (field === "data") dataParts.push(value);
    }
    if (eventName !== "message" || dataParts.length === 0) return;
    const payload = dataParts.join("\n");
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponse;
      this.messageHandler?.(parsed);
    } catch {
        log.warn(`${this.config.id} SSE JSON parse failed: %s`, payload.slice(0, 200));
    }
  }
}

/** Case-insensitive presence check for an `authorization` header. */
function hasAuthorization(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
}

/** Strip likely secret material from error bodies before surfacing them in logs or UI, then bound the length; this variant is for a short UI/error surface, not a full log line. Re-exported from `shared/dlp.ts` rather than implemented
 * here: a caller wanting a bounded error string should not have to import a transport module to get one, and two copies of "scrub then slice" would drift on the slice. The name is kept because every existing MCP call site uses it. */
export const scrubSecrets = scrubShortError;

/** Derive protocol and method headers from the body; mirror name/URI and server-declared parameters with validated, header-safe encoding.
 * Reject malformed parameter annotations; normalize header names and omit the version header only for legacy requests without body metadata. */

/** RFC 9110 `token` / `1*tchar`; the only shape a header name may take. */
const TCHAR_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Methods whose `Mcp-Name` source field is defined by the spec. */
const NAME_SOURCE: Record<string, "name" | "uri" | "taskId"> = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
  "tasks/get": "taskId",
  "tasks/update": "taskId",
  "tasks/cancel": "taskId",
};

const SENTINEL_PREFIX = "=?base64?";
const SENTINEL_SUFFIX = "?=";

/** Encode one header value per the spec's Value Encoding rules: pass plain ASCII through; Base64-sentinel everything that is not safely
 * representable (non-ASCII, control chars, leading/trailing whitespace); and any plain value that itself matches the sentinel pattern, to avoid ambiguity. */
export function encodeMcpHeaderValue(value: string): string {
  const headerSafe =
    /^[\x21-\x7e]([\x20\x21-\x7e\x09]*[\x21-\x7e])?$/.test(value) && !/[\r\n]/.test(value);
  const sentinelShaped = value.startsWith(SENTINEL_PREFIX) && value.endsWith(SENTINEL_SUFFIX);
  if (headerSafe && !sentinelShaped) return value;
  return `${SENTINEL_PREFIX}${Buffer.from(value, "utf8").toString("base64")}${SENTINEL_SUFFIX}`;
}

/** Derive the standard request-metadata headers from one outbound JSON-RPC message. Pure body →
 * header projection; returns an empty object for messages with no `method` (never sent by this client). */
export function deriveStandardHeaders(message: object): Record<string, string> {
  const headers: Record<string, string> = {};
  const method = (message as { method?: unknown }).method;
  if (typeof method !== "string" || method.length === 0) return headers;
  headers["mcp-method"] = method;

  const rawParams = (message as { params?: unknown }).params;
  const params =
    rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
      ? (rawParams as Record<string, unknown>)
      : undefined;

  const meta = params?._meta;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const version = (meta as Record<string, unknown>)[META_PROTOCOL_VERSION];
    if (typeof version === "string" && version.length > 0) {
      headers["mcp-protocol-version"] = version;
    }
  }

  const nameField = NAME_SOURCE[method];
  if (nameField !== undefined) {
    const raw = params?.[nameField];
    if (typeof raw === "string" && raw.length > 0) {
      headers["mcp-name"] = encodeMcpHeaderValue(raw);
    }
  }
  return headers;
}

interface SchemaNode {
  [key: string]: unknown;
}

/** One validated `x-mcp-header` annotation: the designated header-name part and the exact `properties`-chain path of the annotated parameter. */
export interface McpParamHeaderAnnotation {
  headerName: string;
  path: string[];
}

/** Keywords whose subtrees may not carry a reachable `x-mcp-header`. */
const NON_CHAIN_KEYWORDS = [
  "items",
  "prefixItems",
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "$defs",
  "definitions",
  "additionalProperties",
  "patternProperties",
] as const;

/** Validate a tool `inputSchema`'s `x-mcp-header` annotations and collect the valid ones. Returns the annotations on success, or a rejection reason; per spec a Streamable-HTTP client MUST exclude
 * a tool whose annotations violate ANY constraint (empty/malformed name, duplicate, non-primitive or `number` type, or an annotation not statically reachable via a chain of `properties` keys). */
export function collectParamHeaderAnnotations(
  inputSchema: SchemaNode,
): { annotations: McpParamHeaderAnnotation[]; reason?: undefined } | { annotations?: undefined; reason: string } {
  const annotations: McpParamHeaderAnnotation[] = [];
  const seen = new Set<string>();

  const walkChain = (node: SchemaNode, path: string[]): string | null => {
    const annotation = node["x-mcp-header"];
    if (annotation !== undefined) {
      if (typeof annotation !== "string" || annotation.length === 0 || !TCHAR_RE.test(annotation)) {
        return `invalid x-mcp-header name at ${path.join(".") || "(root)"}`;
      }
      if (path.length === 0) {
        return "x-mcp-header on the schema root is not a parameter annotation";
      }
      const type = node.type;
      if (type !== "string" && type !== "integer" && type !== "boolean") {
        return `x-mcp-header '${annotation}' on non-primitive/number type '${String(type)}'`;
      }
      const key = annotation.toLowerCase();
      if (seen.has(key)) {
        return `duplicate x-mcp-header name '${annotation}' (case-insensitive)`;
      }
      seen.add(key);
      annotations.push({ headerName: annotation, path: [...path] });
    }
    const properties = node.properties;
    if (properties && typeof properties === "object" && !Array.isArray(properties)) {
      for (const [prop, child] of Object.entries(properties as Record<string, unknown>)) {
        if (child && typeof child === "object" && !Array.isArray(child)) {
          const err = walkChain(child as SchemaNode, [...path, prop]);
          if (err) return err;
        }
      }
    }
    return null;
  };

  // Any `x-mcp-header` OUTSIDE a properties-only chain (inside array, composition, conditional, or $ref-style subtrees) invalidates the tool.
  const scanOffChain = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return false;
    if (Array.isArray(value)) return value.some(scanOffChain);
    const node = value as SchemaNode;
    for (const keyword of NON_CHAIN_KEYWORDS) {
      if (keyword in node && hasAnnotationAnywhere(node[keyword])) return true;
    }
    const properties = node.properties;
    if (properties && typeof properties === "object" && !Array.isArray(properties)) {
      return Object.values(properties as Record<string, unknown>).some(scanOffChain);
    }
    return false;
  };
  const hasAnnotationAnywhere = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return false;
    if (Array.isArray(value)) return value.some(hasAnnotationAnywhere);
    const node = value as SchemaNode;
    if ("x-mcp-header" in node) return true;
    return Object.values(node).some(hasAnnotationAnywhere);
  };

  if (scanOffChain(inputSchema)) {
    return { reason: "x-mcp-header annotation outside a properties-only chain" };
  }
  const err = walkChain(inputSchema, []);
  if (err) return { reason: err };
  return { annotations };
}

/** JavaScript safe-integer bound the spec imposes on mirrored integer values. */
const MAX_SAFE = 9_007_199_254_740_991;

/** Extract `Mcp-Param-{Name}` headers from one call's arguments, per the previously validated annotations. Missing and
 * `null` values omit the header (the server MUST NOT expect it then). Values are type-converted and sentinel-encoded. */
export function extractParamHeaders(
  annotations: readonly McpParamHeaderAnnotation[],
  args: Record<string, unknown>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const { headerName, path } of annotations) {
    let cursor: unknown = args;
    for (const key of path) {
      if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) {
        cursor = undefined;
        break;
      }
      cursor = (cursor as Record<string, unknown>)[key];
    }
    if (cursor === undefined || cursor === null) continue;
    let text: string;
    if (typeof cursor === "string") {
      text = cursor;
    } else if (typeof cursor === "boolean") {
      text = cursor ? "true" : "false";
    } else if (typeof cursor === "number" && Number.isInteger(cursor) && Math.abs(cursor) <= MAX_SAFE) {
      text = String(cursor);
    } else {
      // Not a mirrorable value (float, object, unsafe integer); omit rather than guess; the schema said
      // integer/string/boolean, so a mismatched runtime value is the caller's schema violation, not a header concern.
      continue;
    }
    headers[`mcp-param-${headerName.toLowerCase()}`] = encodeMcpHeaderValue(text);
  }
  return headers;
}
