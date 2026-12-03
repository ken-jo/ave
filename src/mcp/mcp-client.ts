import type { VerifiedMcpPackage } from "../marketplace/app/mcp-installer.js";
import { windowsExtensionJobHolder, type WindowsExtensionJobHolder } from "../permissions/windows-extension-job.js";
import { assertTrustedWindowsStdioEligible, startTrustedWindowsExtension, windowsExtensionCanClassifyExternalImage, windowsExtensionPlatformCandidate, windowsStdioCanClassifyProtectedName, type WindowsExtensionProject } from "../permissions/windows-extension-launch.js";
import { isWindowsExtensionQuarantined, openWindowsExtensionAttempt, windowsExtensionKey, type WindowsExtensionAttempt, type WindowsExtensionCredentialBinding, type WindowsExtensionKey } from "../permissions/windows-extension-lifecycle.js";
import { isMxcHostLimitation, MxcProcessCleanupError, MxcProcessContractError, type MxcHostLimitation, type MxcProtectedNameProof } from "../permissions/mxc-extension-errors.js";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertSafeArtifactSlug } from "../plugins/plugin-id.js";
import { aveHome, WindowsAveHomeDaclRefusedError } from "../shared/ave-home.js";
import type { AveHomeAuthorityEffect } from "../shared/ave-home-authority.js";
import { dispatchMcpRequest, runMcpAdmittedTurn, withMcpStartAdmission } from "./mcp-start-admission.js";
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
import { raceWithAbort } from "../shared/abortable-deadline.js";
import { createLogger } from "../lib/logger.js";
import { resolveBundledUvBinaryPath, type BundledUvRuntimeOptions } from "../main/uv-runtime.js";
import {
  assertManagedChildProcessAdmissionOpen,
  trackManagedChildProcess,
} from "../main/managed-child-processes.js";
import {
  isPluginWorkerConfinementActive,
  isWindowsExtensionAccountConfinementActive,
  assertExtensionStartAllowed,
  cleanupAsrtSandboxAfterCommand,
} from "../permissions/asrt-sandbox.js";
import { getTrustedWindowsRetry, mcpStdioStartIdentity, mcpStdioStartKey, takeExtensionStartGrant } from "../permissions/extension-start-consent.js";
import {
  assertMxcHolderNotBashForm,
  isMxcExtensionBackendSelected,
  MxcHolderQuarantinedError,
  spawnMxcBundledHolder,
  spawnWindowsBundledProcess,
  wrapBundledCommand,
  type MxcBundledHolder,
} from "../sandbox/wrap-bundled-command.js";
import type { EgressInvocation } from "../permissions/egress-invocations.js";
import { assertConfiguredLauncherEnvironment, LauncherEnvironmentError, sandboxTargetSetupFailed } from "../permissions/launcher-environment.js";
import { buildSafeChildEnv } from "../tools/safe-env.js";
import { HOST_PROGRAM_PATH_GUIDANCE, isRelativeHostProgram, resolveHostProgram } from "../shared/host-program-path.js";
import { MCP_COMMAND_RELATIVE_PATH } from "../shared/mcp-error-code.js";
import type { Readable, Writable } from "node:stream";
import { terminateChildProcess } from "../tools/terminate-child-process.js";
import { createSandboxProcessHome } from "../permissions/sandbox-process-home.js";
import {
  isSandboxGateUndecidedAtBoot,
  markMcpServerWrapped,
  unmarkMcpServerWrapped,
  type McpWrappedOwner,
} from "../permissions/sandbox-capability.js";
import { scrubShortError } from "../shared/dlp.js";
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

/** The final spec's era-detection rule for the `server/discover` probe: fall back to `initialize` on stdio `-32601`, or on an HTTP 400/404/405 whose
 * body is not a recognized modern JSON-RPC error. A modern body (whatever the code) proves a modern server; the probe error then propagates instead. */
function isLegacyFallbackSignal(err: unknown): boolean {
  if (err instanceof McpRpcError) return err.code === RPC_METHOD_NOT_FOUND;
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
  serverInfo: {
    name: string;
    version: string;
  };
}

/** `server/discover` result (RC). `DiscoverResult extends CacheableResult`, so `resultType`/`ttlMs`/`cacheScope`
 * are required on the wire; we read only what this slice needs (`supportedVersions`/`capabilities`/`serverInfo`). */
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
  serverInfo: {
    name: string;
    version: string;
    title?: string;
  };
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

interface WindowsStdioLifecycle {
  readonly credential?: WindowsExtensionCredentialBinding;
  readonly assertHostApprovalCurrent?: () => void;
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
    private readonly windowsLifecycle?: WindowsStdioLifecycle,
  ) {
    this.state = {
      id: config.id,
      status: "disconnected",
      registeredTools: [],
    };
  }

  async connect(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();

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

    this.state.status = "connecting";
    const startup = signal ? new AbortController() : undefined;
    let closing: Promise<void> | undefined;
    let openPending = false;
    let abortedDuringOpen = false;
    const abort = () => {
      abortedDuringOpen = openPending;
      startup?.abort(signal?.reason);
      closing = this.disconnect(true);
      void closing.catch(() => undefined);
    };
    signal?.addEventListener("abort", abort, { once: true });
    let opening: McpTransport | undefined;
    try {
      const admit = this.admitStart;
      const admitSpawn = admit ? () => runMcpAdmittedTurn(() => undefined, admit) : undefined;
      const bundled = process.platform === "win32" && this.config.transport === "stdio"
        ? this.governance.getApproval(this.config.id)?.bundled : undefined;
      const key = windowsExtensionKey("mcp-stdio", bundled?.package ?? null, bundled?.server ?? this.config.id);
      if (process.platform === "win32" && this.config.transport === "stdio") this.windowsStdioKey = key;
      this.transport = this.transportOverride
        ?? (this.config.transport === "stdio"
          ? new StdioTransport(this.config as McpStdioServerConfig,
            openWindowsExtensionAttempt(key, this.windowsLifecycle),
            admitSpawn, startup?.signal, () => {
              if (!this.governance.validateServer(this.config).valid) throw new Error("MCP startup is refused by current policy");
            }, this.windowsProject, this.marketplacePackage, this.windowsLifecycle)
          : new HttpTransport(this.config as McpHttpServerConfig, this.networkFetch,
            () => this.state.status === "connecting" ? admit : undefined, startup?.signal));

      this.transport.onMessage((msg) => this.handleResponse(msg));
      this.transport.onClose((reason) => this.handleTransportClose(reason));
      // Streaming transports call this on every incoming chunk; reset per-request timers so long streaming responses don't hit timeout.
      this.transport.onActivity?.(() => this.resetPendingTimers());

      opening = this.transport;
      openPending = true;
      await opening.open();
      openPending = false;
      signal?.throwIfAborted();

      // RC handshake (#1230, design §3.6): stateless; no `initialize`. Probe `server/discover` (which carries the per-request
      // RC `_meta`) to read the server's capabilities. The probe runs in the default "final" mode so the `_meta` is stamped.
      try {
        const discover = await this.sendRequest<McpDiscoverResult>(
          "server/discover",
          {},
          HANDSHAKE_TIMEOUT_MS,
        );
        this.mode = "final";
        // The snapshot (§6a.2) is the one authority every later "did the server advertise X" read
        // consults; including the §3.7 Apps `_meta.ui` honor gate. It expires per the server's own ttlMs.
        this.capabilitySnapshot = { discover, fetchedAt: Date.now() };
        // Server-level usage guidance (read-only surface; never auto-injected here). `discover` is untrusted wire data cast without runtime
        // validation, so coerce a non-string `instructions` to undefined here at the boundary; every downstream consumer then sees only string | undefined.
        this.state.instructions =
          typeof discover.instructions === "string" ? discover.instructions : undefined;
        log.info(
          {
            protocol: MCP_PROTOCOL_VERSION,
            supportedVersions: discover.supportedVersions,
            server: `${discover.serverInfo.name}@${discover.serverInfo.version}`,
            apps: discover.capabilities?.extensions?.[MCP_APPS_UI_EXTENSION] !== undefined,
          },
      `${this.config.id} RC discovery completed`,
        );
      } catch (err) {
        // Documented dual-era exception (design §0): an EXTERNAL pre-final server does not implement `server/discover`. On stdio that surfaces as `-32601`; on Streamable HTTP the final spec's detection rule applies; 400/404/405 with a body that is NOT a recognized modern
        // JSON-RPC error means "legacy server" (a session-enforcing pre-final server answers the probe with a bare 400, never -32601). ANY other error is a real failure and propagates. Ave's own plugins always speak the final revision, so this never runs for first-party plugins.
        if (!isLegacyFallbackSignal(err)) {
          throw err;
        }
        this.mode = "legacy";
        const initResult = await this.sendRequest<McpInitializeResult>(
          "initialize",
          {
            protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
            capabilities: this.clientCapabilities(),
            clientInfo: CLIENT_INFO,
          },
          HANDSHAKE_TIMEOUT_MS,
        );
        // Legacy negotiation: the server may counter with its own revision. We continue only on a revision whose transport
        // behavior this client actually implements; anything else is a mutual-incompatibility error, not something to limp through.
        if (!MCP_SUPPORTED_LEGACY_VERSIONS.includes(initResult.protocolVersion)) {
          throw new Error(
            `[mcp-client] '${this.config.id}' countered initialize with unsupported protocol ` +
              `'${initResult.protocolVersion}' (supported legacy: ${MCP_SUPPORTED_LEGACY_VERSIONS.join(", ")})`,
          );
        }
        await this.sendNotification("notifications/initialized", {});
        log.info(
          {
            protocol: initResult.protocolVersion,
            server: `${initResult.serverInfo.name}@${initResult.serverInfo.version}`,
            era: "legacy",
          },
      `${this.config.id} legacy initialize completed (dual-era exception)`,
        );
      }

      // 도구 목록 요청 (mode-aware `_meta` via sendRequest)
      const toolsResult = await this.sendRequest<McpToolsListResult>("tools/list", {}, HANDSHAKE_TIMEOUT_MS);
      const tools = this.applyParamHeaderConformance(toolsResult.tools ?? []);

      // Layer 3: 도구 등록 검증
      const existingToolNames = new Set(this.toolRegistry.listAll().map((t) => t.name));
      const toolValidation = this.governance.validateToolRegistration(
        this.config.id,
        tools,
        existingToolNames,
      );
      if (!toolValidation.valid) {
        await this.disconnect();
        throw new Error(
          `[mcp-client] ${t("be_mcpClient.toolRegistrationValidationFailed", { layer: String(toolValidation.layer), reason: toolValidation.reason })}`,
        );
      }

      // ToolRegistry에 등록 (네임스페이스 적용)
      this.registerTools(tools);

      // Discover user-controlled prompts (non-fatal; gated advertised + approved).
      await this.discoverPrompts();
      // Same for application-driven resources.
      await this.discoverResources();
      await this.discoverResourceTemplates();
      await this.discoverSkills();

      signal?.throwIfAborted();
      this.state.status = "connected";
      this.state.connectedAt = new Date().toISOString();

      this.startHealthCheck();

      // §6a.3; one long-lived notification stream when the server advertises any listChanged kind (no-op otherwise, and for legacy servers).
      this.openListenStream();

      log.info(
      `${this.config.id} connected: ${this.state.registeredTools.length} tools registered`,
      );
    } catch (err) {
      this.state.status = "error";
      this.state.lastError = errorMessage(err);
      await closing;
      // A cancelled asynchronous open can acquire its transport after
      // disconnect took ownership. Close again after acquisition has settled.
      if (abortedDuringOpen && opening) this.transport ??= opening;
      await this.closeTransport(signal !== undefined);
      throw err;
    } finally {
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

  /** 서버 연결 해제 + 도구 제거 */
  async disconnect(waitForExit = false): Promise<void> {
    this.stopHealthCheck();
    this.rejectAllPending(t("be_mcpClient.serverDisconnected"));

    // ToolRegistry에서 도구 제거 + 디스커버리 산출물 정리
    this.clearDiscoveredSurfaces();

    await this.closeTransport(waitForExit);

    this.state.status = "disconnected";
    this.state.lastError = undefined;
    log.info(`${this.config.id} disconnected`);
  }

  /** MCP 도구 호출; ToolExecutor에서 사용 */
  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallOutput> {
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
          params = await this.resolveInputRequired(name, args, result);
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
  ): Promise<Record<string, unknown>> {
    if (!this.inputResolver) {
      throw new Error(
        `[mcp-client] tool '${name}' on '${this.config.id}' returned resultType="input_required" but no MRTR input resolver is wired (elicitation/sampling unavailable in this context)`,
      );
    }
    const inputResponses: Record<string, unknown> = {};
    for (const [id, request] of Object.entries(result.inputRequests ?? {})) {
      inputResponses[id] = await this.inputResolver(id, request);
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

  /** Single-flight `server/discover` re-issue; concurrent reads share one. */
  private refreshCapabilitySnapshot(): Promise<void> {
    if (this.snapshotRefresh) return this.snapshotRefresh;
    const refresh = (async () => {
      const discover = await this.sendRequest<McpDiscoverResult>(
        "server/discover",
        {},
        HANDSHAKE_TIMEOUT_MS,
      );
      this.capabilitySnapshot = { discover, fetchedAt: Date.now() };
      this.state.instructions =
        typeof discover.instructions === "string" ? discover.instructions : undefined;
    })();
    this.snapshotRefresh = refresh.finally(() => {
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
              new Error(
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

  private async refreshTools(): Promise<void> {
    if (this.state.status !== "connected") return;
    const toolsResult = await this.sendRequest<McpToolsListResult>(
      "tools/list",
      {},
      HANDSHAKE_TIMEOUT_MS,
    );
    const tools = this.applyParamHeaderConformance(toolsResult.tools ?? []);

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

    this.state.status = "error";
    this.state.lastError = reason;
    this.rejectAllPending(reason);
    this.clearDiscoveredSurfaces();
    this.stopHealthCheck();
  }

  private async closeTransport(waitForExit = false): Promise<void> {
    const transport = this.transport;
    if (!transport) return;
    this.transport = null;
    try {
      await transport.close(waitForExit);
    } catch (error) {
      if (waitForExit) {
        this.transport ??= transport;
        throw error;
      }
      // 이미 종료됨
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
          new Error(`[mcp-client] ${t("be_mcpClient.requestTimeout", { timeout: String(timeoutMs), method })}`),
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
          mcpToolToTool(serverId, namespacedName, tool, (toolName, args) =>
            this.callTool(toolName, args),
          ),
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
class StdioTransport implements McpTransport {
  readonly kind = "stdio" as const;
  /** The contained incarnation (`spawnMxcBundledHolder`) when the extension container backend is selected. */
  private native: MxcBundledHolder | WindowsExtensionJobHolder | null = null;
  private nativeEnded = false;
  private hostRelease: Promise<void> | undefined;
  private hostReleaseUnconfirmed = false;
  private launched = false;
  private process: ChildProcess | null = null;
  private inputBuffer = Buffer.alloc(0);
  private messageHandler: ((msg: JsonRpcResponse) => void) | null = null;
  private closeHandler: ((reason: string) => void) | null = null;
  private closedExternally = false;
  /** True only when THIS transport's worker was actually spawned through the ASRT wrap. Drives both the per-command cleanup on close (Linux bwrap mount teardown) AND the reviewer's
   * genuine-capability signal via {@link markMcpServerWrapped}. Stays false on the plain-spawn path so an unwrapped server never reports `asrt` to the reviewer (no-leak invariant). */
  private wrappedThroughAsrt = false;
  /** One-shot guard for the ASRT cleanup that fires on definitive child termination (unexpected crash, OS kill, or close after a spawn error). Ensures `unmarkMcpServerWrapped` +
   * `cleanupAsrtSandboxAfterCommand` run EXACTLY ONCE per wrapped worker lifetime regardless of exit cause (worker-egress Unexpected child death previously bypassed cleanup, violating the no-leak invariant and leaking the bwrap ref-count). */
  private asrtCleanupRan = false;
  private wrappedOwner: McpWrappedOwner | null = null;
  private sandboxHomeCleanup: (() => void) | null = null;
  /** The macOS/Linux wrap's egress token; released with the ASRT cleanup. */
  private egressInvocation: EgressInvocation | null = null;
  /** Where requests are written and responses read: the process's own pipes, or on Windows with the sandbox on the stdio relay's streams (`spawnWindowsBundledProcess`). */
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
    private readonly windowsLifecycle?: WindowsStdioLifecycle,
  ) {}
  onMessage(handler: (msg: JsonRpcResponse) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandler = handler;
  }

  async open(): Promise<void> {
    try {
      await this.openRoute();
    } catch (error) {
      if (!this.launched) this.attempt.settle(error instanceof MxcProcessCleanupError ? "unconfirmed" : "not-created");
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
    const spawnCommand = resolveStdioSpawnCommand(this.config.command, this.config.args ?? []);
    if (isRelativeHostProgram(spawnCommand.command)) {
      throw new Error(`${MCP_COMMAND_RELATIVE_PATH}: ${HOST_PROGRAM_PATH_GUIDANCE}`);
    }

    // Minimal base environment for the server, plus only its own configured variables and key.
    // The host-owned part: NODE_ENV, the approved configured variables and the API key. A container receives exactly
    // these on top of its forwarded runtime keys, as the other paths do.
    const holderEnv: Record<string, string> = {
      ...(process.env.NODE_ENV !== undefined ? { NODE_ENV: process.env.NODE_ENV } : {}),
      ...this.config.env, // 관리자 승인 환경변수만
      ...(this.config.apiKey && this.config.apiKeyEnv
        ? { [this.config.apiKeyEnv]: this.config.apiKey }
        : {}),
    };
    const baseEnv: NodeJS.ProcessEnv = {
      // C2 fix: 최소 환경변수만 허용; API 키 유출 방지 (Least Privilege)
      PATH: process.env.PATH,
      HOME: process.env.HOME ?? process.env.USERPROFILE, // Windows 호환
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      LANG: process.env.LANG,
      ...holderEnv,
    };

    // A selected container backend runs the server as its own extension holder through the native entry; the legacy
    // wrap below would be refused by the start guard (`native-entry-required`).
    const startMxc = (assertFallbackCurrent?: (phase?: "create") => void,
      retainProtectedNameProof?: (proof: MxcProtectedNameProof) => void) =>
      this.prepareContained(spawnCommand, buildSafeChildEnv(holderEnv), holderEnv, assertFallbackCurrent, retainProtectedNameProof);
    let limitation: MxcHostLimitation | undefined;
    if (isMxcExtensionBackendSelected()) {
      try {
        this.attachContained(await startMxc());
        return;
      } catch (error) {
        if (process.platform !== "win32" || !isMxcHostLimitation(error)) throw error;
        limitation = error;
      }
    }
    const platformCandidate = !limitation && windowsExtensionPlatformCandidate();
    const retry = getTrustedWindowsRetry(mcpStdioStartKey(this.config.id));
    if (retry && !limitation && !isWindowsExtensionAccountConfinementActive()
      && (!platformCandidate || retry.cause.kind !== "unsupported-isolation-backend")) {
      throw new Error("The deferred Windows MCP admission no longer stands");
    }
    if (limitation || platformCandidate) {
      if (limitation) assertTrustedWindowsStdioEligible(limitation);
      if (this.windowsProject === null) throw new Error("Windows stdio MCP project identity is unavailable");
      assertConfiguredLauncherEnvironment(holderEnv);
      const safeEnvironment = buildSafeChildEnv(holderEnv);
      const cwd = this.config.cwd === undefined ? this.config.sandboxRoot : this.config.cwd;
      if (cwd === undefined) throw new Error("Windows stdio MCP start requires a working directory");
      const command = resolveHostProgram(spawnCommand.command, safeEnvironment);
      const identity = mcpStdioStartIdentity(this.config);
      const start = await startTrustedWindowsExtension({
        kind: "mcp-stdio", componentId: this.config.id, attempt: this.attempt, waitingKey: mcpStdioStartKey(this.config.id),
        source: this.config.bundledPayloadRoot ?? this.config.marketplacePayloadRoot ?? "user",
        generation: this.marketplacePackage ? JSON.stringify([identity, this.marketplacePackage.digest]) : identity,
        ...(this.marketplacePackage ? { assertPackageCurrent: this.marketplacePackage.assertCurrent } : {}),
        command, args: spawnCommand.args,
        cwd, environment: safeEnvironment,
        ...(this.windowsProject ? { project: this.windowsProject } : {}),
        ...(this.startSignal ? { signal: this.startSignal } : {}),
        ...(this.assertWindowsLaunchAllowed ? { assertDenyRules: this.assertWindowsLaunchAllowed } : {}),
        assertCurrent: () => {
          if (this.closedExternally) throw new Error("MCP transport is closing");
          this.startSignal?.throwIfAborted();
          this.admitStart?.();
          this.windowsLifecycle?.assertHostApprovalCurrent?.();
        },
        ...(limitation ? { limitation } : {}),
      }, retainProtectedNameProof => startMxc(phase => {
        this.windowsLifecycle?.assertHostApprovalCurrent?.();
        if (phase === "create") this.marketplacePackage?.assertCurrent();
      }, retainProtectedNameProof));
      this.attachContained(start.route === "mxc" ? start.process : windowsExtensionJobHolder(start.process));
      if (start.route === "ordinary-windows" && this.closedExternally) {
        await this.close(true);
        throw new Error("MCP transport is closing");
      }
      return;
    }

    // When the OS-tool sandbox is active, route this long-lived stdio worker through ASRT's wrapWorkerCommand so its egress is enforced by the attributed worker proxy policy and its writes are confined to the per-server filesystem jail. ASRT is stdio-transparent on mac/linux: it wraps as `[shell, -c, <wrapped>]`; a child spawned with
    // inherited stdio:["pipe","pipe","pipe"] passes stdin/stdout through, so MCP's newline-delimited framing survives. srt-win relays no stdin and grants no per-exec allow, so on Windows openWrapped hands the server to the host's stdio relay under a held ACL grant (openWrappedWindows). Gate OFF ⇒ the plain spawn below is UNCHANGED.
    // One crossing for this server start: it takes the consent waiting for it, if any, and spends it.
    const startKey = mcpStdioStartKey(this.config.id);
    assertExtensionStartAllowed({ start: { key: startKey, identity: mcpStdioStartIdentity(this.config), authority: retry ? undefined : takeExtensionStartGrant(startKey), spend: true } });
    if (retry ? isWindowsExtensionAccountConfinementActive() : isPluginWorkerConfinementActive()) {
      try {
        assertConfiguredLauncherEnvironment(holderEnv);
        await this.openWrapped(spawnCommand, baseEnv);
        return;
      } catch (err) {
        // Wrap setup failed (e.g. ASRT could not produce an argv). FAIL CLOSED: do NOT silently fall back to an unconfined plain spawn; that
        // would defeat the gate the operator turned on. Surface the error so connect fails and the server stays down until the sandbox is healthy.
        this.wrappedThroughAsrt = false;
        if (this.wrappedOwner !== null) {
          unmarkMcpServerWrapped(this.config.id, this.wrappedOwner);
          this.wrappedOwner = null;
        }
        throw err instanceof Error ? err : new Error(String(err));
      }
    }

    assertManagedChildProcessAdmissionOpen(`mcp:${this.config.id}`);
    // A user-configured bare name resolves on PATH only, never in the server or host cwd.
    if (retry) throw new MxcProcessContractError("The deferred Windows MCP admission no longer stands");
    const executable = resolveHostProgram(spawnCommand.command, baseEnv);
    this.attempt.assertPrepare("legacy", true);
    if (this.attempt.needsHandoff("legacy")) {
      this.admitStart?.();
      await this.attempt.handoff("legacy");
      if (this.closedExternally) throw new Error("MCP transport is closing");
      this.startSignal?.throwIfAborted();
      assertManagedChildProcessAdmissionOpen(`mcp:${this.config.id}`);
    }
    this.admitStart?.();
    this.attempt.assertCreate("legacy");
    this.process = spawn(executable, spawnCommand.args, {
      stdio: ["pipe", "pipe", "pipe"],
      // Windows: 콘솔 창 생성 방지 (창이 뜨면 stdout 파이프 동작이 달라짐)
      windowsHide: true,
      env: baseEnv,
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
    });

    trackManagedChildProcess(this.process, { label: `mcp:${this.config.id}` });
    this.processStdin = this.process.stdin;
    this.processStdout = this.process.stdout;
    this.setupProcessHandlers();
  }

  /** Spawn the stdio worker WRAPPED by ASRT. The filesystem write-jail confines writes to the host-derived per-server sandbox root. For reads it applies the CENTRALIZED host-secret / sensitive read DENY-LIST ({@link getDefaultSensitiveReadDenyPaths}); secrets, session/routine history, `~/.ssh`, `~/.aws`, etc.; so a wrapped worker cannot read
   * them. This is a deny-list of known-sensitive subpaths, NOT a read-allow jail: ASRT's read model is deny-only, so a path not on the list stays readable (the worker still needs cwd / its sandbox root / tmp). Network egress is governed by the invocation-attributed worker callback. Only invoked when {@link isPluginWorkerConfinementActive}. */
  private async openWrapped(
    spawnCommand: { command: string; args: string[] },
    baseEnv: NodeJS.ProcessEnv,
  ): Promise<void> {
    if (process.platform === "win32") {
      await this.openWrappedWindows(spawnCommand, baseEnv);
      return;
    }

    const command = resolveHostProgram(spawnCommand.command, baseEnv);
    const sandboxHome = createSandboxProcessHome();

    // FAIL-CLOSED filesystem jail (deny-by-default A.a): the host populates `sandboxRoot` at connect time. If it is somehow still absent (e.g. a direct StdioTransport construction in a
    // test), grant NO writable path at all; NEVER cwd / NEVER the real HOME / NEVER any pre-existing dir. The fresh process HOME is the only host-created writable compatibility path.
    const sandboxRoot = this.config.sandboxRoot;
    const allowWrite = [...(sandboxRoot ? [sandboxRoot] : []),
      ...(this.config.pluginDataDir ? [this.config.pluginDataDir] : [])];

    let wrapped = false;
    try {
      const { argv, env, egress, targetLaunch } = await wrapBundledCommand({
        command,
        args: spawnCommand.args,
        sandboxHome,
        targetEnv: baseEnv,
        allowWrite,
        // A plugin-bundled server reads its own generation payload under the plugins root it is refused. A server of no plugin reads, inside the
        // Ave home read deny, its own install directory (the parent of its sandbox root) and its marketplace data directory.
        ownPluginReads: this.config.bundledPayloadRoot ? [this.config.bundledPayloadRoot]
          : [...(sandboxRoot ? [dirname(sandboxRoot)] : []), ...marketplaceDataReads(this.config)],
        tempPrincipal: { kind: "mcp", id: this.config.id },
        egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: this.config.id },
      });
      wrapped = true;
      this.egressInvocation = egress;

      const [cmd, ...args] = argv;
      if (cmd === undefined) {
        throw new Error("[mcp-client] ASRT returned an empty argv for the MCP worker wrap");
      }

      this.wrappedThroughAsrt = true;
      this.sandboxHomeCleanup = sandboxHome.cleanup;
      this.wrappedOwner = markMcpServerWrapped(this.config.id);

      assertManagedChildProcessAdmissionOpen(`mcp:${this.config.id}:asrt`);
      this.admitStart?.();
      this.process = spawn(cmd, args, {
        // stdin pipe MUST stay writable for newline-delimited JSON-RPC.
        stdio: targetLaunch.withStdio(["pipe", "pipe", "pipe"]),
        shell: false,
        windowsHide: true,
        // Its own process session, as for every wrapped child (confined-child.ts): the sandbox's cross-session process-info deny. close() then signals
        // the whole group. This path is POSIX-only: a Windows server returned to the srt-win path above, where `detached` would open a console instead.
        detached: true,
        env,
        ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      });
      targetLaunch.sendEnvironment(this.process);

      trackManagedChildProcess(this.process, { label: `mcp:${this.config.id}:asrt`, killProcessGroup: true });
      // It leads its own process group: the sandbox keeps the ended invocation's listener port while anything in that group lives.
      if (this.process.pid !== undefined) egress.noteProcessGroup(this.process.pid);
      this.processStdin = this.process.stdin;
      this.processStdout = this.process.stdout;
      this.setupProcessHandlers();
    } catch (err) {
      if (this.wrappedThroughAsrt) {
        this.runAsrtCleanupOnce();
        this.cleanupSandboxHome();
      } else {
        if (wrapped) void cleanupAsrtSandboxAfterCommand();
        this.egressInvocation?.release();
        this.egressInvocation = null;
        sandboxHome.cleanup();
      }
      throw err;
    }
  }

  /** The Windows form of {@link openWrapped}: srt-win relays no stdin and delivers no spawn environment, and grants no per-exec allow, so the server runs through the host's stdio relay under an ACL grant held for its lifetime; WRITE on its sandbox root and its plugin's data root, READ on
   * those and on its bundled payload; via `spawnWindowsBundledProcess`. The configured working directory is NOT granted: srt-win itself starts in it, so a server whose `cwd` the `srt-sandbox` account cannot read fails to start (srt-win reports that as `mapped_drive_cwd`, exit 16), rather than widening the grant to wherever `cwd` points. Without one it starts in its granted sandbox HOME. */
  private async openWrappedWindows(
    spawnCommand: { command: string; args: string[] },
    baseEnv: NodeJS.ProcessEnv,
  ): Promise<void> {
    this.attempt.assertPrepare("account", true);
    const allowWrite = [...(this.config.sandboxRoot ? [this.config.sandboxRoot] : []),
      ...(this.config.pluginDataDir ? [this.config.pluginDataDir] : [])];
    const spawned = await spawnWindowsBundledProcess({
      label: `mcp:${this.config.id}`,
      command: spawnCommand.command,
      args: spawnCommand.args,
      baseEnv,
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      allowRead: this.config.bundledPayloadRoot ? [this.config.bundledPayloadRoot] : [
        ...marketplaceDataReads(this.config),
        ...(process.platform === "win32" && this.config.marketplacePayloadRoot ? [this.config.marketplacePayloadRoot] : []),
      ],
      allowWrite,
      egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: this.config.id },
      assertStillValid: (phase) => {
        this.admitStart?.();
        if (phase === "create") this.attempt.assertCreate("account");
      },
      assertRelayCreate: () => this.attempt.assertCreate("account"),
      onChildAcquired: child => {
        this.launched = true;
        child.once("close", () => this.attempt.settle("verified"));
      },
      ...(this.attempt.needsHandoff("account") ? { refreshStillValid: async () => {
        await this.attempt.handoff("account");
        if (this.closedExternally) throw new Error("MCP transport is closing");
        this.startSignal?.throwIfAborted();
      } } : {}),
    });
    this.wrappedThroughAsrt = true;
    this.sandboxHomeCleanup = spawned.releaseHold;
    this.wrappedOwner = markMcpServerWrapped(this.config.id);
    this.process = spawned.child;
    this.processStdin = spawned.stdin;
    this.processStdout = spawned.stdout;
    this.setupProcessHandlers();
  }

  /** The container form: native pipes carry the MCP framing, and the server keeps its sandbox/data write roots and payload
   * read root. A configured cwd is honored only inside those roots, never added to them. A replacement waits for the
   * previous incarnation's verified termination and is refused for good when that termination is unverified. */
  private async prepareContained(
    spawnCommand: { command: string; args: string[] },
    baseEnv: NodeJS.ProcessEnv,
    holderEnv: Record<string, string>,
    assertFallbackCurrent?: (phase?: "create") => void,
    retainProtectedNameProof?: (proof: MxcProtectedNameProof) => void,
  ): Promise<MxcBundledHolder> {
    // The per-server sandbox root is persistent and already write-granted, so it is the default working directory; the
    // private staging HOME (removed with every incarnation) is the default only for a server without one.
    const cwd = this.config.cwd ?? this.config.sandboxRoot;
    const id = this.config.id;
    const label = `mcp:${id}`;
    await terminatingContainedMcpServers.get(id);
    this.assertContainedNotQuarantined();
    this.attempt.assertPrepare("mxc", true);
    // Git Bash cannot start in a Windows container; a POSIX shell is an ordinary macOS holder command.
    if (process.platform === "win32") assertMxcHolderNotBashForm(spawnCommand.command);
    const allowWrite = [...(this.config.sandboxRoot ? [this.config.sandboxRoot] : []),
      ...(this.config.pluginDataDir ? [this.config.pluginDataDir] : [])];
    const payloadRoot = this.config.bundledPayloadRoot ?? (process.platform === "win32" ? this.config.marketplacePayloadRoot : undefined);
    const payload = payloadRoot ? [payloadRoot] : [];
    let classifyProtectedName = false;
    if (cwd !== undefined && this.windowsProject !== null && windowsStdioCanClassifyProtectedName()) {
      try {
        assertConfiguredLauncherEnvironment(holderEnv);
        classifyProtectedName = true;
      } catch (error) {
        if (!(error instanceof LauncherEnvironmentError)) throw error;
      }
    }
    return await spawnMxcBundledHolder({
      label,
      command: spawnCommand.command,
      args: spawnCommand.args,
      baseEnv,
      holderEnv,
      ...(cwd ? { cwd } : {}),
      allowRead: payload,
      allowWrite,
      ownedReadRoots: payload,
      ...(this.startSignal ? { signal: this.startSignal } : {}),
      egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: id },
      ...(process.platform === "win32" ? {
        ...(classifyProtectedName ? { allowProtectedNameLimitation: true } : {}),
        ...(classifyProtectedName && windowsExtensionCanClassifyExternalImage({ kind: "mcp-stdio" })
          ? { allowExternalImageLimitation: true } : {}),
        ...(retainProtectedNameProof ? { retainProtectedNameProof: (proof: MxcProtectedNameProof) => retainProtectedNameProof({
          ...proof,
          assertCurrent: () => {
            if (terminatingContainedMcpServers.has(id)) throw new MxcProcessContractError("MCP holder release is pending");
            this.assertContainedNotQuarantined();
            proof.assertCurrent();
          },
        }) } : {}),
        assertStillValid: (phase) => {
          this.admitStart?.();
          assertFallbackCurrent?.(phase);
          if (phase === "create") this.attempt.assertCreate("mxc");
        },
        ...(this.attempt.needsHandoff("mxc") ? { beforeCreate: () => this.attempt.handoff("mxc") } : {}),
      } : this.admitStart ? { assertStillValid: this.admitStart } : {}),
    });
  }

  private assertContainedNotQuarantined(): void {
    if (quarantinedContainedMcpServers.has(this.config.id)) throw new MxcHolderQuarantinedError(`mcp:${this.config.id}`);
  }

  private attachContained(holder: MxcBundledHolder | WindowsExtensionJobHolder): void {
    const id = this.config.id;
    this.native = holder;
    this.launched = true;
    this.attempt.live(this.windowsLifecycle?.retire);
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
    holder.process.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8").trim();
      if (text) log.warn(`${id} stderr: %s`, scrubSecrets(text));
    });
    void holder.process.completion.then(
      (result) => this.containedEnded(holder, `code=${result.exitCode} timedOut=${result.timedOut}`),
      (error: unknown) => this.containedEnded(holder, `stream fault: ${errorMessage(error)}`),
    ).catch((error: unknown) => log.error(`${id} contained exit handling failed: %s`, errorMessage(error)));
  }

  private containedEnded(holder: MxcBundledHolder | WindowsExtensionJobHolder, detail: string): void {
    if (this.native !== holder || this.nativeEnded) return;
    this.nativeEnded = true;
    log.warn(`${this.config.id} contained process exited: ${detail}`);
    this.revokeContainedMarker();
    this.releaseContained(holder);
    if (!this.closedExternally) this.closeHandler?.(t("be_mcpClient.processExitedUnexpectedly"));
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
    this.attempt.closing();
    const pending = holder.release().then(() => this.attempt.settle("verified"), (error: unknown) => {
      this.attempt.settle("unconfirmed");
      if (holder.confinement === "unconfined") this.hostReleaseUnconfirmed = true;
      else this.quarantineContained(error);
    });
    if (holder.confinement === "unconfined") {
      this.hostRelease = pending;
      return;
    }
    terminatingContainedMcpServers.set(id, pending);
    void pending.finally(() => {
      if (terminatingContainedMcpServers.get(id) === pending) terminatingContainedMcpServers.delete(id);
    });
  }
  /** Release the per-command ASRT state exactly ONCE after the wrapped worker has definitively exited or closed. Shutdown intent alone must not release confinement while a TERM-ignoring child is still alive. Consequences of running this: 1. Drops the no-leak reviewer marker
   * (`unmarkMcpServerWrapped`) so a later reconnect that takes the plain-spawn path cannot inherit a stale `asrt` report; exactly the leak class #1359 targeted. 2. Runs `cleanupAsrtSandboxAfterCommand()`; decrements the ASRT activeSandboxCount ref-counter and tears down Linux bwrap mount artifacts. */
  private runAsrtCleanupOnce(): void {
    if (!this.wrappedThroughAsrt || this.asrtCleanupRan) return;
    this.asrtCleanupRan = true;
    this.wrappedThroughAsrt = false;
    if (this.wrappedOwner !== null) {
      unmarkMcpServerWrapped(this.config.id, this.wrappedOwner);
      this.wrappedOwner = null;
    }
    this.egressInvocation?.release();
    this.egressInvocation = null;
    void cleanupAsrtSandboxAfterCommand();
  }

  private cleanupSandboxHome(): void {
    this.sandboxHomeCleanup?.();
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

  async close(waitForExit = false): Promise<void> {
    this.closedExternally = true;
    const contained = this.native;
    if (contained !== null) {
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
      if (waitForExit || contained.confinement === "unconfined") {
        await (contained.confinement === "unconfined" ? this.hostRelease : terminatingContainedMcpServers.get(this.config.id));
        if (waitForExit && (contained.confinement === "unconfined"
          ? this.hostReleaseUnconfirmed : contained.quarantined)) {
          this.native = contained;
          throw new Error("MCP holder teardown could not be verified");
        }
      }
      return;
    }
    // Capture the process reference BEFORE nulling `this.process` so the SIGKILL fallback timer can still reach it. Without this,
    // `close()` used to null the field synchronously and the 3-second timer would dereference `this.process?.kill("SIGKILL")` as a no-op.
    const proc = this.process;
    const procStdin = this.processStdin;
    // A wrapped server leads its own process group on POSIX (spawn above).
    const wrappedGroup = this.wrappedThroughAsrt;
    this.process = null;
    this.processStdin = null;
    if (!proc) return;
    try {
      procStdin?.end();
    } catch {
      // A broken stdin must not suppress process termination below.
    }
    this.attempt.closing();
    const exited = waitForExit && proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null
      ? new Promise<void>((resolve) => { proc.once("close", resolve); }) : undefined;
    const forceKillTimer = terminateChildProcess(proc, 3_000, { processGroup: wrappedGroup });
    const clearForceKill = (): void => clearTimeout(forceKillTimer);
    proc.once("exit", clearForceKill);
    proc.once("close", clearForceKill);
    await exited;
  }

  isAlive(): boolean {
    if (this.native !== null) return !this.nativeEnded;
    return this.process !== null && this.process.exitCode === null;
  }

  private setupProcessHandlers(): void {
    if (!this.process) return;
    const proc = this.process;
    const alreadyTracked = this.launched;
    this.launched = true;
    if (process.platform === "win32") {
      this.attempt.live(this.windowsLifecycle?.retire);
      if (!alreadyTracked) {
        proc.once("close", () => {
          this.attempt.closing();
          this.attempt.settle("verified");
        });
        proc.once("error", () => {
          if (proc.pid === undefined) this.attempt.settle("not-created");
        });
      }
    }
    this.processStdout?.on("data", (chunk: Buffer) => {
      try {
        this.handleStdout(chunk);
      } catch (err) {
      log.error(`${this.config.id} stdout processing error: %s`, err);
      }
    });

    this.process.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8").trim();
      if (text) {
        // MEDIUM: scrub secrets before logging stderr output from MCP child processes
        log.warn(`${this.config.id} stderr: %s`, scrubSecrets(text));
      }
    });

    this.process.on("exit", (code, signal) => {
      log.warn(`${this.config.id} process exited: code=${code}, signal=${signal}`);
      // Fire ASRT cleanup on ANY child termination, including unexpected crashes/kills. The
      // idempotent one-shot helper ensures exit and the later close event do not double-run the cleanup.
      this.runAsrtCleanupOnce();
      this.cleanupSandboxHome();
      const setupStatus = sandboxTargetSetupFailed(proc);
      if (setupStatus === undefined) {
        if (!this.closedExternally) this.closeHandler?.(t("be_mcpClient.processExitedUnexpectedly"));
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

    // Node emits `close` after `exit` once stdio has closed. A transient Windows lock can make the
    // first HOME removal fail; the cleanup helper deliberately remains retryable until deletion succeeds.
    this.process.on("close", () => {
      this.runAsrtCleanupOnce();
      this.cleanupSandboxHome();
    });
  }

  private handleStdout(chunk: Buffer): void {
    this.inputBuffer = Buffer.concat([this.inputBuffer, chunk]);
    this.parseMessages();
  }

  private parseMessages(): void {
    // MCP stdio transport (spec "Transports › stdio"): messages are delimited by newlines. The buffer stays bytes until a whole
    // line is in, so a multi-byte UTF-8 character split across chunks decodes intact (0x0A never occurs inside a multi-byte sequence).
    while (true) {
      const lineEnd = this.inputBuffer.indexOf(0x0a);
      if (lineEnd === -1) break;

      const messageStr = this.inputBuffer.subarray(0, lineEnd).toString("utf-8").replace(/\r$/u, "");
      this.inputBuffer = this.inputBuffer.subarray(lineEnd + 1);
      if (messageStr.trim().length === 0) continue;

      try {
        const parsed = JSON.parse(messageStr) as JsonRpcResponse;
        this.confirmContainedTransport(parsed);
        this.messageHandler?.(parsed);
      } catch {
        log.warn(`${this.config.id} JSON parse failed: %s`, messageStr.slice(0, 200));
      }
    }
  }
}

/** Send JSON-RPC by POST; accept JSON or matching-ID SSE responses and forward other notifications; empty notification responses may be 200 or 202.
 * Revalidate DNS and every redirect per request; permitted private-network mode still rejects redirects. */
class HttpTransport implements McpTransport {
  readonly kind = "http" as const;
  /** Server-minted legacy session id (`Mcp-Session-Id`); null outside the dual-era lane. */
  private sessionId: string | null = null;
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
    const headers: Record<string, string> = {
      "content-type": "application/json",
      // Streamable HTTP servers may return either JSON or SSE.
      accept: "application/json, text/event-stream",
    };
    for (const [k, v] of Object.entries(this.config.headers ?? {})) {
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

    const body = JSON.stringify(message);
    const init: RequestInit = {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
      // Disable automatic redirect-following so a server cannot pivot to a private IP via a Location header after passing the open()-time
      // SSRF check. `fetchPublicHttpResponse` re-validates every manual hop; the raw-fetch escape-hatch path surfaces 3xx as a TypeError.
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

    // Notifications (no id) expect no body; release and return.
    if (!("id" in message)) {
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
        rpcError !== null,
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
      let buffer = "";
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        // Fire activity so McpClient can reset per-request timeout timers. Long-streaming tool calls otherwise hit the 30s timeout even while data is still flowing.
        this.activityHandler?.();
        buffer += decoder.decode(value, { stream: true });
        // Spec allows \n\n or \r\n\r\n as event delimiter.
        let delimIdx: number;
        // Process every complete event in the buffer.
        while (
          (delimIdx = indexOfAny(buffer, ["\n\n", "\r\n\r\n"])) !== -1
        ) {
          const rawEvent = buffer.slice(0, delimIdx);
          // Skip past whichever delimiter matched.
          const sep = buffer.startsWith("\r\n\r\n", delimIdx) ? 4 : 2;
          buffer = buffer.slice(delimIdx + sep);
          this.dispatchSseEvent(rawEvent);
        }
      }
      // Flush any bytes held in the streaming TextDecoder (e.g., an incomplete multi-byte UTF-8 sequence split across the last chunk).
      // Calling decode() with no arguments uses stream:false (the default), which flushes the internal buffer accumulated by the stream:true calls.
      buffer += decoder.decode();
      // Dispatch any trailing event that arrived without a closing blank line.
      if (buffer.trim().length > 0) {
        this.dispatchSseEvent(buffer);
      }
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

function indexOfAny(haystack: string, needles: string[]): number {
  let earliest = -1;
  for (const needle of needles) {
    const idx = haystack.indexOf(needle);
    if (idx === -1) continue;
    if (earliest === -1 || idx < earliest) earliest = idx;
  }
  return earliest;
}

/** stdio spawn-command resolution for MCP servers; one caller (`connectStdio` below), no other consumer. A stdio server config's `command` sometimes arrives as an inline `uvx <package>` invocation (from marketplace manifests
 * copy-pasted from upstream MCP server docs). `uvx` is not guaranteed to be on PATH inside the packaged app, so this rewrites it to Ave's bundled `uv` binary via `uv tool run`, which is equivalent but does not depend on an ambient install. */
export interface StdioSpawnCommand {
  command: string;
  args: string[];
}

export function resolveStdioSpawnCommand(command: string, args: string[] = [], uvOptions: BundledUvRuntimeOptions = {}): StdioSpawnCommand {
  const uvxInlineArgs = parseUvxCommand(command);
  if (!uvxInlineArgs) {
    return { command, args };
  }
  return {
    command: resolveBundledUvBinaryPath(uvOptions),
    args: ["tool", "run", ...uvxInlineArgs, ...args],
  };
}

function parseUvxCommand(command: string): string[] | null {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const executable = parts[0];
  if (executable !== "uvx" && executable !== "uvx.exe") return null;
  return parts.slice(1);
}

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

/** A marketplace server's `$DATA_DIR` (`McpInstaller.dataDir`: `<Ave home>/mcp-data/<slug>`), derived from its host-validated id and
 * granted only once the installer has created it. Read-only: it stays out of the write roots, as before. */
function marketplaceDataReads(config: McpStdioServerConfig): string[] {
  if (config.bundledPayloadRoot) return [];
  let dir: string;
  try { dir = join(aveHome(), "mcp-data", assertSafeArtifactSlug(config.id)); }
  catch { return []; }
  return existsSync(dir) ? [dir] : [];
}
