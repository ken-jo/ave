// Keep subscription credentials, process transports, safe status projection, and shutdown within this main-process boundary.
import { SubscriptionProxyError } from "./subscription-proxy.js";
import { join } from "node:path";
import type { OpenOAuthLogin } from "./oauth-login.js";
import { claimPrivateOwnership } from "./codex-executable-location.js";
import type { StreamEvent, ToolSchema } from "../engine/llm/types.js";
import {
  ACP_SUBSCRIPTION_PROVIDER_IDS,
  type AcpSubscriptionProviderId,
  type AcpSubscriptionStatus,
  isAcpSubscriptionProviderId,
} from "../shared/acp-subscription.js";
import type { CodexSubscriptionStatus } from "../shared/codex-subscription.js";
import type { SubscriptionPlanUsageUpdate, SubscriptionPlanUsageWindow } from "../shared/subscription-plan-usage.js";
import { SubscriptionPlanUsageStore } from "./subscription-plan-usage-store.js";
import {
  DEFAULT_SUBSCRIPTION_RUNTIME_CAPABILITIES,
  MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH,
  isSubscriptionRuntimeId,
  isSubscriptionRuntimeProvableOnUse,
  normalizeSubscriptionUsageTelemetry,
  subscriptionRuntimeDescriptor,
  type SubscriptionChatRuntimeSelection,
  type SubscriptionConnectionState,
  type SubscriptionLoginMethod,
  type SubscriptionRuntimeErrorCode,
  type SubscriptionRuntimeId,
  type SubscriptionRuntimeModel,
  type SubscriptionRuntimeState,
  type SubscriptionRuntimeStatus,
  type SubscriptionRuntimeCapabilities,
  type SubscriptionUsageTelemetry,
} from "../shared/subscription-runtime.js";
import {
  ClaudeCodeSubscriptionClient,
  ClaudeCodeSubscriptionError,
  claudeCodeRuntimeDirectoryNames,
} from "./claude-code-subscription-client.js";
import { configuredClaudeCodeReleaseFetch } from "./claude-code-authenticity.js";
import { ClaudeCodeConversationRuntime } from "./claude-code-conversation-runtime.js";
import { createLogger } from "../lib/logger.js";
import { ClaudeCodeCacheMarks } from "./claude-code-stream.js";
import {
  CodexAppServerClient,
  CodexAppServerError,
} from "./codex-app-server-client.js";
import {
  isClaudeCodeSubscriptionProviderId,
  type ClaudeCodeSubscriptionStatus,
} from "../shared/claude-code-subscription.js";
import {
  CodexUserRuntimeError,
  CodexUserRuntimeLocator,
  type CodexUserRuntimeErrorCode,
} from "./codex-user-runtime.js";
import {
  CodexConversationRuntime,
  CodexConversationRuntimeError,
  type CodexConversationRuntimeOptions,
  type CodexConversationTokenUsage,
} from "./codex-conversation-runtime.js";
import { SubscriptionAnswerText, type SubscriptionAnswerEvent } from "./subscription-answer-text.js";
import { SUBSCRIPTION_SERVICE_FAILURE_CODES } from "./subscription-service-failure.js";
import { isRecord } from "../shared/is-record.js";
import { readAnswer, SubscriptionCallRound } from "./subscription-call-round.js";
import { SubscriptionEventQueue } from "./subscription-event-queue.js";
import { SubscriptionToolBridge } from "./subscription-tool-bridge.js";
import { catalogChatModelIds } from "../shared/model-catalog/vendor-models.js";
import {
  AcpSubscriptionRuntimeClient,
  AcpSubscriptionRuntimeError,
} from "./acp-subscription-runtime-client.js";
import {
  acpSubscriptionRuntimeDirectoryNames,
  ensureAcpSubscriptionNativePolicy,
  AcpSubscriptionRuntimeConfigStore,
  type AcpSubscriptionMcpServerConfig,
  validateAcpSubscriptionMcpServerConfigs,
} from "./acp-subscription-runtime-config.js";
import {
  AcpSubscriptionSessionClient,
  AcpSubscriptionSessionError,
  type AcpSubscriptionHostRequestObservation,
  type AcpSubscriptionPromptHandle,
  type AcpSubscriptionSessionClientOptions,
  ACP_SUBSCRIPTION_IMAGE_ATTACHMENT_LIMITS,
} from "./acp-subscription-session-client.js";
import {
  openFeatureNamespace,
  type FeatureNamespaceHandle,
} from "./storage/feature-namespace.js";
import {
  projectedSubscriptionTransportDiagnosticsFromError,
  subscriptionTransportFailure,
  type SubscriptionTransportDiagnosticError,
} from "./subscription-transport-error-diagnostics.js";
import {
  DEFAULT_SUBSCRIPTION_IMAGE_ATTACHMENT_LIMITS,
  SubscriptionAttachmentTransportError,
  type SubscriptionPromptAttachment,
} from "./subscription-attachment-input.js";
import {
  ChatGptPlanRuntimeError,
  configuredChatGptPlanRuntimeDeps,
  createChatGptPlanRuntime,
  notConfiguredChatGptPlanStatus,
  type ChatGptPlanRuntime,
} from "./chatgpt-plan/runtime.js";

// Renderer input selects an allowlisted runtime ID only, never command, arguments, environment, home, or cwd.

type ClientMap = Record<AcpSubscriptionProviderId, AcpSubscriptionRuntimeClient>;

export interface AcpSubscriptionTextSession {
  readonly provider: AcpSubscriptionProviderId;
  streamTurn(
    text: string,
    abortSignal?: AbortSignal,
    attachments?: readonly SubscriptionPromptAttachment[],
    onToolAnnounced?: (id: string, tool: string, answerComplete: boolean) => void,
  ): AsyncIterable<StreamEvent>;
  cancelActiveTurn(): Promise<void>;
  stop(): Promise<void>;
}

export interface AcpSubscriptionTextSessionOptions {
  readonly onPlanUsage?: (windows: readonly SubscriptionPlanUsageWindow[]) => void;
  readonly onHostRequest?: (
    request: AcpSubscriptionHostRequestObservation,
  ) => void | Promise<void>;
  // The one main-process-created Ave MCP bridge for this session. It is runtime-validated and copied before the session factory receives it.
  readonly mcpServers?: readonly AcpSubscriptionMcpServerConfig[];
}

export interface AcpSubscriptionSessionTransport {
  start(): Promise<unknown>;
  startPrompt(input: {
    readonly text: string;
    readonly abortSignal?: AbortSignal;
    readonly attachments?: readonly SubscriptionPromptAttachment[];
    readonly onToolAnnounced?: (id: string, tool: string, answerComplete: boolean) => void;
  }): Promise<AcpSubscriptionPromptHandle>;
  cancelActivePrompt(): Promise<void>;
  stop(): Promise<void>;
}

export type AcpSubscriptionSessionClientFactory = (
  options: AcpSubscriptionSessionClientOptions,
) => AcpSubscriptionSessionTransport;

interface ResolvedAcpSubscriptionRuntimeRegistryOptions {
  readonly namespace: FeatureNamespaceHandle;
  readonly configStore: AcpSubscriptionRuntimeConfigStore;
  readonly clients: ClientMap;
  readonly sessionClientFactory: AcpSubscriptionSessionClientFactory;
}

export interface AcpSubscriptionRuntimeRegistryOptions {
  namespace?: FeatureNamespaceHandle;
  configStore?: AcpSubscriptionRuntimeConfigStore;
  clients?: ClientMap;
  sessionClientFactory?: AcpSubscriptionSessionClientFactory;
}

export class AcpSubscriptionRuntimeRegistry {
  private readonly namespace: FeatureNamespaceHandle;
  private readonly configStore: AcpSubscriptionRuntimeConfigStore;
  private readonly clients: ClientMap;
  private readonly sessionClientFactory: AcpSubscriptionSessionClientFactory;
  private readonly textSessions = new Set<AcpSubscriptionSessionTransport>();

  private constructor(options: ResolvedAcpSubscriptionRuntimeRegistryOptions) {
    this.namespace = options.namespace;
    this.configStore = options.configStore;
    this.clients = options.clients;
    this.sessionClientFactory = options.sessionClientFactory;
  }

  static async create(
    options: AcpSubscriptionRuntimeRegistryOptions = {},
  ): Promise<AcpSubscriptionRuntimeRegistry> {
    const namespace = options.namespace ?? openFeatureNamespace("subscription-runtimes", undefined, { role: "ordinary" });
    const configStore = options.configStore ?? new AcpSubscriptionRuntimeConfigStore(namespace);
    const sessionClientFactory: AcpSubscriptionSessionClientFactory = options.sessionClientFactory
      ?? ((sessionOptions) => new AcpSubscriptionSessionClient(sessionOptions));
    if (options.clients) {
      return new AcpSubscriptionRuntimeRegistry({
        namespace,
        configStore,
        clients: options.clients,
        sessionClientFactory,
      });
    }
    const executablePaths = await Promise.all(
      ACP_SUBSCRIPTION_PROVIDER_IDS.map((provider) => configStore.getExecutable(provider)),
    );
    const clients = {} as ClientMap;
    for (const [index, provider] of ACP_SUBSCRIPTION_PROVIDER_IDS.entries()) {
      const directories = acpSubscriptionRuntimeDirectoryNames(provider);
      clients[provider] = new AcpSubscriptionRuntimeClient({
        provider,
        runtimeHome: join(namespace.dir, directories.runtimeHome),
        workspaceDir: join(namespace.dir, directories.workspaceDir),
        runtimeTempDir: join(namespace.dir, directories.runtimeTempDir),
        executablePath: executablePaths[index] ?? null,
      });
    }
    return new AcpSubscriptionRuntimeRegistry({
      namespace,
      configStore,
      clients,
      sessionClientFactory,
    });
  }

  async getStatus(provider: AcpSubscriptionProviderId): Promise<AcpSubscriptionStatus> {
    return this.clients[provider].getStatus();
  }

  async setExecutable(provider: AcpSubscriptionProviderId, pickerPath: string): Promise<AcpSubscriptionStatus> {
    const client = this.clients[provider];
    const previous = client.getConfiguredExecutable();
    const status = await client.setExecutable(pickerPath);
    try {
      await this.configStore.setExecutable(provider, pickerPath);
    } catch (error) {
      if (previous) {
        await client.setExecutable(previous);
      } else {
        await client.clearExecutable();
      }
      throw error;
    }
    return status;
  }

  async forgetExecutable(provider: AcpSubscriptionProviderId): Promise<AcpSubscriptionStatus> {
    const client = this.clients[provider];
    const previous = client.getConfiguredExecutable();
    const status = await client.clearExecutable();
    try {
      await this.configStore.clearExecutable(provider);
    } catch (error) {
      if (previous) await client.setExecutable(previous);
      throw error;
    }
    return status;
  }

  // Keep ACP sessions and capabilities in the main process; permit at most the supplied host-owned MCP server.
  async openTextSession(
    provider: AcpSubscriptionProviderId,
    options: AcpSubscriptionTextSessionOptions = {},
  ): Promise<AcpSubscriptionTextSession> {
    const mcpServers = validateAcpSubscriptionMcpServerConfigs(options.mcpServers);
    const directories = await this.prepareRuntime(provider);
    const client = this.clients[provider];
    if (!client.getConfiguredExecutable()) throw new AcpSubscriptionRuntimeError("acp-runtime-not-configured");

    const session = this.sessionClientFactory({
      provider,
      resolveExecutable: () => client.checkedExecutable(),
      runtimeHome: directories.runtimeHome,
      workspaceDir: directories.workspaceDir,
      runtimeTempDir: directories.runtimeTempDir,
      onHostRequest: options.onHostRequest,
      onPlanUsage: options.onPlanUsage,
      mcpServers,
    });
    this.textSessions.add(session);
    try {
      await session.start();
    } catch (error) {
      this.textSessions.delete(session);
      try {
        await session.stop();
      } catch {
        // Preserve the stable session start failure rather than a cleanup error.
      }
      throw error;
    }

    let stopped = false;
    return Object.freeze({
      provider,
      async *streamTurn(
        text: string,
        abortSignal?: AbortSignal,
        attachments?: readonly SubscriptionPromptAttachment[],
        onToolAnnounced?: (id: string, tool: string, answerComplete: boolean) => void,
      ): AsyncIterable<StreamEvent> {
        const prompt = await session.startPrompt({ text, abortSignal, attachments, ...(onToolAnnounced ? { onToolAnnounced } : {}) });
        for await (const event of prompt.events) yield event;
        await prompt.completion;
      },
      cancelActiveTurn: () => session.cancelActivePrompt(),
      stop: async () => {
        if (stopped) return;
        stopped = true;
        this.textSessions.delete(session);
        await session.stop();
      },
    });
  }

  async verify(provider: AcpSubscriptionProviderId): Promise<AcpSubscriptionStatus> {
    await this.prepareRuntime(provider);
    return this.clients[provider].verify();
  }

  async startDeviceCodeLogin(provider: AcpSubscriptionProviderId): Promise<AcpSubscriptionStatus> {
    await this.prepareRuntime(provider);
    return this.clients[provider].startDeviceCodeLogin();
  }

  async openPendingVerificationUrl(
    provider: AcpSubscriptionProviderId,
    openAuthorizationUrl: OpenOAuthLogin,
  ): Promise<AcpSubscriptionStatus> {
    return this.clients[provider].openPendingVerificationUrl(openAuthorizationUrl);
  }

  async cancelLogin(provider: AcpSubscriptionProviderId): Promise<AcpSubscriptionStatus> {
    return this.clients[provider].cancelLogin();
  }

  async logout(provider: AcpSubscriptionProviderId): Promise<AcpSubscriptionStatus> {
    await this.prepareRuntime(provider);
    return this.clients[provider].logout();
  }

  async stopAll(): Promise<void> {
    const textSessions = [...this.textSessions];
    this.textSessions.clear();
    await Promise.all([
      ...textSessions.map((session) => session.stop()),
      ...ACP_SUBSCRIPTION_PROVIDER_IDS.map((provider) => this.clients[provider].stop()),
    ]);
  }

  private async prepareRuntime(provider: AcpSubscriptionProviderId): Promise<{
    readonly runtimeHome: string;
    readonly workspaceDir: string;
    readonly runtimeTempDir: string;
  }> {
    const directoryNames = acpSubscriptionRuntimeDirectoryNames(provider);
    const [runtimeHome, workspaceDir, runtimeTempDir] = await Promise.all([
      this.namespace.childDir(directoryNames.runtimeHome),
      this.namespace.childDir(directoryNames.workspaceDir),
      this.namespace.childDir(directoryNames.runtimeTempDir),
    ]);
    await ensureAcpSubscriptionNativePolicy(provider, runtimeHome);
    return Object.freeze({ runtimeHome, workspaceDir, runtimeTempDir });
  }
}

export type SubscriptionOpenAuthorizationUrl = OpenOAuthLogin;

// A redacted audit observation: never include prompt, path, command, or RPC params.
export interface SubscriptionRuntimeAuditEvent {
  readonly provider: SubscriptionRuntimeId;
  readonly outcome: "host-request-rejected" | "model-fallback" | "session-failed";
  readonly requestKind?: string;
  // A fixed code for why a session failed; never CLI output.
  readonly reason?: string;
}

export type SubscriptionRuntimeAuditSink = (
  event: SubscriptionRuntimeAuditEvent,
) => void | Promise<void>;

const log = createLogger("subscription-runtime");

export class SubscriptionRuntimeServiceError extends Error {
  constructor(
    readonly code: SubscriptionRuntimeErrorCode,
    readonly providerError?: SubscriptionTransportDiagnosticError["providerError"],
  ) {
    super(code);
    this.name = "SubscriptionRuntimeServiceError";
  }
}

export interface SubscriptionTextSession {
  readonly provider: SubscriptionRuntimeId;
  streamTurn(
    text: string,
    abortSignal?: AbortSignal,
    attachments?: readonly SubscriptionPromptAttachment[],
    /** `text` cut where it grows; only a runtime that can mark a reusable part reads it. */
    blocks?: readonly string[],
  ): AsyncIterable<StreamEvent>;
  cancelActiveTurn(): Promise<void>;
  stop(): Promise<void>;
}

// Main-only schemas for one model round; never sourced from renderer IPC.
export interface SubscriptionTextSessionOptions {
  readonly tools?: readonly ToolSchema[];
  // Settings-normalized parent selection for a transient sub-agent Codex candidate. It is considered only after the current live catalog rejects that
  // candidate; catalog lookup failures remain fail-closed.
  readonly fallbackSelection?: SubscriptionChatRuntimeSelection;
  // A further model round of the message whose first round read the sign-in. Claude Code only: a CLI process per round must not repeat that read.
  readonly continuation?: boolean;
}

interface CodexTextRuntimePaths {
  readonly runtimeHome: string;
  readonly sqliteHome: string;
  readonly workspaceDir: string;
  readonly runtimeTempDir: string;
  readonly resolveRuntime: CodexConversationRuntimeOptions["resolveRuntime"];
}

// The part of the user-CLI locator the service drives; a seam for tests.
type CodexRuntimeLocator = Pick<CodexUserRuntimeLocator, "resolve" | "lastKnownVersion">;

export interface SubscriptionRuntimeServiceCreateOptions {
  readonly namespace?: FeatureNamespaceHandle;
  // Test seam; production always constructs the packaged account client.
  readonly createCodexAppServerClient?: (
    options: ConstructorParameters<typeof CodexAppServerClient>[0],
  ) => CodexAppServerClient;
  readonly codexClient?: CodexAppServerClient;
  // Test seam; production locates the user's own `codex` CLI.
  readonly codexRuntimeLocator?: CodexRuntimeLocator;
  readonly acpRegistry?: AcpSubscriptionRuntimeRegistry;
  readonly claudeCodeClient?: ClaudeCodeSubscriptionClient;
  /** Release-metadata transport for the production Claude Code client. Defaults to the boot-configured host network stack; having neither fails creation. */
  readonly claudeCodeReleaseFetch?: typeof fetch;
  readonly createCodexConversationRuntime?: (
    options: CodexConversationRuntimeOptions,
  ) => CodexConversationRuntime;
  readonly createClaudeCodeConversationRuntime?: (
    options: ConstructorParameters<typeof ClaudeCodeConversationRuntime>[0],
  ) => ClaudeCodeConversationRuntime;
  readonly audit?: SubscriptionRuntimeAuditSink;
  /** Plan usage runs no CLI. Null means boot configured no secret store or network stack, and the runtime reports not-configured. Defaults to the boot-configured runtime. */
  readonly chatGptPlanRuntime?: ChatGptPlanRuntime | null;
  // Test seam for a namespace whose directories do not exist. Production claims every runtime directory for the current account (see {@link claimPrivateOwnership}).
  readonly claimRuntimeDirectories?: (paths: readonly string[]) => Promise<void>;
}

export interface GetSubscriptionRuntimeServiceOptions {
  readonly audit?: SubscriptionRuntimeAuditSink;
}

function isConnectedAndReady(status: {
  readonly runtime: SubscriptionRuntimeState;
  readonly connection: SubscriptionConnectionState;
}): boolean {
  return status.runtime === "ready" && status.connection === "connected";
}

// The same native prompt budget governs capabilities and request construction.
export function getSubscriptionImageAttachmentLimits(runtimeId: SubscriptionRuntimeId) {
  return runtimeId === "codex" || runtimeId === "chatgpt-plan"
    ? DEFAULT_SUBSCRIPTION_IMAGE_ATTACHMENT_LIMITS
    : ACP_SUBSCRIPTION_IMAGE_ATTACHMENT_LIMITS;
}

// Every non-credential capability is exposed only after the host transport proof.
function verifiedRuntimeCapabilities(
  runtimeId: SubscriptionRuntimeId,
  verified: boolean,
  supportsImages = false,
): SubscriptionRuntimeCapabilities {
  if (!verified) {
    return DEFAULT_SUBSCRIPTION_RUNTIME_CAPABILITIES;
  }
  const imageAttachmentLimits = runtimeId === "codex" || supportsImages
    ? getSubscriptionImageAttachmentLimits(runtimeId)
    : null;
  return Object.freeze({
    chat: true,
    // Codex has a documented localImage turn input. ACP runtimes must instead prove the standard image content block in their initialize response.
    images: imageAttachmentLimits !== null,
    imageAttachmentLimits,
    // This is deliberately not raw file-upload parity. The renderer's normal FileAttachment marker remains paired with the governed Ave read tool.
    files: true,
    tools: true,
    projectAccess: true,
    plugins: true,
    mcp: true,
    generateText: true,
    compaction: true,
    routine: true,
    subagent: true,
  });
}

function codexStatus(
  status: CodexSubscriptionStatus,
  safelyVerified: boolean,
): SubscriptionRuntimeStatus {
  return {
    provider: "codex",
    runtime: status.runtime,
    connection: status.connection,
    planType: status.planType,
    pendingLogin: status.pendingLogin,
    pendingDeviceCode: status.pendingDeviceCode,
    // Codex opens only allowlisted URLs as part of the managed login request; the URL is intentionally never retained for a renderer re-open action.
    canOpenVerificationUrl: false,
    version: status.version,
    capabilities: verifiedRuntimeCapabilities("codex", safelyVerified && isConnectedAndReady(status)),
  };
}

function acpRuntimeState(status: AcpSubscriptionStatus): SubscriptionRuntimeState {
  return status.runtime;
}

function acpConnectionState(status: AcpSubscriptionStatus): SubscriptionConnectionState {
  return status.connection;
}

function acpStatus(
  status: AcpSubscriptionStatus,
  safelyVerified: boolean,
): SubscriptionRuntimeStatus {
  return {
    provider: status.provider,
    runtime: acpRuntimeState(status),
    connection: acpConnectionState(status),
    planType: null,
    pendingLogin: status.pendingLogin,
    pendingDeviceCode: status.pendingDeviceCode,
    canOpenVerificationUrl: status.canOpenVerificationUrl,
    version: status.version,
    capabilities: verifiedRuntimeCapabilities(
      status.provider,
      safelyVerified && isConnectedAndReady(status),
      status.promptCapabilities.image,
    ),
  };
}

function isAcpRuntime(runtimeId: SubscriptionRuntimeId): runtimeId is AcpSubscriptionProviderId {
  return isAcpSubscriptionProviderId(runtimeId);
}

function validSelection(
  selection: SubscriptionChatRuntimeSelection,
): SubscriptionChatRuntimeSelection | null {
  if (selection.kind !== "subscription" || !isSubscriptionRuntimeId(selection.provider)) return null;
  if (selection.model === undefined) {
    return Object.freeze({ kind: "subscription", provider: selection.provider });
  }
  if (!subscriptionRuntimeDescriptor(selection.provider).supportsModelSelection) return null;
  const model = selection.model.trim();
  if (
    !model
    || model.length > MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH
    || /[\u0000-\u001f\u007f]/.test(model)
  ) {
    return null;
  }
  return Object.freeze({ kind: "subscription", provider: selection.provider, model });
}

function abortError(): Error {
  const error = new Error("subscription-runtime-aborted");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

// Publisher verification must use the host network stack; there is no fallback to the process-global fetch.
function requireClaudeCodeReleaseFetch(supplied: typeof fetch | undefined): typeof fetch {
  const releaseFetch = supplied ?? configuredClaudeCodeReleaseFetch();
  if (!releaseFetch) throw new Error("Claude Code release verification transport is not configured; boot must call configureClaudeCodeReleaseFetch first");
  return releaseFetch;
}

// The renderer-safe meaning of a user-CLI resolution failure.
function codexRuntimeErrorCode(
  code: CodexUserRuntimeErrorCode | "codex-runtime-not-configured",
): SubscriptionRuntimeErrorCode {
  switch (code) {
    case "codex-runtime-not-installed":
    case "codex-runtime-not-configured":
      return "subscription-runtime-not-configured";
    case "codex-runtime-version-unsupported":
      return "subscription-runtime-version-unsupported";
    case "codex-runtime-incompatible":
      return "subscription-runtime-incompatible";
    case "codex-runtime-unsafe-location":
      return "subscription-runtime-unsafe-location";
    case "codex-runtime-invalid-executable":
    case "codex-runtime-start-failed":
      return "subscription-runtime-unavailable";
  }
}

// Maps every provider-specific failure to the stable renderer-safe union.
export function subscriptionRuntimeErrorCode(error: unknown): SubscriptionRuntimeErrorCode {
  if (error instanceof SubscriptionRuntimeServiceError) return error.code;
  if (error instanceof SubscriptionProxyError) return error.code;
  if (error instanceof ChatGptPlanRuntimeError) return error.code;
  if (error instanceof CodexUserRuntimeError) return codexRuntimeErrorCode(error.code);
  if (error instanceof CodexAppServerError) {
    switch (error.code) {
      case "codex-runtime-not-configured":
      case "codex-runtime-invalid-executable":
      case "codex-runtime-unsafe-location":
      case "codex-runtime-version-unsupported":
      case "codex-runtime-incompatible":
        return codexRuntimeErrorCode(error.code);
      case "codex-runtime-unavailable":
      case "codex-runtime-start-failed":
        return "subscription-runtime-unavailable";
      case "codex-login-in-progress":
        return "subscription-login-in-progress";
      case "codex-login-failed":
        return "subscription-login-failed";
      default:
        return "subscription-operation-failed";
    }
  }
  if (error instanceof CodexConversationRuntimeError) {
    return error.code === "codex-runtime-unavailable" || error.code === "codex-runtime-start-failed"
      ? "subscription-runtime-unavailable"
      : "subscription-operation-failed";
  }
  if (error instanceof AcpSubscriptionRuntimeError) {
    switch (error.code) {
      case "acp-runtime-not-configured":
        return "subscription-runtime-not-configured";
      case "acp-runtime-unavailable":
      case "acp-runtime-invalid-executable":
        return "subscription-runtime-unavailable";
      case "acp-runtime-version-unsupported":
        return "subscription-runtime-version-unsupported";
      case "acp-runtime-native-required":
        return "subscription-runtime-native-required";
      case "acp-login-in-progress":
        return "subscription-login-in-progress";
      case "acp-login-failed":
        return "subscription-login-failed";
      case "acp-verification-url-unavailable":
        return "subscription-verification-url-unavailable";
      case "acp-logout-not-supported":
        return "subscription-logout-not-supported";
      default:
        return "subscription-operation-failed";
    }
  }
  if (error instanceof AcpSubscriptionSessionError) {
    if (error.serviceFailure) return SUBSCRIPTION_SERVICE_FAILURE_CODES[error.serviceFailure];
    return error.code === "acp-session-authentication-required"
      ? "subscription-sign-in-rejected"
      : "subscription-operation-failed";
  }
  if (error instanceof ClaudeCodeSubscriptionError) {
    switch (error.code) {
      case "claude-code-runtime-not-configured":
        return "subscription-runtime-not-configured";
      case "claude-code-runtime-incompatible":
        return "subscription-runtime-incompatible";
      case "claude-code-runtime-unsafe-location":
        return "subscription-runtime-unsafe-location";
      case "claude-code-runtime-native-required":
        return "subscription-runtime-native-required";
      case "claude-code-runtime-unauthenticated":
        return "subscription-runtime-unauthenticated";
      case "claude-code-runtime-release-metadata-unavailable":
        return "subscription-runtime-release-metadata-unavailable";
      case "claude-code-runtime-version-unsupported":
        return "subscription-runtime-version-unsupported";
      case "claude-code-runtime-unverified":
        return "subscription-chat-unavailable";
      case "claude-code-runtime-unavailable":
      case "claude-code-runtime-invalid-executable":
        return "subscription-runtime-unavailable";
      case "claude-code-login-in-progress":
        return "subscription-login-in-progress";
      case "claude-code-login-failed":
        return "subscription-login-failed";
      case "claude-code-sign-in-rejected":
        return "subscription-sign-in-rejected";
      case "claude-code-usage-limit":
        return "subscription-usage-limit";
      case "claude-code-model-changed":
        return "subscription-model-changed";
      case "claude-code-request-declined":
        return "subscription-request-declined";
      case "claude-code-input-too-long":
        return "subscription-input-too-long";
      case "claude-code-model-unavailable":
        return "subscription-model-not-supported";
      case "claude-code-request-rejected":
        return "subscription-chat-unavailable";
      default:
        return "subscription-operation-failed";
    }
  }
  return "subscription-operation-failed";
}

function stableError(error: unknown): Error {
  // Attachment transport failures are already fixed, local boundary codes. Preserve them to SubscriptionLlmProvider so size/capability feedback stays
  // actionable without exposing runtime output or protocol detail.
  if (
    error instanceof SubscriptionRuntimeServiceError
    || error instanceof SubscriptionAttachmentTransportError
  ) {
    return error;
  }
  return new SubscriptionRuntimeServiceError(
    subscriptionRuntimeErrorCode(error),
    projectedSubscriptionTransportDiagnosticsFromError(error),
  );
}

// Preserve sanitized transport recovery facts; other diagnostic failures must invalidate the session safety proof and throw.
function transportDiagnosticFailure(error: unknown): Extract<StreamEvent, { type: "error" }> | undefined {
  const providerError = projectedSubscriptionTransportDiagnosticsFromError(error);
  // A failure that the service names, such as a spent plan, is never a short rate limit.
  const named = providerError?.classification === "rate-limit" && isRecord(error) && error.serviceFailure !== undefined;
  return providerError && !providerError.transport && !named
    ? {
      type: "error",
      error: "Subscription runtime operation failed.",
      providerError,
    }
    : undefined;
}

// Convert the already-sanitized Codex `last` snapshot into non-billable SOT.
function codexReportedSubscriptionUsage(
  selection: SubscriptionChatRuntimeSelection,
  usage: CodexConversationTokenUsage,
): SubscriptionUsageTelemetry | undefined {
  return normalizeSubscriptionUsageTelemetry({
    provider: "codex",
    model: selection.model ?? "default",
    source: "provider-reported",
    billable: false,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cachedInputTokens !== undefined ? { cacheReadTokens: usage.cachedInputTokens } : {}),
    ...(usage.cacheWriteInputTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteInputTokens } : {}),
    ...(usage.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: usage.reasoningOutputTokens }
      : {}),
    ...(usage.modelContextWindow !== undefined ? { contextWindow: usage.modelContextWindow } : {}),
  });
}

function deliverCalls(queue: SubscriptionEventQueue, calls: readonly StreamEvent[], mayMiss: boolean): void {
  for (const call of calls) queue.push(call);
  queue.push({ type: "message_complete", stopReason: "tool_use", ...(mayMiss ? { callsMayBeMissing: true } : {}) });
  queue.finish();
}

class CodexSubscriptionTextSession implements SubscriptionTextSession {
  readonly provider = "codex" as const;
  private stopped = false;

  constructor(
    private readonly runtime: CodexConversationRuntime,
    private readonly selection: SubscriptionChatRuntimeSelection,
    private readonly onUnsafeRequest: (kind: string) => void,
    private readonly bridge: SubscriptionToolBridge,
  ) {}

  streamTurn(
    text: string,
    abortSignal?: AbortSignal,
    attachments?: readonly SubscriptionPromptAttachment[],
  ): AsyncIterable<StreamEvent> {
    return this.stream(text, abortSignal, attachments);
  }

  async cancelActiveTurn(): Promise<void> {
    if (this.stopped || !this.runtime.isTurnActive()) return;
    try {
      await this.runtime.interrupt();
    } catch {
      this.runtime.stop();
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.runtime.stop();
    await this.bridge.stop();
  }

  private async *stream(
    text: string,
    abortSignal?: AbortSignal,
    attachments?: readonly SubscriptionPromptAttachment[],
  ): AsyncIterable<StreamEvent> {
    if (this.stopped) throw new SubscriptionRuntimeServiceError("subscription-operation-failed");
    if (abortSignal?.aborted) throw abortError();

    const queue = new SubscriptionEventQueue(() => new SubscriptionRuntimeServiceError("subscription-operation-failed"));
    let completed = false;
    let aborted = false;
    let unsafeRequest = false;
    let saysEnd = false;
    const answerCalls: { readonly callId: string; readonly tool: string; readonly input: string }[] = [];
    const round = new SubscriptionCallRound({
      announcedOnly: () => saysEnd,
      blocked: () => aborted || unsafeRequest || this.stopped,
      deliver: (calls, mayMiss) => deliverCalls(queue, calls, mayMiss),
      stopProgram: () => this.cancelActiveTurn(),
      fail: () => queue.fail(new SubscriptionRuntimeServiceError("subscription-operation-failed",
        ...(unsafeRequest ? [subscriptionTransportFailure({ phase: "native-request", kind: "protocol" })] : []))),
    });
    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      // Cancellation is terminal at the host boundary. Do not wait for a provider to acknowledge it before rejecting buffered or late output.
      queue.fail(abortError());
      void this.cancelActiveTurn().catch(() => undefined);
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    this.bridge.setHandler((call) => round.hold(call));

    const answer = new SubscriptionAnswerText();
    const finishedItems = new Set<string>();
    let openItem: string | null = null;
    const pushAnswer = (events: readonly SubscriptionAnswerEvent[]) => {
      round.seen();
      if (!round.closed && !aborted) for (const event of events) queue.push(event);
    };
    const turn = this.runtime.startTurn(
      {
        text,
        ...(attachments?.length ? { attachments } : {}),
        ...(this.selection.model ? { model: this.selection.model } : {}),
        ...(abortSignal ? { abortSignal } : {}),
        dynamicTools: this.bridge.tools,
      },
      {
        onTextDelta: (event) => {
          if (finishedItems.has(event.itemId)) return;
          // Codex does not announce every retry. A new message means that the open one will not be finished.
          if (event.itemId !== openItem) pushAnswer(answer.settle(""));
          openItem = event.itemId;
          pushAnswer(answer.append(event.delta));
        },
        onTextCompleted: (event) => {
          if (finishedItems.has(event.itemId)) return;
          finishedItems.add(event.itemId);
          openItem = null;
          pushAnswer(answer.settle(event.text));
        },
        onRequestRetried: () => {
          answerCalls.length = 0;
          round.restart();
          pushAnswer(answer.settle(""));
        },
        onReasoningDelta: (event) => {
          round.seen();
          if (!round.closed && !aborted) queue.push({ type: "reasoning_delta", text: event.delta });
        },
        onServerRequest: (request) => {
          // App Server invokes onServerRequest before its dedicated dynamic callback. Native and future reverse RPC remain deny-only.
          if (request.kind === "dynamic-tool") return;
          unsafeRequest = true;
          queue.fail(new SubscriptionRuntimeServiceError("subscription-operation-failed",
            subscriptionTransportFailure({ phase: "native-request", kind: "protocol" })));
          this.onUnsafeRequest(request.kind);
          this.runtime.stop();
        },
        onRawEvent: (event) => {
          saysEnd = true;
          if (event.kind === "call") answerCalls.push(event);
          else if (event.kind === "answered") round.settle(event.callId);
          if (event.kind !== "end") { round.seen(); return; }
          // Codex answers a call to a tool that Ave does not offer itself. Beside a call to Ave it must be named, because the turn ends here.
          const calls = answerCalls.splice(0);
          if (!calls.some(({ tool }) => this.bridge.hostToolName(tool))) return;
          for (const { callId, tool, input } of calls) {
            const name = this.bridge.hostToolName(tool);
            round.announce(callId, name ?? tool, name ? undefined : { raw: input, rawChars: input.length, reason: "unknown-tool" });
          }
          round.end();
        },
        onDynamicToolCall: (call) => {
          const answer = this.bridge.invoke(call.tool, call.arguments, call.callId);
          // A Codex that reports its calls has reported this one before it starts it. One that does not gets one call at a time.
          if (!saysEnd) round.endUnsaid();
          return answer;
        },
      },
    );
    void turn.then(
      (result) => {
        if (aborted) {
          queue.fail(abortError());
          return;
        }
        if (round.closed) {
          if (unsafeRequest) {
            queue.fail(new SubscriptionRuntimeServiceError("subscription-operation-failed",
              subscriptionTransportFailure({ phase: "native-request", kind: "protocol" })));
            return;
          }
          completed = true;
          return;
        }
        if (result.status === "completed" && !round.holding) {
          completed = true;
          const subscriptionUsage = result.tokenUsage
            ? codexReportedSubscriptionUsage(this.selection, result.tokenUsage)
            : undefined;
          queue.push({
            type: "message_complete",
            stopReason: result.stopReason ?? "end_turn",
            ...(subscriptionUsage ? { subscriptionUsage } : {}),
          });
          queue.finish();
          return;
        }
        const diagnosticFailure = transportDiagnosticFailure(result);
        if (diagnosticFailure) {
          completed = true;
          queue.push(diagnosticFailure);
          queue.finish();
          return;
        }
        queue.fail(result.status === "interrupted"
          ? abortError()
          : result.serviceFailure
            ? new SubscriptionRuntimeServiceError(SUBSCRIPTION_SERVICE_FAILURE_CODES[result.serviceFailure])
            : stableError(result));
      },
      (error: unknown) => {
        if (aborted) {
          queue.fail(abortError());
          return;
        }
        if (!round.closed || unsafeRequest) {
          const diagnosticFailure = aborted ? undefined : transportDiagnosticFailure(error);
          if (diagnosticFailure) {
            completed = true;
            queue.push(diagnosticFailure);
            queue.finish();
            return;
          }
          queue.fail(aborted || isAbortError(error) ? abortError() : stableError(error));
        }
      },
    );

    try {
      yield* readAnswer(queue, round, () => aborted || unsafeRequest || this.stopped);
    } finally {
      this.bridge.setHandler(null);
      abortSignal?.removeEventListener("abort", onAbort);
      const handedOver = round.handedOver && !unsafeRequest;
      round.stop();
      if (!completed && !handedOver) await this.cancelActiveTurn();
    }
  }
}

// Wrap an ACP session so only the Ave-owned MCP bridge can emit tool calls.
class BridgedAcpSubscriptionTextSession implements SubscriptionTextSession {
  readonly provider: AcpSubscriptionTextSession["provider"];
  private stopped = false;

  constructor(
    private readonly session: AcpSubscriptionTextSession,
    private readonly bridge: SubscriptionToolBridge,
    private readonly isUnsafeHostRequest: () => boolean,
  ) {
    this.provider = session.provider;
  }

  streamTurn(
    text: string,
    abortSignal?: AbortSignal,
    attachments?: readonly SubscriptionPromptAttachment[],
  ): AsyncIterable<StreamEvent> {
    return this.stream(text, abortSignal, attachments);
  }

  async cancelActiveTurn(): Promise<void> {
    if (this.stopped) return;
    await this.session.cancelActiveTurn();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    try {
      await this.session.stop();
    } finally {
      await this.bridge.stop();
    }
  }

  private async *stream(
    text: string,
    abortSignal?: AbortSignal,
    attachments?: readonly SubscriptionPromptAttachment[],
  ): AsyncIterable<StreamEvent> {
    if (this.stopped) throw new SubscriptionRuntimeServiceError("subscription-operation-failed");
    if (abortSignal?.aborted) throw abortError();

    const queue = new SubscriptionEventQueue(() => new SubscriptionRuntimeServiceError("subscription-operation-failed"));
    let completed = false;
    let aborted = false;
    let transportFailed = false;
    // Grok Build starts the calls after the whole answer and says so. Without that sign, the quiet time ends the answer.
    let answerComplete = false;
    let allNamed = true;
    const round = new SubscriptionCallRound({
      endsByQuiet: true,
      blocked: () => aborted || transportFailed || this.isUnsafeHostRequest() || this.stopped,
      deliver: (calls, mayMiss) => deliverCalls(queue, calls, mayMiss),
      stopProgram: () => this.cancelActiveTurn(),
      fail: () => queue.fail(new SubscriptionRuntimeServiceError("subscription-operation-failed")),
    });
    // Only with a call at the bridge: Grok Build answers a call that it refuses itself, and goes on.
    const endIfHeld = () => { if (answerComplete && round.holding) round.end(); };
    const announce = (id: string, tool: string, complete: boolean) => {
      // The program writes the name, so it may only pick one of the offered tools.
      const name = this.bridge.hostToolName(tool) ?? this.bridge.hostToolName(tool.slice(tool.lastIndexOf("__") + 2));
      if (name) round.announce(id, name);
      // A call under a name Ave does not know could be one of Ave's tools, so this answer ends by the quiet time.
      allNamed &&= name !== undefined;
      answerComplete = complete && allNamed;
      if (complete) allNamed = true;
      endIfHeld();
    };
    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      // Cancellation is terminal at the host boundary. Do not wait for a provider to acknowledge it before rejecting buffered or late output.
      queue.fail(abortError());
      void this.cancelActiveTurn().catch(() => undefined);
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    this.bridge.setHandler((call) => {
      const answer = round.hold(call);
      endIfHeld();
      return answer;
    });

    void (async () => {
      try {
        for await (const event of this.session.streamTurn(text, abortSignal, attachments, announce)) {
          round.seen();
          if (!round.closed && !aborted) queue.push(event);
        }
        if (!aborted && !round.closed && !round.holding && !transportFailed && !this.isUnsafeHostRequest()) {
          completed = true;
          queue.finish();
        } else if (!aborted && (round.holding || this.isUnsafeHostRequest())) {
          queue.fail(new SubscriptionRuntimeServiceError("subscription-operation-failed"));
        }
      } catch (error) {
        if (aborted) {
          queue.fail(abortError());
          return;
        }
        // The cancel that ends a delivered tool round rejects the prompt. The round may not be read to its end yet.
        if (round.closed && !this.isUnsafeHostRequest()) return;
        transportFailed = true;
        const diagnosticFailure = transportDiagnosticFailure(error);
        if (diagnosticFailure) {
          completed = true;
          queue.push(diagnosticFailure);
          queue.finish();
          return;
        }
        queue.fail(stableError(error));
      }
    })();

    try {
      yield* readAnswer(queue, round, () => aborted || this.isUnsafeHostRequest() || this.stopped);
    } finally {
      this.bridge.setHandler(null);
      abortSignal?.removeEventListener("abort", onAbort);
      const handedOver = round.handedOver && !transportFailed && !this.isUnsafeHostRequest();
      round.stop();
      if (!completed && !handedOver) await this.cancelActiveTurn();
    }
  }
}

// Settings reads, including the renderer's composer gate, may reuse a settled read this long; a user's "check again" and main's own chat-open and selection checks read live.
const SETTINGS_READ_CACHE_TTL_MS = 5 * 60_000;

export interface SubscriptionReadOptions {
  readonly allowCached?: boolean;
}

type SubscriptionRuntimeCatalog = {
  status: SubscriptionRuntimeStatus;
  models: SubscriptionRuntimeModel[];
};

type TurnProof = { readonly status: SubscriptionRuntimeStatus; readonly safetyEpoch: number };

type CachedRead<T> = { readonly value: T; readonly expiresAt: number };

function isSettledStatus(status: SubscriptionRuntimeStatus): boolean {
  return status.connection !== "pending" && status.pendingLogin === null;
}

// Main-process-only facade. It is the only owner of authenticated runtime state and live governed model sessions. Chat availability is intentionally
// stricter than authentication: it becomes true only after safety verification.
export class SubscriptionRuntimeService {
  private readonly planUsage = new SubscriptionPlanUsageStore();
  private readonly safelyVerified = new Set<SubscriptionRuntimeId>();
  private readonly safetyEpochByProvider = new Map<SubscriptionRuntimeId, number>();
  private readonly activeSessions = new Set<SubscriptionTextSession>();
  // One per service: what an answered request showed about the CLI's cache markers holds for the next conversation too.
  private readonly claudeCodeCacheMarks = new ClaudeCodeCacheMarks(
    (reason) => log.info(`claude-code: chat sent without a cache marker (${reason})`),
  );
  private readonly cachedStatuses = new Map<SubscriptionRuntimeId, CachedRead<SubscriptionRuntimeStatus>>();
  private readonly cachedCatalogs = new Map<SubscriptionRuntimeId, CachedRead<SubscriptionRuntimeCatalog>>();
  private readonly readGenerationByProvider = new Map<SubscriptionRuntimeId, number>();
  private readonly mutationsInFlight = new Map<SubscriptionRuntimeId, number>();
  private readonly turnProofs = new Map<SubscriptionRuntimeId, Promise<TurnProof>>();
  // Terminal per-instance guard for callers that retained a service reference during shutdown.
  private stopped = false;
  private stopPromise: Promise<void> | null = null;

  private constructor(
    private readonly codexClient: CodexAppServerClient,
    private readonly acpRegistry: AcpSubscriptionRuntimeRegistry,
    private readonly claudeCodeClient: ClaudeCodeSubscriptionClient,
    private readonly codexTextRuntimePaths: CodexTextRuntimePaths,
    private readonly createCodexConversationRuntime: (
      options: CodexConversationRuntimeOptions,
    ) => CodexConversationRuntime,
    private readonly createClaudeCodeConversationRuntime: (
      options: ConstructorParameters<typeof ClaudeCodeConversationRuntime>[0],
    ) => ClaudeCodeConversationRuntime,
    private readonly audit?: SubscriptionRuntimeAuditSink,
    private readonly chatGptPlan: ChatGptPlanRuntime | null = null,
  ) {}

  static async create(
    openAuthorizationUrl: SubscriptionOpenAuthorizationUrl,
    options: SubscriptionRuntimeServiceCreateOptions = {},
  ): Promise<SubscriptionRuntimeService> {
    let created: SubscriptionRuntimeService | undefined;
    // Resolved before any directory, registry or client is made, so a creation attempted before boot configured the transport leaves nothing behind
    // and the lazy getter's next call starts clean.
    const claudeCodeReleaseFetch = options.claudeCodeClient ? null : requireClaudeCodeReleaseFetch(options.claudeCodeReleaseFetch);
    const namespace = options.namespace ?? openFeatureNamespace("subscription-runtimes", undefined, { role: "ordinary" });
    const claudeDirs = claudeCodeRuntimeDirectoryNames();
    const [
      codexHome,
      codexSqlite,
      loginWorkspace,
      loginTemp,
      textWorkspace,
      textTemp,
      registry,
      claudeHome,
      claudeWorkspace,
      claudeTemp,
    ] = await Promise.all([
      namespace.childDir("codex-v3-home"),
      namespace.childDir("codex-v3-sqlite"),
      namespace.childDir("codex-login-v2-workspace"),
      namespace.childDir("codex-login-v2-tmp"),
      namespace.childDir("codex-text-v2-workspace"),
      namespace.childDir("codex-text-v2-tmp"),
      options.acpRegistry ? Promise.resolve(options.acpRegistry) : AcpSubscriptionRuntimeRegistry.create({ namespace }),
      namespace.childDir(claudeDirs.runtimeHome),
      namespace.childDir(claudeDirs.workspaceDir),
      namespace.childDir(claudeDirs.runtimeTempDir),
    ]);
    const codexRuntimeDirectory = await namespace.childDir("codex-v3-home/runtime");
    // Reclaim persistent directories left administrator-owned by prior elevated runs; refuse foreign-owned directories unchanged.
    await (options.claimRuntimeDirectories ?? claimPrivateOwnership)([
      codexHome, codexRuntimeDirectory, codexSqlite, loginWorkspace, loginTemp, textWorkspace, textTemp,
      claudeHome, claudeWorkspace, claudeTemp,
    ]);
    const codexRuntimeLocator: CodexRuntimeLocator = options.codexRuntimeLocator ?? new CodexUserRuntimeLocator({
      runtimeHome: codexHome,
      runtimeDirectory: codexRuntimeDirectory,
      sqliteHome: codexSqlite,
      workspaceDir: loginWorkspace,
      runtimeTempDir: loginTemp,
    });
    const createCodexAppServerClient = options.createCodexAppServerClient
      ?? ((clientOptions: ConstructorParameters<typeof CodexAppServerClient>[0]) => new CodexAppServerClient(clientOptions));
    const codexClient = options.codexClient ?? createCodexAppServerClient({
      runtimeHome: codexHome,
      sqliteHome: codexSqlite,
      workspaceDir: loginWorkspace,
      runtimeTempDir: loginTemp,
      openAuthorizationUrl,
      resolveRuntime: () => codexRuntimeLocator.resolve(),
      lastKnownVersion: () => codexRuntimeLocator.lastKnownVersion(),
      onPlanUsage: (windows) => created?.recordPlanUsage("codex", windows),
    });
    const planDeps = configuredChatGptPlanRuntimeDeps();
    const chatGptPlanRuntime = options.chatGptPlanRuntime !== undefined
      ? options.chatGptPlanRuntime
      : planDeps
        ? createChatGptPlanRuntime(planDeps, openAuthorizationUrl)
        : null;
    const claudeCodeClient = options.claudeCodeClient ?? new ClaudeCodeSubscriptionClient({
      runtimeHome: claudeHome,
      workspaceDir: claudeWorkspace,
      runtimeTempDir: claudeTemp,
      openAuthorizationUrl,
      releaseFetch: claudeCodeReleaseFetch!,
    });
    created = new SubscriptionRuntimeService(
      codexClient,
      registry,
      claudeCodeClient,
      Object.freeze({
        runtimeHome: codexHome,
        sqliteHome: codexSqlite,
        workspaceDir: textWorkspace,
        runtimeTempDir: textTemp,
        resolveRuntime: () => codexRuntimeLocator.resolve(),
      }),
      options.createCodexConversationRuntime ?? ((runtimeOptions) => new CodexConversationRuntime(runtimeOptions)),
      options.createClaudeCodeConversationRuntime
        ?? ((runtimeOptions) => new ClaudeCodeConversationRuntime(runtimeOptions)),
      options.audit,
      chatGptPlanRuntime,
    );
    return created;
  }

  // Read-only status. A connected account remains unavailable until verify() proves isolation.
  async getStatus(
    runtimeId: SubscriptionRuntimeId,
    options: SubscriptionReadOptions & { onLiveRead?: () => void } = {},
  ): Promise<SubscriptionRuntimeStatus> {
    this.assertRunning();
    return this.withStableErrors(() => this.readThrough(this.cachedStatuses, runtimeId, options, async () => {
      options.onLiveRead?.();
      if (runtimeId === "codex") {
        const refreshPlanUsage = options.allowCached !== true || !this.planUsage.get("codex");
        return this.projectCodexStatus(await this.codexClient.getStatus(refreshPlanUsage));
      }
      if (runtimeId === "chatgpt-plan") return this.chatGptPlanStatus();
      if (isClaudeCodeSubscriptionProviderId(runtimeId)) {
        return this.projectClaudeCodeStatus(await this.claudeCodeClient.getStatus());
      }
      return this.projectAcpStatus(await this.acpRegistry.getStatus(runtimeId));
    }, (status) => status));
  }

  /** Drop settled reads kept for settings surfaces, e.g. after a settings change for this provider. */
  invalidateCachedReads(runtimeId: SubscriptionRuntimeId): void {
    this.cachedStatuses.delete(runtimeId);
    this.cachedCatalogs.delete(runtimeId);
    this.readGenerationByProvider.set(runtimeId, this.readGeneration(runtimeId) + 1);
  }

  // Error projection without forcing a new runtime start or credential refresh.
  async getCachedStatus(runtimeId: SubscriptionRuntimeId): Promise<SubscriptionRuntimeStatus | undefined> {
    if (this.stopped) return undefined;
    // A projection of the stored record only; reading it makes no request.
    if (runtimeId === "chatgpt-plan") return this.chatGptPlanStatus();
    if (isClaudeCodeSubscriptionProviderId(runtimeId)) {
      // A projection only: an error response must not also revoke a proof.
      return this.claudeCodeStatusProjection(this.claudeCodeClient.getCachedStatus());
    }
    if (runtimeId !== "codex") return undefined;
    return this.projectCodexStatus(this.codexClient.getCachedStatus());
  }

  // Point a runtime at an executable the user picked. Only the ACP runtimes take one: Ave finds the `codex` and `claude` CLIs itself, and those runtimes
  // have no user-chosen path to set or forget.
  async chooseExecutable(
    runtimeId: SubscriptionRuntimeId,
    pickerPath: string,
  ): Promise<SubscriptionRuntimeStatus> {
    this.assertRunning();
    if (!isAcpRuntime(runtimeId)) throw new SubscriptionRuntimeServiceError("subscription-provider-not-supported");
    return this.mutating(runtimeId, async () => {
      this.invalidateSafety(runtimeId);
      await this.stopSessionsFor(runtimeId);
      return this.withStableErrors(async () => this.projectAcpStatus(
        await this.acpRegistry.setExecutable(runtimeId, pickerPath),
      ));
    });
  }

  async forgetExecutable(runtimeId: SubscriptionRuntimeId): Promise<SubscriptionRuntimeStatus> {
    this.assertRunning();
    if (!isAcpRuntime(runtimeId)) throw new SubscriptionRuntimeServiceError("subscription-provider-not-supported");
    return this.mutating(runtimeId, async () => {
      this.invalidateSafety(runtimeId);
      await this.stopSessionsFor(runtimeId);
      return this.withStableErrors(async () => this.projectAcpStatus(
        await this.acpRegistry.forgetExecutable(runtimeId),
      ));
    });
  }

  // Authenticate, then prove the provider's isolated governed transport is safe to use.
  async verify(runtimeId: SubscriptionRuntimeId): Promise<SubscriptionRuntimeStatus> {
    this.assertRunning();
    const verificationEpoch = this.invalidateSafety(runtimeId);
    await this.stopSessionsFor(runtimeId);
    const status = await this.verifyRuntime(runtimeId, verificationEpoch);
    // A proof supersedes reads begun before it; only an uncontested proof is kept.
    if (runtimeId !== "chatgpt-plan" && this.safetyEpochIsCurrent(runtimeId, verificationEpoch)) {
      this.invalidateCachedReads(runtimeId);
      if (isSettledStatus(status)) this.cachedStatuses.set(runtimeId, this.cachedRead(status));
    }
    return status;
  }

  private async verifyRuntime(
    runtimeId: SubscriptionRuntimeId,
    verificationEpoch: number,
  ): Promise<SubscriptionRuntimeStatus> {
    return this.withStableErrors(async () => {
      if (runtimeId === "codex") {
        const status = await this.codexClient.getStatus();
        this.assertRunning();
        if (!this.safetyEpochIsCurrent(runtimeId, verificationEpoch)) {
          return this.getStatus(runtimeId);
        }
        if (!isConnectedAndReady(status)) return this.projectCodexStatus(status);
        const runtime = this.createCodexConversationRuntime(this.codexTextRuntimePaths);
        try {
          await runtime.verifyIsolation();
          this.assertRunning();
        } finally {
          runtime.stop();
        }
        if (!this.safetyEpochIsCurrent(runtimeId, verificationEpoch)) {
          return this.getStatus(runtimeId);
        }
        this.safelyVerified.add("codex");
        return this.projectCodexStatus(status);
      }
      // No executable or isolated transport to prove: chat is available exactly when a plan-usage grant is stored.
      if (runtimeId === "chatgpt-plan") return this.chatGptPlanStatus();
      if (isClaudeCodeSubscriptionProviderId(runtimeId)) {
        const status = await this.claudeCodeClient.verify();
        this.assertRunning();
        if (!this.safetyEpochIsCurrent(runtimeId, verificationEpoch)) {
          return this.getStatus(runtimeId);
        }
        if (isConnectedAndReady(status)) {
          this.safelyVerified.add(runtimeId);
        }
        return this.projectClaudeCodeStatus(status);
      }
      const status = await this.acpRegistry.verify(runtimeId);
      this.assertRunning();
      if (!this.safetyEpochIsCurrent(runtimeId, verificationEpoch)) {
        return this.getStatus(runtimeId);
      }
      if (isConnectedAndReady(status)) {
        this.safelyVerified.add(runtimeId);
      }
      return this.projectAcpStatus(status);
    });
  }

  async startLogin(
    runtimeId: SubscriptionRuntimeId,
    method: SubscriptionLoginMethod,
  ): Promise<SubscriptionRuntimeStatus> {
    this.assertRunning();
    this.invalidateSafety(runtimeId);
    await this.stopSessionsFor(runtimeId);
    if (isClaudeCodeSubscriptionProviderId(runtimeId)) this.claudeCodeCacheMarks.reset();
    return this.mutating(runtimeId, () => this.withStableErrors(async () => {
      if (runtimeId === "codex") {
        if (method === "browser") return this.projectCodexStatus(await this.codexClient.startBrowserLogin());
        const result = await this.codexClient.startDeviceCodeLogin();
        return this.projectCodexStatus(result.status);
      }
      if (runtimeId === "chatgpt-plan") {
        if (method !== "browser") {
          throw new SubscriptionRuntimeServiceError("subscription-provider-not-supported");
        }
        return this.requireChatGptPlan().startLogin();
      }
      if (isClaudeCodeSubscriptionProviderId(runtimeId)) {
        if (method !== "browser") {
          throw new SubscriptionRuntimeServiceError("subscription-provider-not-supported");
        }
        return this.projectClaudeCodeStatus(await this.claudeCodeClient.startBrowserLogin());
      }
      if (method !== "device-code") {
        throw new SubscriptionRuntimeServiceError("subscription-provider-not-supported");
      }
      return this.projectAcpStatus(await this.acpRegistry.startDeviceCodeLogin(runtimeId));
    }));
  }

  async openPendingVerificationUrl(
    runtimeId: SubscriptionRuntimeId,
    openAuthorizationUrl: SubscriptionOpenAuthorizationUrl,
  ): Promise<SubscriptionRuntimeStatus> {
    this.assertRunning();
    if (!isAcpRuntime(runtimeId)) {
      throw new SubscriptionRuntimeServiceError("subscription-verification-url-unavailable");
    }
    return this.withStableErrors(async () => this.projectAcpStatus(
      await this.acpRegistry.openPendingVerificationUrl(runtimeId, async (url, login) => {
        await openAuthorizationUrl(url, login);
      }),
    ));
  }

  async cancelLogin(runtimeId: SubscriptionRuntimeId): Promise<SubscriptionRuntimeStatus> {
    this.assertRunning();
    this.invalidateSafety(runtimeId);
    await this.stopSessionsFor(runtimeId);
    return this.mutating(runtimeId, () => this.withStableErrors(async () => {
      if (runtimeId === "codex") return this.projectCodexStatus(await this.codexClient.cancelLogin());
      if (runtimeId === "chatgpt-plan") return this.requireChatGptPlan().cancelLogin();
      if (isClaudeCodeSubscriptionProviderId(runtimeId)) {
        return this.projectClaudeCodeStatus(await this.claudeCodeClient.cancelLogin());
      }
      return this.projectAcpStatus(await this.acpRegistry.cancelLogin(runtimeId));
    }));
  }

  async logout(runtimeId: SubscriptionRuntimeId): Promise<SubscriptionRuntimeStatus> {
    this.assertRunning();
    this.invalidateSafety(runtimeId);
    await this.stopSessionsFor(runtimeId);
    if (isClaudeCodeSubscriptionProviderId(runtimeId)) this.claudeCodeCacheMarks.reset();
    return this.mutating(runtimeId, () => this.withStableErrors(async () => {
      if (runtimeId === "codex") return this.projectCodexStatus(await this.codexClient.logout());
      if (runtimeId === "chatgpt-plan") return this.requireChatGptPlan().logout();
      if (isClaudeCodeSubscriptionProviderId(runtimeId)) {
        return this.projectClaudeCodeStatus(await this.claudeCodeClient.logout());
      }
      if (runtimeId !== "grok-build") {
        throw new SubscriptionRuntimeServiceError("subscription-logout-not-supported");
      }
      return this.projectAcpStatus(await this.acpRegistry.logout(runtimeId));
    }));
  }

  /** Dismiss the runtime's notice. Only plan usage carries notices; any other runtime refuses. */
  async acknowledgeNotice(runtimeId: SubscriptionRuntimeId): Promise<SubscriptionRuntimeStatus> {
    this.assertRunning();
    if (runtimeId !== "chatgpt-plan") throw new SubscriptionRuntimeServiceError("subscription-provider-not-supported");
    return this.requireChatGptPlan().acknowledgeNotice();
  }

  async listModels(
    runtimeId: SubscriptionRuntimeId,
    options: SubscriptionReadOptions = {},
  ): Promise<SubscriptionRuntimeCatalog> {
    this.assertRunning();
    return this.withStableErrors(async () => {
      if (isClaudeCodeSubscriptionProviderId(runtimeId)) {
        // Model choices come from the catalog. No choice keeps the CLI's own default; account availability is enforced by the runtime.
        return {
          status: await this.getStatus(runtimeId, options),
          models: catalogChatModelIds("claude").map((id) => ({ id, displayName: id, isDefault: false })),
        };
      }
      // The signed-in account's own list; a failure is an error, never an empty catalog.
      if (runtimeId === "chatgpt-plan") return this.requireChatGptPlan().listModels();
      if (runtimeId !== "codex") return { status: await this.getStatus(runtimeId, options), models: [] };
      return this.readThrough(this.cachedCatalogs, runtimeId, options, async () => {
        const result = await this.codexClient.listModels();
        return {
          status: this.projectCodexStatus(result.status),
          models: result.models.map((model) => ({
            id: model.id,
            displayName: model.displayName,
            isDefault: model.isDefault,
          })),
        };
      }, (catalog) => catalog.status);
    });
  }

  // Turns that start together share one check: a second verify() would revoke the first turn's proof.
  private proveForTurn(provider: SubscriptionRuntimeId): Promise<TurnProof> {
    const running = this.turnProofs.get(provider);
    if (running) return running;
    const proof = this.checkAndProve(provider).finally(() => { this.turnProofs.delete(provider); });
    this.turnProofs.set(provider, proof);
    return proof;
  }

  private async checkAndProve(provider: SubscriptionRuntimeId): Promise<TurnProof> {
    let safetyEpoch = this.safetyEpoch(provider);
    let status = await this.getStatus(provider);
    if (status.connection !== "connected") notifyStatusChanged(provider);
    // A persisted selection survives app restart, while the in-memory safety proof intentionally does not. Re-prove only for an explicit model turn.
    if (!status.capabilities.chat && isSubscriptionRuntimeProvableOnUse(status)) {
      status = await this.verify(provider);
      this.assertRunning();
      safetyEpoch = this.safetyEpoch(provider);
      if (status.capabilities.chat || status.connection !== "connected") notifyStatusChanged(provider);
    } else {
      // Only an older proof has to have outlived the read; the read itself drops one when the program's file changed.
      this.assertSafetyEpochCurrent(provider, safetyEpoch);
    }
    return { status, safetyEpoch };
  }

  // The proof a further round of the same message relies on. A sign-out, a failed session or a failed status read leaves none.
  private continuedProof(provider: SubscriptionRuntimeId): TurnProof | null {
    if (!isClaudeCodeSubscriptionProviderId(provider)) return null;
    const status = this.claudeCodeStatusProjection(this.claudeCodeClient.getCachedStatus());
    return status.capabilities.chat ? { status, safetyEpoch: this.safetyEpoch(provider) } : null;
  }

  // Opens one main-owned, Ave-governed session after rechecking availability.
  async openTextSession(
    selection: SubscriptionChatRuntimeSelection,
    options: SubscriptionTextSessionOptions = {},
  ): Promise<SubscriptionTextSession> {
    this.assertRunning();
    const safeSelection = validSelection(selection);
    if (!safeSelection) throw new SubscriptionRuntimeServiceError("subscription-chat-unavailable");
    // Plan usage talks to the Responses API through its own transport (chatGptPlanTransport); it has no CLI text session.
    if (safeSelection.provider === "chatgpt-plan") {
      throw new SubscriptionRuntimeServiceError("subscription-chat-unavailable");
    }
    const safeFallbackSelection = options.fallbackSelection === undefined
      ? undefined
      : validSelection(options.fallbackSelection);
    if (
      options.fallbackSelection !== undefined
      && (
        !safeFallbackSelection
        || safeFallbackSelection.provider !== safeSelection.provider
        || safeSelection.provider !== "codex"
      )
    ) {
      throw new SubscriptionRuntimeServiceError("subscription-chat-unavailable");
    }
    const { status, safetyEpoch } = (options.continuation ? this.continuedProof(safeSelection.provider) : null)
      ?? await this.proveForTurn(safeSelection.provider);
    if (!status.capabilities.chat) throw new SubscriptionRuntimeServiceError("subscription-chat-unavailable");

    let effectiveSelection = safeSelection;
    if (isClaudeCodeSubscriptionProviderId(safeSelection.provider)) {
      // Claude Code's model list is local; the status above already covers the account.
      if (safeSelection.model !== undefined && !catalogChatModelIds("claude").includes(safeSelection.model)) {
        throw new SubscriptionRuntimeServiceError("subscription-model-not-supported");
      }
    } else if (
      safeSelection.provider === "codex"
      && (safeSelection.model !== undefined || safeFallbackSelection !== undefined)
    ) {
      // Persisted selections and transient sub-agent overrides bypass the renderer IPC. Re-enumerate against the current subscription-scoped catalog before
      // forwarding either model ID.
      const catalog = await this.listModels(safeSelection.provider);
      this.assertSafetyEpoch(effectiveSelection.provider, safetyEpoch);
      if (!catalog.status.capabilities.chat) {
        throw new SubscriptionRuntimeServiceError("subscription-chat-unavailable");
      }
      const selectable = (candidate: SubscriptionChatRuntimeSelection): boolean =>
        candidate.model === undefined || catalog.models.some((model) => model.id === candidate.model);
      if (!selectable(safeSelection)) {
        if (!safeFallbackSelection || !selectable(safeFallbackSelection)) {
          throw new SubscriptionRuntimeServiceError("subscription-model-not-supported");
        }
        this.emitAudit({ provider: "codex", outcome: "model-fallback" });
        effectiveSelection = safeFallbackSelection;
      }
    }

    this.assertSafetyEpoch(effectiveSelection.provider, safetyEpoch);
    return this.withStableErrors(async () => {
      this.assertSafetyEpoch(effectiveSelection.provider, safetyEpoch);
      const bridge = new SubscriptionToolBridge(options.tools);
      try {
        if (effectiveSelection.provider === "codex") {
          const runtime = this.createCodexConversationRuntime({
            ...this.codexTextRuntimePaths,
            onPlanUsage: (windows) => {
              if (this.safetyEpochIsCurrent("codex", safetyEpoch)) {
                this.codexClient.invalidatePlanUsageReads();
                this.recordPlanUsage("codex", windows);
              }
            },
          });
          return await this.trackVerifiedSession(new CodexSubscriptionTextSession(
            runtime,
            effectiveSelection,
            (kind) => this.rejectUnsafeRequest("codex", kind),
            bridge,
          ), safetyEpoch);
        }
        if (isClaudeCodeSubscriptionProviderId(effectiveSelection.provider)) {
          const paths = this.claudeCodeClient.getRuntimePaths();
          const runtime = this.createClaudeCodeConversationRuntime({
            resolveRuntime: () => this.claudeCodeClient.verifiedRuntime(),
            runtimeHome: paths.runtimeHome,
            workspaceDir: paths.workspaceDir,
            runtimeTempDir: paths.runtimeTempDir,
            bridge,
            cacheMarks: this.claudeCodeCacheMarks,
            onPlanUsage: (windows) => {
              if (this.safetyEpochIsCurrent("claude-code", safetyEpoch)) this.recordPlanUsage("claude-code", windows);
            },
            ...(effectiveSelection.model !== undefined ? { model: effectiveSelection.model } : {}),
          });
          return await this.trackVerifiedSession(runtime, safetyEpoch);
        }
        const acpProvider = effectiveSelection.provider;
        if (!isAcpRuntime(acpProvider)) throw new SubscriptionRuntimeServiceError("subscription-chat-unavailable");
        const mcpServers = bridge.tools.length === 0
          ? []
          : [await bridge.startMcpServer()];
        this.assertSafetyEpoch(effectiveSelection.provider, safetyEpoch);
        let unsafeHostRequest = false;
        const session = await this.acpRegistry.openTextSession(acpProvider, {
          onPlanUsage: (windows) => {
            if (this.safetyEpochIsCurrent(acpProvider, safetyEpoch)) this.recordPlanUsage(acpProvider, windows);
          },
          onHostRequest: (request) => {
            unsafeHostRequest = true;
            this.rejectUnsafeRequest(effectiveSelection.provider, request.kind);
          },
          mcpServers,
        });
        return await this.trackVerifiedSession(new BridgedAcpSubscriptionTextSession(
          session,
          bridge,
          () => unsafeHostRequest,
        ), safetyEpoch);
      } catch (error) {
        try {
          await bridge.stop();
        } catch {
          // Preserve the stable open failure rather than cleanup detail.
        }
        throw error;
      }
    });
  }

  // Stops all login and conversation children. Terminal and idempotent per service instance.
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    // Set synchronously before snapshotting so an already-held reference cannot add a late session while the active set is being drained.
    this.stopped = true;
    this.stopPromise = (async () => {
      const sessions = [...this.activeSessions];
      this.activeSessions.clear();
      await Promise.allSettled(sessions.map((session) => session.stop()));
      this.safelyVerified.clear();
      this.cachedStatuses.clear();
      this.cachedCatalogs.clear();
      this.chatGptPlan?.stop();
      this.codexClient.stop();
      await Promise.all([
        this.acpRegistry.stopAll(),
        this.claudeCodeClient.stop(),
      ]);
    })();
    return this.stopPromise;
  }

  private assertRunning(): void {
    if (this.stopped) {
      throw new SubscriptionRuntimeServiceError("subscription-operation-failed");
    }
  }

  /** The plan-usage runtime, for the inference transport. Throws not-configured when boot supplied none. */
  requireChatGptPlan(): ChatGptPlanRuntime {
    this.assertRunning();
    if (!this.chatGptPlan) throw new SubscriptionRuntimeServiceError("subscription-runtime-not-configured");
    return this.chatGptPlan;
  }

  private chatGptPlanStatus(): Promise<SubscriptionRuntimeStatus> {
    return this.chatGptPlan ? this.chatGptPlan.getStatus() : Promise.resolve(notConfiguredChatGptPlanStatus());
  }

  private projectCodexStatus(status: CodexSubscriptionStatus): SubscriptionRuntimeStatus {
    this.reconcileSafety("codex", status);
    return this.withPlanUsage(codexStatus(status, this.safelyVerified.has("codex")));
  }

  private projectAcpStatus(status: AcpSubscriptionStatus): SubscriptionRuntimeStatus {
    this.reconcileSafety(status.provider, status);
    return this.withPlanUsage(acpStatus(status, this.safelyVerified.has(status.provider)));
  }

  private projectClaudeCodeStatus(status: ClaudeCodeSubscriptionStatus): SubscriptionRuntimeStatus {
    this.reconcileSafety(status.provider, status);
    return this.claudeCodeStatusProjection(status);
  }

  private claudeCodeStatusProjection(status: ClaudeCodeSubscriptionStatus): SubscriptionRuntimeStatus {
    return this.withPlanUsage({
      provider: status.provider,
      runtime: status.runtime,
      connection: status.connection,
      planType: null,
      pendingLogin: status.pendingLogin,
      pendingDeviceCode: null,
      canOpenVerificationUrl: false,
      version: status.version,
      capabilities: verifiedRuntimeCapabilities(
        status.provider,
        this.safelyVerified.has(status.provider) && isConnectedAndReady(status),
      ),
    });
  }

  private recordPlanUsage(provider: SubscriptionRuntimeId, windows: readonly SubscriptionPlanUsageUpdate[]): void {
    if (this.stopped || !this.planUsage.update(provider, windows)) return;
    this.invalidateCachedReads(provider);
    notifyStatusChanged(provider);
  }

  private withPlanUsage(status: SubscriptionRuntimeStatus): SubscriptionRuntimeStatus {
    if (!isConnectedAndReady(status)) {
      this.planUsage.clear(status.provider);
      return status;
    }
    const planUsage = this.planUsage.get(status.provider);
    return planUsage ? { ...status, planUsage } : status;
  }

  private reconcileSafety(
    provider: SubscriptionRuntimeId,
    status: { readonly runtime: SubscriptionRuntimeState; readonly connection: SubscriptionConnectionState },
  ): void {
    if (isConnectedAndReady(status)) return;
    // Signed in but unproven contradicts no proof: a read like this must not cancel the one a turn is making.
    if (!this.safelyVerified.has(provider) && isSubscriptionRuntimeProvableOnUse({ runtime: status.runtime, connection: status.connection })) return;
    // A cached projection carries the proof; only losing one makes it stale.
    if (this.safelyVerified.has(provider)) this.invalidateCachedReads(provider);
    this.revokeSafety(provider);
  }

  // A state change bumps the read generation when it starts (invalidateSafety) and again when it ends, and no read that
  // overlaps it is kept: a status read while a logout is still running would otherwise cache the account as connected.
  private async mutating<T>(provider: SubscriptionRuntimeId, mutation: () => Promise<T>): Promise<T> {
    this.mutationsInFlight.set(provider, (this.mutationsInFlight.get(provider) ?? 0) + 1);
    try {
      return await mutation();
    } finally {
      const remaining = (this.mutationsInFlight.get(provider) ?? 1) - 1;
      if (remaining === 0) this.mutationsInFlight.delete(provider);
      else this.mutationsInFlight.set(provider, remaining);
      this.invalidateCachedReads(provider);
    }
  }

  // Live reads always refresh the cache; a read is kept only if no mutation or proof landed while it ran.
  private async readThrough<T>(
    cache: Map<SubscriptionRuntimeId, CachedRead<T>>,
    runtimeId: SubscriptionRuntimeId,
    options: SubscriptionReadOptions,
    read: () => Promise<T>,
    statusOf: (value: T) => SubscriptionRuntimeStatus,
  ): Promise<T> {
    if (runtimeId === "chatgpt-plan") return read();
    if (options.allowCached === true) {
      const cached = cache.get(runtimeId);
      if (cached && cached.expiresAt > Date.now()) return cached.value;
    }
    const generation = this.readGeneration(runtimeId);
    const value = await read();
    if (
      !this.stopped
      && !this.mutationsInFlight.has(runtimeId)
      && this.readGeneration(runtimeId) === generation
      && isSettledStatus(statusOf(value))
    ) {
      cache.set(runtimeId, this.cachedRead(value));
    }
    return value;
  }

  private cachedRead<T>(value: T): CachedRead<T> {
    return { value, expiresAt: Date.now() + SETTINGS_READ_CACHE_TTL_MS };
  }

  private readGeneration(provider: SubscriptionRuntimeId): number {
    return this.readGenerationByProvider.get(provider) ?? 0;
  }

  private async stopSessionsFor(provider: SubscriptionRuntimeId): Promise<void> {
    const sessions = [...this.activeSessions].filter((session) => session.provider === provider);
    // Session cleanup is best effort here: an auth/logout mutation must not be blocked by a third-party runtime that is already being force-stopped.
    await Promise.allSettled(sessions.map((session) => session.stop()));
  }

  // Synchronously revoke every proof tied to this provider and advance its epoch. Any in-flight verify/open operation that captured an earlier epoch must
  // fail closed rather than re-authorizing a newly selected runtime.
  private invalidateSafety(provider: SubscriptionRuntimeId): number {
    this.planUsage.clear(provider);
    this.invalidateCachedReads(provider);
    return this.revokeSafety(provider);
  }

  private revokeSafety(provider: SubscriptionRuntimeId): number {
    this.safelyVerified.delete(provider);
    const nextEpoch = this.safetyEpoch(provider) + 1;
    this.safetyEpochByProvider.set(provider, nextEpoch);
    return nextEpoch;
  }

  private safetyEpoch(provider: SubscriptionRuntimeId): number {
    return this.safetyEpochByProvider.get(provider) ?? 0;
  }

  private safetyEpochIsCurrent(provider: SubscriptionRuntimeId, epoch: number): boolean {
    return this.safetyEpoch(provider) === epoch;
  }

  private assertSafetyEpoch(provider: SubscriptionRuntimeId, epoch: number): void {
    this.assertSafetyEpochCurrent(provider, epoch);
    if (!this.safelyVerified.has(provider)) {
      throw new SubscriptionRuntimeServiceError("subscription-chat-unavailable");
    }
  }

  private assertSafetyEpochCurrent(provider: SubscriptionRuntimeId, epoch: number): void {
    this.assertRunning();
    if (!this.safetyEpochIsCurrent(provider, epoch)) {
      throw new SubscriptionRuntimeServiceError("subscription-chat-unavailable");
    }
  }

  private rejectUnsafeRequest(provider: SubscriptionRuntimeId, requestKind: string): void {
    this.invalidateSafety(provider);
    this.emitAudit({ provider, outcome: "host-request-rejected", requestKind });
  }

  private sessionFailed(provider: SubscriptionRuntimeId, error: unknown): void {
    this.invalidateSafety(provider);
    const reason = error instanceof ClaudeCodeSubscriptionError ? error.reason : undefined;
    this.emitAudit({ provider, outcome: "session-failed", ...(reason === undefined ? {} : { reason }) });
  }

  private emitAudit(event: SubscriptionRuntimeAuditEvent): void {
    try {
      const pending = this.audit?.(Object.freeze({ ...event }));
      void Promise.resolve(pending).catch(() => undefined);
    } catch {
      // Auditing cannot turn a deny/cleanup decision into a permissive one.
    }
  }

  private async trackSession(
    session: SubscriptionTextSession,
    safetyEpoch: number,
  ): Promise<SubscriptionTextSession> {
    if (this.stopped || !this.safetyEpochIsCurrent(session.provider, safetyEpoch) || !this.safelyVerified.has(session.provider)) {
      try {
        await session.stop();
      } catch {
        // Preserve the terminal service error rather than cleanup detail.
      }
      throw new SubscriptionRuntimeServiceError(
        this.stopped ? "subscription-operation-failed" : "subscription-chat-unavailable",
      );
    }
    let stopped = false;
    const tracked: SubscriptionTextSession = {
      provider: session.provider,
      streamTurn: (text, abortSignal, attachments, blocks) => this.streamTrackedSession(
        session,
        text,
        safetyEpoch,
        abortSignal,
        attachments,
        blocks,
      ),
      cancelActiveTurn: async () => {
        this.assertSafetyEpoch(session.provider, safetyEpoch);
        try {
          await session.cancelActiveTurn();
        } catch (error) {
          if (this.safetyEpochIsCurrent(session.provider, safetyEpoch)) {
            this.sessionFailed(session.provider, error);
          }
          throw stableError(error);
        }
      },
      stop: async () => {
        if (stopped) return;
        stopped = true;
        this.activeSessions.delete(tracked);
        try {
          await session.stop();
        } catch (error) {
          if (this.safetyEpochIsCurrent(session.provider, safetyEpoch)) {
            this.sessionFailed(session.provider, error);
          }
          throw stableError(error);
        }
      },
    };
    this.activeSessions.add(tracked);
    return Object.freeze(tracked);
  }

  private async trackVerifiedSession(
    session: SubscriptionTextSession,
    safetyEpoch: number,
  ): Promise<SubscriptionTextSession> {
    const tracked = await this.trackSession(session, safetyEpoch);
    try {
      this.assertSafetyEpoch(session.provider, safetyEpoch);
      return tracked;
    } catch (error) {
      try {
        await tracked.stop();
      } catch {
        // The outer session-open cleanup remains best effort.
      }
      throw error;
    }
  }

  private async *streamTrackedSession(
    session: SubscriptionTextSession,
    text: string,
    safetyEpoch: number,
    abortSignal?: AbortSignal,
    attachments?: readonly SubscriptionPromptAttachment[],
    blocks?: readonly string[],
  ): AsyncIterable<StreamEvent> {
    this.assertSafetyEpoch(session.provider, safetyEpoch);
    try {
      for await (const event of session.streamTurn(text, abortSignal, attachments, ...(blocks ? [blocks] : []))) {
        this.assertSafetyEpoch(session.provider, safetyEpoch);
        yield event;
      }
    } catch (error) {
      // User cancellation is an expected lifecycle event, not evidence that a previously verified subscription runtime became unsafe or unavailable.
      if (!isAbortError(error) && this.safetyEpochIsCurrent(session.provider, safetyEpoch)) {
        this.sessionFailed(session.provider, error);
      }
      throw stableError(error);
    }
  }

  private async withStableErrors<T>(operation: () => Promise<T>): Promise<T> {
    try {
      this.assertRunning();
      const result = await operation();
      this.assertRunning();
      return result;
    } catch (error) {
      throw stableError(error);
    }
  }
}

const statusChangedListeners = new Set<(provider: SubscriptionRuntimeId) => void>();

// Account gauges and a turn's re-proof change status outside settings mutations.
export function onSubscriptionRuntimeStatusChanged(listener: (provider: SubscriptionRuntimeId) => void): () => void {
  statusChangedListeners.add(listener);
  return () => { statusChangedListeners.delete(listener); };
}

function notifyStatusChanged(provider: SubscriptionRuntimeId): void {
  for (const listener of statusChangedListeners) listener(provider);
}

let service: SubscriptionRuntimeService | null = null;
let createPromise: Promise<SubscriptionRuntimeService> | null = null;
let stopPromise: Promise<void> | null = null;
let stopped = false;

// Lazily create the one main-owned service. The opener must be main-validated.
export async function getSubscriptionRuntimeService(
  openAuthorizationUrl: SubscriptionOpenAuthorizationUrl,
  options: GetSubscriptionRuntimeServiceOptions = {},
): Promise<SubscriptionRuntimeService> {
  if (stopped) throw new SubscriptionRuntimeServiceError("subscription-operation-failed");
  if (service) return service;
  if (!createPromise) {
    createPromise = SubscriptionRuntimeService.create(openAuthorizationUrl, options)
      .then(async (created) => {
        if (stopped) {
          await created.stop();
          throw new SubscriptionRuntimeServiceError("subscription-operation-failed");
        }
        service = created;
        return created;
      })
      .finally(() => {
        createPromise = null;
      });
  }
  return createPromise;
}

// Idempotently stop login and execution-capable subscription runtimes.
export function stopSubscriptionRuntimes(): Promise<void> {
  if (stopPromise) return stopPromise;
  stopped = true;
  stopPromise = (async () => {
    const active = service;
    service = null;
    if (active) await active.stop();
    const pending = createPromise;
    if (pending) {
      const late = await pending.catch(() => null);
      if (late && late !== active) await late.stop();
    }
  })().finally(() => {
    stopPromise = null;
  });
  return stopPromise;
}
