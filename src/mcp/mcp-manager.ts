import { EndedNotSavedError } from "../shared/ended-not-saved.js";
import { createSerialQueue } from "../lib/serial-queue.js";
import { MarketplaceError } from "../marketplace/errors.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { runWithCeiling } from "../tools/executor-ceiling.js";
import { contributedMcpAccess } from "./holder-demand.js";
import { findNameInTheWay, mcpStartFailureText } from "./isolation-start-refusal.js";
import { isHostStartShown, mcpTrustValue, openMcpAccess, prepareMcpAccess, readMcpAccess, trustWithHostStartShown, unavailableMcpFolders, type McpStdioAccess } from "./stdio-access.js";
import { workerEgressAllowedDomains } from "../permissions/egress-runtime.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { MxcProcessCleanupError } from "../permissions/mxc-extension-errors.js";
import { isHostProgramNotFound } from "../shared/host-program-path.js";
import { MCP_DIAGNOSTIC_MESSAGES } from "../shared/agent-plugin-mcp-diagnostic.js";
import { TrustedWindowsDesktopRequiredError } from "../permissions/extension-start-consent.js";
import { proveRemoval, removeContent } from "../marketplace/content/removal.js";
import { MCP_OAUTH_INDEX_KEY } from "../data/secret-document-store.js";
import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import { publishWithLocalPolicy } from "../marketplace/content/local-content-origin.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assertInstalledMcpFilesIntact, installedMcpFolders, prepareLegacyMcpPackages, retireLegacyMcpRecords, verifyInstalledMcpFiles } from "../marketplace/app/mcp-installer.js";
import { isCommittedAtomicWriteError } from "../lib/atomic-file.js";
import { join } from "node:path";
import { assertAveHomeInputWritable, isWindowsAveHomeAuthorityPath, readAveHomeInput, readAveHomeInputSync } from "../shared/ave-home-trust.js";
import type {
  McpAuthErrorCode,
  McpAuthStatus,
  McpAuthenticationResult,
  McpHttpServerConfig,
  McpManagementState,
  McpRouteChange,
  McpConfigMutationResult,
  McpResourceSummary,
  McpResourceTemplateSummary,
  McpServerConfig,
  McpServerConfigDto,
  McpServerState,
  McpToolCallOutput,
  McpUiResourceRead,
  ValidationResult,
} from "./types.js";
import { McpGovernance } from "./mcp-governance.js";
import { StdioOwnership } from "./stdio-ownership.js";
import { scrubShortError as scrubSecrets } from "../shared/dlp.js";
import type { McpSkill } from "./mcp-skills.js";
import { McpOAuthError, McpOAuthSession, tryMcpOAuthCredentialKey, type McpOAuthDependencies, type McpOAuthSecrets } from "./mcp-oauth.js";
import { ToolRegistry, type PreparedMcpRegistryReplacement } from "../tools/registry.js";
import type { Tool } from "../tools/base.js";
import type { McpClient, McpInputRequestResolver } from "./mcp-client.js";
import { FileLockReleaseError } from "../lib/with-file-lock.js";
import { writeAuthorityFileAtomicAtPath } from "../main/storage/feature-namespace.js";
import { createLogger } from "../lib/logger.js";
import { aveHome, WindowsAveHomeDaclRefusedError } from "../shared/ave-home.js";
import { type AveHomeAuthorityEffect, bindAveHomeAuthority, bindAveHomeFiles, withAveHomeAuthorityLock } from "../shared/ave-home-authority.js";
import { runMcpAdmittedTurn, withMcpStartAdmission } from "./mcp-start-admission.js";
import { MAX_SERVER_ID_LEN } from "../shared/mcp-app-partition.js";
import { t } from "../i18n/index.js";
import { studioConnectorSpecDigest } from "../studio/connector-digest.js";
import { containsStoredCredential } from "./studio-credential-guard.js";
import { bundledMcpPackageId, type PluginMcpOwner, type PluginMcpTrustStore, type PreparedPluginMcpProjection } from "./plugin-mcp-projection.js";
import type { PluginRuntimeGenerationAccess } from "../plugins/plugin-host-generation.js";
import { runSwitchableCall } from "../plugins/switched-off-call.js";
import { errorMessage } from "../shared/error-message.js";
import { boundBundledCredential, bundledConfigId, bundledCredentialDeclaration, bundledCredentialKey, parseBundledConfigId, readBoundBundledCredential, type BundledPackageRef } from "./bundled-credential.js";
import { MCP_CONFIG_RECOVERY_REQUIRED, MCP_CREDENTIAL_MIGRATION_FAILED, MCP_PACKAGE_START_FAILED, mcpNameInTheWayMessage, type McpNameInTheWay } from "../shared/mcp-error-code.js";
import { assertServerCurrent, bindConfigRevision, normalizedServers } from "./server-config.js";
import { assertHostRouteAllowed, requireLocalOwner, reviewedHostImage, stdioRoute } from "./stdio-route.js";
import { isMcpServerWrapped } from "../permissions/sandbox-capability.js";
import { userServerApproval, userServerFingerprint, userServerTrustSecretId, validMcpRoute, removedIsolationChoice, withIsolationChoice } from "./user-server-trust.js";
import {
  deferExtensionStart, dropExtensionStart, isExtensionStartConsentRequired, mcpStdioStartIdentity, mcpStdioStartKey, type PendingExtensionStart,
} from "../permissions/extension-start-consent.js";
import { probeExtensionStart } from "../permissions/os-sandbox.js";
const log = createLogger("mcp-manager");

function isStopFailure(error: unknown): boolean {
  return /^mcp-(stop-(timeout|unverified)|start-pending):/.test(errorMessage(error));
}

type OAuthSessionEntry = { fingerprint: string; session: McpOAuthSession };

interface BundledAccessReview {
  readonly projection: PreparedPluginMcpProjection;
  readonly trust: PluginMcpTrustStore;
  readonly current?: () => boolean;
}

function bundledAccessFingerprint(projection: PreparedPluginMcpProjection): string {
  const { pluginId, generationId, localId, fingerprint, localExecution } = projection.owner;
  return sha256Hex(JSON.stringify([pluginId, generationId, localId, fingerprint, localExecution?.sourceId, projection.approvalDigest]));
}

/** What a stored scope and its HOME belong to: a package from one publisher and one server key, across updates. */
function bundledAccessIdentity({ owner }: PreparedPluginMcpProjection): string {
  return sha256Hex(JSON.stringify([owner.pluginId, owner.publisher, owner.localId, owner.localExecution?.sourceId]));
}

const MAX_BLOCKED_SITES = 16;

interface BundledCredentialDeclaration {
  packageName: string;
  serverName: string;
  transport: "stdio" | "http";
  command?: string;
  url?: string;
  auth?: "api-key" | "oauth";
  /** OAuth metadata exactly as the server's projection carries it; part of its credential key. */
  oauth?: McpHttpServerConfig["oauth"];
  apiKeyEnv?: string;
  apiKeyHeader?: string;
  credentialDefinition?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface BundledCredentialSource {
  list(): readonly BundledCredentialDeclaration[];
  reconnect(packageName: string, serverName: string): Promise<void>;
  /** Only a verified installed set can authorize pruning; undefined means ownership is unknown. */
  installedPackages(): Promise<ReadonlySet<string> | undefined>;
}

export interface BundledSecretStore {
  getSecret(key: string): Promise<string | null>;
  getEncryptedSecret?(key: string): Promise<string | null>;
  setSecret(key: string, value: string, options?: { requireEncrypted: boolean }): Promise<void>;
  deleteSecret(key: string): Promise<void>;
}

import {
  bindSelectedMcpApiKey, mcpLaunchFingerprint, mcpPackageLaunchFingerprint, mcpSelectedCredentialKey, parseMcpSelection,
  readBoundSelectedMcpApiKey, readMcpSelection, readMcpSelectionSync, selectedMcpPackageMatchesLaunch, usesWindowsMcpSelection,
  type McpPackageRevision, type McpSelection,
} from "./windows-mcp-selection.js";

interface McpConfigFile {
  servers: McpServerConfig[];
  loaded: boolean;
  primaryInvalid: boolean;
  selection?: McpSelection;
}

// The NUL prefix keeps withheld evidence outside the server-ID key space.
const WITHHELD_OAUTH_PREFIX = "\0withheld:";

/** Only the exact stored identifier can establish ownership for removal. */
function bundledGrantOwner(serverId: string): BundledPackageRef | undefined {
  try {
    const parsed = parseBundledConfigId(serverId);
    return parsed && bundledConfigId(parsed.packageRef, parsed.server) === serverId ? parsed.packageRef : undefined;
  } catch {
    return undefined;
  }
}

function preserveUnmatchedOAuthGrant(index: Record<string, string>, serverId: string, key: string): void {
  index[`${WITHHELD_OAUTH_PREFIX}${JSON.stringify([serverId, key])}`] = key;
}

const MCP_API_KEY_PREFIX = "mcp.server.apiKey.";

function serverApiKeySecretId(serverId: string): string {
  return `${MCP_API_KEY_PREFIX}${encodeURIComponent(serverId)}`;
}

class McpCredentialMigrationError extends Error {
  readonly code = MCP_CREDENTIAL_MIGRATION_FAILED;
  constructor() {
    super(`${MCP_CREDENTIAL_MIGRATION_FAILED}: MCP API key migration failed. Server startup is blocked; check encrypted secret storage and reload.`);
    this.name = "McpCredentialMigrationError";
  }
}

class McpConfigRecoveryError extends Error {
  readonly code = MCP_CONFIG_RECOVERY_REQUIRED;
  constructor(cause?: unknown) {
    super(`${MCP_CONFIG_RECOVERY_REQUIRED}: Server configuration recovery failed; repair configuration and credentials before restarting`, cause === undefined ? undefined : { cause });
    this.name = "McpConfigRecoveryError";
  }
}

/** Malformed existing configuration must never be overwritten. */
class McpConfigFileInvalidError extends Error {
  readonly code = "mcp-config-invalid";
  constructor(message: string) {
    super(message);
    this.name = "McpConfigFileInvalidError";
  }
}

function oauthErrorCode(error: unknown, status: McpAuthStatus | undefined): McpAuthErrorCode {
  if (error instanceof McpOAuthError) return error.code;
  return status === "required" ? "mcp-auth-required" : "mcp-auth-failed";
}

const defaultConfigPath = (): string => join(aveHome(), "mcp", "servers.json");

/** What a person agreed to or declined when asked about an unconfined server start. */
function sameStartIdentity(a: McpServerConfig, b: McpServerConfig): boolean {
  return mcpStdioStartIdentity(a) === mcpStdioStartIdentity(b);
}

function validatedApiKey(value: unknown): string {
  if (typeof value !== "string") throw new Error("MCP credential must be text");
  if (/[\r\n\x00-\x08\x0B-\x1F\x7F]/u.test(value)) {
    throw new Error(`[mcp-manager] ${t("be_mcpManager.apiKeyControlChars")}`);
  }
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`[mcp-manager] ${t("be_mcpManager.apiKeyEmpty")}`);
  if (trimmed.length > 4096) throw new Error(`[mcp-manager] ${t("be_mcpManager.apiKeyTooLong")}`);
  return trimmed;
}

interface PreparedBundledMcpRecord {
  projection: PreparedPluginMcpProjection;
  client: McpClient;
  baseTools: readonly Tool[];
  tools: readonly Tool[];
  reused: boolean;
  oauthSession?: McpOAuthSession;
  stagedOAuth?: { stableId: string; entry: OAuthSessionEntry; previous: OAuthSessionEntry };
}

export class BundledMcpCleanupError extends Error {}

export interface BundledMcpDegradedState {
  readonly pluginId: string;
  readonly generationId: string;
  readonly localId: string;
  readonly code: keyof typeof MCP_DIAGNOSTIC_MESSAGES.connection;
  /** With `name-in-the-way` only. */
  readonly blocked?: McpNameInTheWay;
  readonly message: string;
  readonly retryable: boolean;
  readonly lastAttemptAt: string;
}

export interface PreparedBundledMcpGeneration {
  readonly pluginId: string;
  readonly generationId: string;
  readonly predecessorServerIds: readonly string[];
  readonly predecessorToolNames: readonly string[];
  readonly records: readonly PreparedBundledMcpRecord[];
  readonly degraded: readonly BundledMcpDegradedState[];
  readonly registryReplacement: PreparedMcpRegistryReplacement;
  readonly pendingStarts: readonly { projection: PreparedPluginMcpProjection; start: PendingExtensionStart }[];
  readonly targetServerId?: string;
  readonly governancePublication: { assertAdmitted(): void; publish(): void };
  published: boolean;
}

export class McpManager {
  private clients = new Map<string, McpClient>();
  /** The config whose start waits for a person, per server id. */
  private readonly bundledStarts = new Map<string, { owner: PluginMcpOwner; start: PendingExtensionStart; drop: () => void }>();
  private readonly unconfinedStarts = new Map<string, McpServerConfig>();
  /** Why a server's last start failed, shown on its row until the next start, stop or removal. */
  private readonly startFailures = new Map<string, string>();
  private readonly oauthSessions = new Map<string, OAuthSessionEntry>();
  private readonly bundledOAuthSessions = new Map<string, { fingerprint: string; session: McpOAuthSession }>();
  private readonly bundledOAuthRuntimeIds = new Map<string, string>();
  /** An OAuth session stays attached to its exact published client through retirement. */
  private readonly bundledOAuthClients = new Map<McpClient, McpOAuthSession>();
  private readonly bundledClientLeases = new Map<McpClient, { count: number; onDrain?: () => Promise<void> }>();
  private readonly retiredBundledClients = new WeakSet<McpClient>();
  private readonly processes = new StdioOwnership();
  private oauthStoreWork: Promise<void> = Promise.resolve();
  /** Unreadable credential indexes pause cleanup until a successful rebuild. */
  private oauthIndexUnreadable = false;
  /** Pruning waits until package transactions are closed. */
  private packageTransactionsIdle: () => boolean = () => true;
  private readonly deferredBundledReconciles = new Set<BundledPackageRef["kind"]>();
  /** Reinstall sessions wait for committed removal revocations before loading grants. */
  private readonly pendingBundledRemovals = new Map<string, Promise<void>>();
  private readonly authentications = new Map<string, Promise<McpAuthenticationResult>>();
  private readonly oauthRetirements = new Map<string, number>();
  private readonly bundledCredentialLocks = new Map<string, Promise<void>>();
  private oauthShutdownGeneration = 0;
  private bundledOwners = new Map<string, PluginMcpOwner>();
  private readonly bundledStableIds = new Map<string, string>();
  private readonly bundledCredentialSources = new Map<BundledPackageRef["kind"], BundledCredentialSource>();
  private readonly bundledReconnect = new AsyncLocalStorage<{
    stableId: string;
    oauthCandidate?: McpOAuthSession;
    finalizations: Promise<Error | undefined>[];
  }>();
  private activeBundledServerIds = new Set<string>();
  private bundledDegraded = new Map<string, readonly BundledMcpDegradedState[]>();
  private readonly bundledBaseTools = new WeakMap<Tool, Tool>();
  private readonly bundledToolSnapshots = new Map<string, readonly Tool[]>();
  private generationAccess: Pick<PluginRuntimeGenerationAccess, "acquireExact"> | undefined;
  private readonly configPath: string;
  private readonly configLockPath: string;
  private readonly configFiles: ReturnType<typeof bindAveHomeFiles>;
  private readonly admitConfigEffect: ReturnType<typeof bindAveHomeAuthority>;
  /** Serialize config read-modify-write operations to prevent races. */
  private readonly withConfigLock = createSerialQueue();
  private readonly blockedSites = new Map<string, readonly string[]>();
  private readonly bundledAccessReviews = new Map<string, BundledAccessReview>();
  private removedUserServer: { config: McpServerConfig; trust: string | null; packageRevision?: McpPackageRevision } | undefined;
  private configRecoveryBlocked = false;

  private withConfigFileLock<T>(fn: () => Promise<T>): Promise<T> {
    // Lock a stable sibling sentinel so Windows atomic config replacement is not disturbed.
    return withAveHomeAuthorityLock(this.configLockPath, fn);
  }

  constructor(
    private readonly governance: McpGovernance,
    private readonly toolRegistry: ToolRegistry,
    private readonly networkFetch: typeof fetch,
    configPath?: string,
    private readonly inputResolverFactory?: (serverId: string) => McpInputRequestResolver,
    /** Emit once for permanent retirement, never reconnect; consumers disable cards and clear partitions. */
    private readonly onServerDisconnected?: (serverId: string) => void,
    private readonly bundledSecrets?: BundledSecretStore,
    private readonly oauthPresentation?: Omit<McpOAuthDependencies, "networkFetch">,
  ) {
    this.configPath = configPath ?? defaultConfigPath();
    this.configLockPath = `${this.configPath}.guard`;
    this.configFiles = bindAveHomeFiles(this.configPath);
    this.admitConfigEffect = bindAveHomeAuthority(this.configPath);
  }

  setPluginGenerationAccess(access: Pick<PluginRuntimeGenerationAccess, "acquireExact">): void {
    this.generationAccess = access;
  }

  /** Registered tools and all other bundled calls share the exact-generation lease acquisition path. */
  private async acquireOwnerLease(owner: { pluginId: string; activationId: string }): Promise<{ switchedOff?: AbortSignal; release(): void }> {
    const access = this.generationAccess;
    if (!access) throw new Error("plugin generation access is not configured for bundled MCP");
    return access.acquireExact(owner.pluginId, owner.activationId);
  }

  /** Bundled sign-in pruning waits while this reports an open package transaction. */
  setPackageTransactionProbe(probe: () => boolean): void {
    this.packageTransactionsIdle = probe;
  }

  registerBundledCredentialSource(kind: BundledPackageRef["kind"], source: BundledCredentialSource): void {
    this.bundledCredentialSources.set(kind, source);
    void this.reconcileBundledOAuthCredentials(kind, source);
  }

  /** Refuse a first content inventory if reconciliation could retire an existing grant. */
  async hasRetainedAgentPluginOAuth(name?: string): Promise<boolean> {
    const secrets = this.oauthPresentation?.secrets;
    if (!secrets) return false;
    const index = await this.readOAuthIndex(secrets);
    return !index || [...Object.keys(index), ...this.bundledOAuthSessions.keys()].some((id) => {
      const owner = bundledGrantOwner(id);
      // An unknown owner cannot prove an empty inventory or identify a specific package.
      if (!owner) return name === undefined && id.startsWith("bundled:");
      return owner.kind === "agent-plugin" && (name === undefined || owner.name === name);
    });
  }

  /** For files the person removes by name while no ledger lists them. */
  async revokeAgentPluginOAuth(name: string): Promise<void> {
    const completed = await this.revokeRemovedBundledPackage({ kind: "agent-plugin", name });
    if (!completed || await this.hasRetainedAgentPluginOAuth(name)) {
      throw new MarketplaceError("PACKAGE_SIGN_IN_NOT_DELETED", "agent plugin sign-in could not be removed");
    }
  }

  /** Committed removal revokes grants even if a same-id reinstall already appears in the installed set. */
  reconcileBundledCredentials(kind: BundledPackageRef["kind"]): Promise<void>;
  reconcileBundledCredentials(kind: "plugin", options: { removed: string }): Promise<void>;
  reconcileBundledCredentials(kind: BundledPackageRef["kind"], options?: { removed: string }): Promise<void> {
    if (options && kind !== "plugin") throw new Error("Agent Plugin credential retirement requires verified inventory");
    const revoked = options ? this.revokeRemovedBundledPackage({ kind: "plugin", name: options.removed }) : Promise.resolve();
    const source = this.bundledCredentialSources.get(kind);
    return Promise.all([revoked, source ? this.reconcileBundledOAuthCredentials(kind, source) : undefined]).then(() => undefined);
  }

  /** Include unrecognized ids: their grants cannot be deleted through another server's entry. */
  private sharedOAuthKeys(index: Record<string, string>, additional: ReadonlyMap<string, string>): Set<string> {
    const owners = new Map<string, string>();
    const shared = new Set<string>([MCP_OAUTH_INDEX_KEY]);
    const claim = (id: string, key: string) => {
      const prior = owners.get(key);
      if (prior !== undefined && prior !== id) shared.add(key);
      owners.set(key, id);
    };
    for (const [id, key] of Object.entries(index)) claim(id, key);
    for (const [id, key] of additional) claim(id, key);
    for (const [id, { session }] of this.bundledOAuthSessions) claim(id, session.credentialKey);
    for (const [id, { session }] of this.oauthSessions) claim(id, session.credentialKey);
    return shared;
  }

  private revokeRemovedBundledPackage(packageRef: BundledPackageRef): Promise<boolean> {
    const ofPackage = (serverId: string): boolean => {
      const owner = bundledGrantOwner(serverId);
      return owner?.kind === packageRef.kind && owner.name === packageRef.name;
    };
    const retired = new Map<string, string>();
    for (const stableId of this.bundledAccessReviews.keys()) {
      if (ofPackage(stableId)) {
        this.bundledAccessReviews.delete(stableId);
        this.blockedSites.delete(stableId);
      }
    }
    for (const stableId of [...this.bundledOAuthSessions.keys()]) {
      if (ofPackage(stableId)) retired.set(stableId, this.retireBundledSession(stableId));
    }
    const removal = `${packageRef.kind}/${packageRef.name}`;
    let completed = !this.oauthPresentation;
    const work = this.queueOAuthStoreWork(async (secrets) => {
      const index = await this.readOAuthIndex(secrets);
      if (!index) return;
      const targets = Object.keys(index).filter(ofPackage);
      const keys = new Set([...retired.values(), ...targets.map((id) => index[id])]);
      const shared = this.sharedOAuthKeys(index, retired);
      for (const key of keys) if (shared.has(key)) return;
      for (const key of keys) await secrets.deleteSecret(key);
      for (const id of targets) delete index[id];
      if (targets.length) await this.writeOAuthIndex(secrets, index);
      completed = true;
    });
    this.pendingBundledRemovals.set(removal, work);
    void work.then(() => {
      if (this.pendingBundledRemovals.get(removal) === work) this.pendingBundledRemovals.delete(removal);
    });
    return work.then(() => completed);
  }

  private retireBundledSession(stableId: string): string {
    const { session } = this.bundledOAuthSessions.get(stableId)!;
    session.dispose();
    this.bundledOAuthSessions.delete(stableId);
    for (const [serverId, mapped] of [...this.bundledOAuthRuntimeIds]) {
      if (mapped === stableId) this.bundledOAuthRuntimeIds.delete(serverId);
    }
    return session.credentialKey;
  }

  packageTransactionsSettled(): void {
    for (const kind of [...this.deferredBundledReconciles]) void this.reconcileBundledCredentials(kind);
  }

  private packageRefFromApproval(packageId: string): BundledPackageRef {
    const separator = packageId.indexOf("/");
    const kind = packageId.slice(0, separator);
    const name = packageId.slice(separator + 1);
    if ((kind !== "plugin" && kind !== "agent-plugin" && kind !== "local-agent-plugin") || !name) {
      throw new Error("bundled MCP approval has an invalid package identity");
    }
    return { kind, name };
  }

  bundledCredentialRefForConfigId(id: string): { packageRef: BundledPackageRef; server: string } | null {
    const owner = this.bundledOwners.get(id);
    if (owner && this.activeBundledServerIds.has(id)) {
      return { packageRef: this.packageRefFromApproval(bundledMcpPackageId(owner)), server: owner.localId };
    }
    return parseBundledConfigId(id);
  }

  bundledServerIdsForPlugin(pluginId: string): readonly string[] {
    return Object.freeze(
      [...this.bundledOwners]
        .filter(([serverId, owner]) =>
          this.activeBundledServerIds.has(serverId) && owner.pluginId === pluginId)
        .map(([serverId]) => serverId),
    );
  }

  getBundledGenerationDegraded(
    pluginId: string,
    generationId: string,
  ): readonly BundledMcpDegradedState[] {
    return this.bundledDegraded.get(`${pluginId}\0${generationId}`) ?? [];
  }

  async loadFromConfig(options?: { boot?: boolean }): Promise<McpServerConfig[]> {
    return this.withConfigFileLock(async () => {
      const result = await this.loadConfigFile(options?.boot);
      return result.servers;
    });
  }

  /** Move legacy keys before rewriting the file; a failed migration never starts a server. */
  private async loadConfigFile(boot = false): Promise<McpConfigFile> {
    this.assertConfigRecoverable();
    const result = await this.readConfigFile();
    if (usesWindowsMcpSelection(this.configPath)) {
      if (!result.loaded) return result;
      const selection = result.selection ?? await this.migrateMcpSelection(result.servers);
      if (boot || !result.selection) await this.retireLegacyMcpSelection(selection, result.servers);
      const servers = await Promise.all(result.servers.map(async (config) => {
        const { apiKey: legacyKey, ...safe } = config;
        if ((config.auth !== "api-key" && legacyKey === undefined) || !selectedMcpPackageMatchesLaunch(selection, config)) {
          return safe as McpServerConfig;
        }
        const key = await this.readSelectedSecret(selection, serverApiKeySecretId(config.id), config);
        return { ...safe, ...(key ? { apiKey: key } : {}) } as McpServerConfig;
      }));
      return { ...result, servers, selection };
    }
    const legacy = result.servers.filter((config) => config.apiKey !== undefined);
    if (legacy.length > 0) {
      try {
        assertAveHomeInputWritable(this.configPath);
        for (const config of legacy) {
          // A refused scrub can safely leave both copies. The inline copy is still the source for a later import.
          if (isWindowsAveHomeAuthorityPath(this.configPath)) this.admitConfigEffect();
          await this.storeServerApiKey(config.id, validatedApiKey(config.apiKey));
        }
        await this.saveConfigs(result.servers);
      } catch (error) {
        if (error instanceof WindowsAveHomeDaclRefusedError) throw error;
        throw new McpCredentialMigrationError();
      }
    }
    const servers = await Promise.all(result.servers.map(async (config) => {
      const { apiKey: _legacyKey, ...safe } = config;
      const stored = config.auth === "api-key" || config.apiKey !== undefined
        ? await this.bundledSecrets?.getSecret(serverApiKeySecretId(config.id)) : null;
      return { ...safe, ...(stored ? { apiKey: stored } : {}) } as McpServerConfig;
    }));
    return { ...result, servers };
  }

  private async readEncryptedMcpSecret(key: string): Promise<string | null> {
    const store = this.bundledSecrets;
    if (!store) return null;
    return store.getEncryptedSecret ? store.getEncryptedSecret(key) : store.getSecret(key);
  }

  private async readSelectedSecret(selection: McpSelection, key: string, config?: McpServerConfig): Promise<string | null> {
    const revision = selection.credentials[key];
    if (!revision) return null;
    const value = await this.readEncryptedMcpSecret(mcpSelectedCredentialKey(key, revision));
    if (value == null) throw new McpCredentialMigrationError();
    return config ? readBoundSelectedMcpApiKey(config, value) : value;
  }

  private async readUserServerTrust(config: McpServerConfig): Promise<string | null> {
    const key = userServerTrustSecretId(config.id);
    if (!usesWindowsMcpSelection(this.configPath)) {
      if (config.sandboxEnabled !== undefined) return this.readEncryptedMcpSecret(key);
      const legacy = await this.bundledSecrets?.getSecret(key) ?? null;
      return legacy?.startsWith("{") ? this.readEncryptedMcpSecret(key) : legacy;
    }
    const selection = await readMcpSelection(this.configPath);
    return selection ? this.readSelectedSecret(selection, key) : null;
  }

  /** Commit once at the first verified load. A selected v2 file retires the legacy reader. */
  private async migrateMcpSelection(servers: McpServerConfig[]): Promise<McpSelection> {
    const changes = new Map<string, string | null>();
    const keysToRetire = new Set<string>();
    assertAveHomeInputWritable(this.configPath);
    this.admitConfigEffect();
    const { packages, recordsDigest } = await prepareLegacyMcpPackages(aveHome(), servers);
    try {
      for (const server of servers) {
        const apiKey = serverApiKeySecretId(server.id);
        const trust = userServerTrustSecretId(server.id);
        if (server.apiKey !== undefined && server.auth !== "api-key") throw new McpCredentialMigrationError();
        // Legacy marketplace launches have already been verified against their install records.
        // Bind the original encrypted ID slot to this launch before committing the v2 selector.
        if (server.auth === "api-key") {
          const stored = await this.bundledSecrets?.getSecret(apiKey);
          const legacyKey = server.apiKey ?? await this.readEncryptedMcpSecret(apiKey);
          if (legacyKey != null) {
            const key = validatedApiKey(legacyKey);
            if (stored != null && stored !== key) throw new McpCredentialMigrationError();
            changes.set(apiKey, key);
            if (stored != null) keysToRetire.add(apiKey);
          }
        }
        const fingerprint = server.sandboxEnabled === undefined ? await this.bundledSecrets?.getSecret(trust) : await this.readEncryptedMcpSecret(trust);
        if (fingerprint != null && mcpTrustValue(fingerprint) === userServerFingerprint(server)) {
          changes.set(trust, fingerprint);
          keysToRetire.add(trust);
        }
      }
      return await this.saveMcpSelection(servers, { credentials: {}, packages }, changes, undefined, { recordsDigest, keysToRetire });
    } catch (error) {
      if (error instanceof WindowsAveHomeDaclRefusedError) throw error;
      throw new McpCredentialMigrationError();
    }
  }

  private async retireLegacyMcpSelection(selection: McpSelection, servers: readonly McpServerConfig[]): Promise<void> {
    const retired = selection.legacyRetirement;
    if (!retired) return;
    if (retired.recordsDigest) {
      try {
        await retireLegacyMcpRecords(aveHome(), retired.recordsDigest);
      } catch (error) {
        log.warn({ err: error }, "Legacy MCP install record retirement is pending");
      }
    }
    const store = this.bundledSecrets;
    if (!store) return;
    for (const [key, revision] of Object.entries(retired.credentials)) {
      const evidence = mcpSelectedCredentialKey(key, revision);
      try {
        const server = servers.find(({ id }) => serverApiKeySecretId(id) === key || userServerTrustSecretId(id) === key);
        const current = selection.credentials[key];
        if (!server || !current || !selectedMcpPackageMatchesLaunch(selection, server)) continue;
        const verify = (encrypted: string | null) => {
          if (encrypted === null) return null;
          if (key === serverApiKeySecretId(server.id)) return readBoundSelectedMcpApiKey(server, encrypted);
          return mcpTrustValue(encrypted) === userServerFingerprint(server) ? encrypted : null;
        };
        const verified = verify(await this.readEncryptedMcpSecret(evidence));
        if (verified === null || (current !== revision
          && verify(await this.readEncryptedMcpSecret(mcpSelectedCredentialKey(key, current))) === null)) continue;
        const previous = await store.getSecret(key);
        if (previous !== null) {
          if (verified !== previous) continue;
          this.admitConfigEffect();
          await store.deleteSecret(key);
        }
        if (current !== revision) {
          this.admitConfigEffect();
          await store.deleteSecret(evidence);
        }
      } catch (error) {
        log.warn({ err: error }, "Legacy MCP credential retirement is pending");
      }
    }
  }

  private async retireMcpSecrets(keys: Iterable<string>): Promise<void> {
    for (const key of keys) {
      try {
        this.admitConfigEffect();
        await this.bundledSecrets?.deleteSecret(key);
      } catch (error) {
        log.warn({ err: error }, "MCP credential retirement is pending");
      }
    }
  }

  private async saveMcpSelection(
    servers: McpServerConfig[], previous: McpSelection, changes: ReadonlyMap<string, string | null>,
    packageUpdate?: { id: string; revision: McpPackageRevision | null },
    migration?: { recordsDigest?: string; keysToRetire: ReadonlySet<string> },
    beforeWrite?: () => void,
  ): Promise<McpSelection> {
    const ids = new Set(servers.map(({ id }) => id));
    const credentials = { ...previous.credentials };
    const packages = Object.fromEntries(Object.entries(previous.packages).filter(([id]) => ids.has(id)));
    if (packageUpdate?.revision === null) {
      // A standalone import replaces the selected package, including its launch fingerprint.
      delete packages[packageUpdate.id];
    } else if (packageUpdate) {
      const config = servers.find(({ id }) => id === packageUpdate.id);
      if (!config || packageUpdate.revision.launchFingerprint !== mcpPackageLaunchFingerprint(config, packageUpdate.revision)) {
        throw new Error("MCP package does not match its launch");
      }
      packages[packageUpdate.id] = packageUpdate.revision;
    }
    for (const [key, value] of changes) {
      if (value === null) { delete credentials[key]; continue; }
      if (!this.bundledSecrets) throw new Error("MCP credentials require encrypted secret storage");
      const revision = randomUUID();
      const stagedKey = mcpSelectedCredentialKey(key, revision);
      const server = servers.find(({ id }) => serverApiKeySecretId(id) === key);
      const encryptedValue = server ? bindSelectedMcpApiKey(server, value) : value;
      this.admitConfigEffect();
      await this.bundledSecrets.setSecret(stagedKey, encryptedValue, { requireEncrypted: true });
      if (await this.readEncryptedMcpSecret(stagedKey) !== encryptedValue) throw new Error("MCP credential staging could not be verified");
      credentials[key] = revision;
    }
    const legacyRetirement = migration && (migration.recordsDigest || migration.keysToRetire.size)
      ? {
          recordsDigest: migration.recordsDigest,
          credentials: Object.fromEntries([...migration.keysToRetire].map((key) => {
            const revision = credentials[key];
            if (!revision) throw new McpCredentialMigrationError();
            return [key, revision];
          })),
        }
      : previous.legacyRetirement;
    const selection: McpSelection = { credentials, packages, legacyRetirement };
    const document = { version: 2, servers: this.persistedConfigs(servers), ...selection };
    parseMcpSelection(document);
    try {
      await this.writeConfigDocument(JSON.stringify(document, null, 2), beforeWrite);
    } catch (error) {
      if (!isCommittedAtomicWriteError(error)) throw error;
      log.warn({ err: error }, "MCP selection committed before the durability check failed");
    }
    return selection;
  }

  private async storeServerApiKey(serverId: string, value: string): Promise<void> {
    if (!this.bundledSecrets) throw new Error("MCP API keys require encrypted secret storage");
    await this.bundledSecrets.setSecret(serverApiKeySecretId(serverId), value, { requireEncrypted: true });
  }

  /** Only a parsed primary config authorizes credential cleanup; fallback or missing data does not. */
  private async readConfigFile(): Promise<McpConfigFile> {
    // Read one verified primary buffer: a file
    // pending review in the home content trust manifest reads as absent, so its servers neither connect nor survive a rewrite.
    const candidates = new Map<string, string>();
    for (const path of [this.configPath]) {
      const input = await readAveHomeInput(path);
      if (input.status === "trusted") candidates.set(path, input.bytes.toString("utf-8"));
      else if (input.status === "untrusted") log.warn("MCP server config is waiting for review and is not loaded: %s", path);
    }
    const candidatePaths = [...candidates.keys()];

    if (candidatePaths.length === 0) {
      log.info("MCP server config file missing: %s", this.configPath);
      return { servers: [], loaded: false, primaryInvalid: false };
    }

    // Refuse writes over existing malformed user configuration.
    let primaryInvalid = false;
    for (const path of candidatePaths) {
      try {
        const raw = candidates.get(path)!;
        if (!raw.trim()) {
          if (path === candidatePaths[candidatePaths.length - 1]) {
            return { servers: [], loaded: false, primaryInvalid };
          }
      log.warn(`Empty config file detected, falling back to next candidate: ${path}`);
          continue;
        }
        const parsed = JSON.parse(raw) as unknown;
        const servers = normalizedServers(parsed);
      log.info(`${servers.length} MCP server configs loaded`);
        const selection = usesWindowsMcpSelection(this.configPath) ? parseMcpSelection(parsed) : undefined;
        return { servers, loaded: path === this.configPath, primaryInvalid, selection };
      } catch (err) {
        if (path === this.configPath) primaryInvalid = true;
      log.error({ err }, "Config file parse failed");
      }
    }

    return { servers: [], loaded: false, primaryInvalid };
  }

  /** Existing unreadable configuration blocks writes to preserve user contents. */
  private async loadConfigForWrite(): Promise<McpServerConfig[]> {
    // A primary pending review is never rewritten from its absent view.
    assertAveHomeInputWritable(this.configPath);
    const { servers, loaded, primaryInvalid } = await this.loadConfigFile();
    if (primaryInvalid) {
      throw new McpConfigFileInvalidError(`[mcp-manager] ${t("be_mcpManager.configFileInvalid", { path: this.configPath })}`);
    }
    if (!loaded && usesWindowsMcpSelection(this.configPath)) await prepareLegacyMcpPackages(aveHome(), []);
    return servers;
  }

  async connectAll({ boot = false }: { boot?: boolean } = {}): Promise<{ connected: string[]; failed: Array<{ id: string; error: string }> }> {
    const shutdown = this.oauthShutdownGeneration;
    const { servers: configs, loaded } = await this.withConfigFileLock(() => this.loadConfigFile(boot));
    // A stopped boot cannot reconcile grants. Only Windows reconciles an empty selection on startup.
    if (boot && (shutdown !== this.oauthShutdownGeneration || (configs.length === 0 && process.platform !== "win32"))) {
      return { connected: [], failed: [] };
    }
    if (loaded) await this.reconcileOAuthCredentials(configs);
    else log.warn("MCP server configuration was not loaded from its file; stored authorization cleanup skipped");

    if (shutdown !== this.oauthShutdownGeneration) throw new Error("MCP connection retired");
    const results = await Promise.allSettled(
      configs.map((config) => this.connectServer(config).then(() => config.id)),
    );

    const connected: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];

    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status === "fulfilled") {
        connected.push(result.value);
      } else {
        const message = errorMessage(result.reason);
        failed.push({ id: configs[i].id, error: message });
      log.warn(`Server connection failed (${configs[i].id}): %s`, message);
      }
    }

    log.info(
      `Connection result: ${connected.length} succeeded, ${failed.length} failed`,
    );
    return { connected, failed };
  }

  private forgetUnconfinedStart(serverId: string): void {
    this.unconfinedStarts.delete(serverId);
    this.startFailures.delete(serverId);
    dropExtensionStart(mcpStdioStartKey(serverId));
  }

  async connectServer(config: McpServerConfig, opts: { force?: boolean; requested?: boolean } = {}): Promise<void> {
    return this.connectUserServer(config, opts.force ?? false, undefined, undefined, opts.requested);
  }

  private assertSelectedLaunchCurrent(config: McpServerConfig, selected: McpSelection): void {
    const current = readMcpSelectionSync(this.configPath, config);
    const trust = userServerTrustSecretId(config.id);
    if (current?.credentials[trust] !== selected.credentials[trust]
      || !isDeepStrictEqual(current?.packages[config.id], selected.packages[config.id])) {
      throw new Error("MCP install record is no longer selected");
    }
    if (config.auth === "api-key") {
      const key = serverApiKeySecretId(config.id);
      if (current?.credentials[key] !== selected.credentials[key]) throw new Error("MCP credential is no longer selected");
    }
  }

  private async connectUserServer(input: McpServerConfig, force: boolean, authenticated?: McpOAuthSession, owner?: () => boolean, requested = false): Promise<void> {
    this.assertConfigRecoverable();
    if (!validMcpRoute(input)) throw new Error("invalid-mcp-route: Invalid server confinement setting");
    const config = structuredClone(input);
    const epoch = this.oauthEpoch(config.id);
    const explicit = config.sandboxEnabled !== undefined;
    const checkPolicy = explicit ? this.governance.bindLaunchPolicy() : undefined;
    if (config.sandboxEnabled === false) requireLocalOwner(owner);
    const image = config.sandboxEnabled === false ? reviewedHostImage(config) : undefined;
    // An edited command, args, env or cwd is another start: no earlier answer covers it. Decided before the first await,
    // so a yes on its way to the old command is gone before this connect can reach a spawn.
    const waited = this.unconfinedStarts.get(config.id);
    if (waited !== undefined && !sameStartIdentity(waited, config)) this.forgetUnconfinedStart(config.id);
    const waitedAtEntry = this.unconfinedStarts.get(config.id);
    const windowsSelection = usesWindowsMcpSelection(this.configPath);
    const needsKey = config.auth === "api-key" && !config.apiKey;
    if (!windowsSelection && needsKey) throw new Error("mcp-api-key-required: Add an API key before starting this server");
    const stageWindows = process.platform === "win32";
    // The receipt and the eventual create must name the same selected credential revision.
    const selected = windowsSelection ? readMcpSelectionSync(this.configPath, config) : undefined;
    const { approval, storedTrust } = await this.installUserServerApproval(config, stageWindows, selected, image?.identity);
    // An empty server list needs no transport runtime. Finish loading before rechecking ownership.
    const { McpClient } = await import("./mcp-client.js");
    if (image) requireLocalOwner(owner);
    if (epoch !== this.oauthEpoch(config.id)) throw new Error("MCP connection retired");
    let existing = this.clients.get(config.id);
    const handoff = this.processes.requiresHandoff(config.id);
    if (existing && existing.getState().status === "connected" && !force) {
      log.info(`${config.id}: already connected — skipping`);
      return;
    }

    if (existing && (!stageWindows || image || readMcpAccess(storedTrust) || handoff || existing.getState().status !== "connected")) {
      await this.processes.retire(existing);
      if (this.clients.get(config.id) !== existing) throw new Error("MCP connection retired");
      this.clients.delete(config.id);
      existing = undefined;
    }

    const keepReason = (error: unknown): void => {
      if (epoch === this.oauthEpoch(config.id) && !this.clients.has(config.id)) this.startFailures.set(config.id, scrubSecrets(mcpStartFailureText(error)));
    };
    const refuse = (error: unknown): never => { keepReason(error); throw error; };
    // A marketplace-installed server's package files must still be the ones its install record vouches for.
    const launchFingerprint = windowsSelection ? mcpLaunchFingerprint(config) : undefined;
    const marketplacePackage = config.transport === "stdio" || windowsSelection
      ? await verifyInstalledMcpFiles(aveHome(), config.id, windowsSelection ? config : undefined, this.configPath, selected).catch(refuse)
      : undefined;
    const marketplacePayloadRoot = marketplacePackage?.root;
    const folders = await installedMcpFolders(aveHome(), config, selected).catch(refuse);
    this.blockedSites.delete(config.id);
    const receipt = config.sandboxEnabled === true ? readMcpAccess(storedTrust) : undefined;
    if (receipt && receipt.installation !== (marketplacePackage?.digest ?? "")) {
      refuse(new Error("mcp-trust-stale: Server installation changed"));
    }
    const access = receipt ? await openMcpAccess(receipt, host => this.noteBlockedSite(config.id, host)).catch(refuse) : undefined;
    const ownerApprovedMcp = config.transport === "stdio" && storedTrust !== null
      && mcpTrustValue(storedTrust) === userServerFingerprint(config);
    if (needsKey) throw new Error("mcp-api-key-required: Add an API key before starting this server");
    if (selected && config.auth === "api-key") {
      const key = serverApiKeySecretId(config.id);
      if (!selected.credentials[key] || (await this.readSelectedSecret(selected, key, config)) !== config.apiKey) {
        throw new Error("MCP credential is no longer selected");
      }
    }

    // Always overwrite external sandboxRoot with the host-derived root before constructing a client.
    const { pluginDataDir: _untrustedDataDir, bundledPayloadRoot: _untrustedPayloadRoot,
      marketplacePayloadRoot: _untrustedMarketplaceRoot, ...managedConfig } = config as McpServerConfig & {
      pluginDataDir?: string; bundledPayloadRoot?: string; marketplacePayloadRoot?: string;
    };
    const connectConfig =
      managedConfig.transport === "stdio"
        ? { ...managedConfig, sandboxRoot: access?.home ?? await this.ensureStdioSandboxRoot(config.id),
            ...(process.platform === "win32" && marketplacePayloadRoot ? { marketplacePayloadRoot } : {}) }
        : managedConfig;

    const admitStart = stageWindows || config.transport === "stdio" ? () => {
      this.admitConfigEffect();
      if (epoch !== this.oauthEpoch(config.id)) throw new Error("MCP connection retired");
      if (config.transport === "stdio") {
        checkPolicy?.();
        if (!selected && (!stageWindows || explicit || waitedAtEntry)) assertServerCurrent(this.configPath, config);
        marketplacePackage?.assertCurrent();
        if (config.sandboxEnabled === false) assertHostRouteAllowed();
      }
      if (selected) {
        if (mcpLaunchFingerprint(connectConfig) !== launchFingerprint) throw new Error("MCP launch is no longer selected");
        this.assertSelectedLaunchCurrent(config, selected);
      }
    } : undefined;
    if (stageWindows) runMcpAdmittedTurn(() => undefined, admitStart);
    const previousOAuth = this.oauthSessions.get(config.id);
    const stageOAuth = stageWindows && (existing !== undefined || authenticated !== undefined);
    const oauthSession = stageOAuth ? (authenticated ?? this.prepareUserOAuthSession(config, previousOAuth)) : this.oauthSessionFor(config);
    if (epoch !== this.oauthEpoch(config.id)) {
      if (stageOAuth) {
        if (oauthSession !== previousOAuth?.session && !authenticated) oauthSession?.dispose();
      } else if (oauthSession) this.discardOAuthSession(config.id, oauthSession);
      throw new Error("MCP connection retired");
    }
    const clientFetch: typeof fetch = oauthSession ? async (input, init) => {
      try {
        return await oauthSession.fetch(input, init);
      } catch (error) {
        if ((!stageWindows || this.clients.get(config.id) === client) &&
          (oauthSession.getStatus() === "required" || oauthSession.getStatus() === "error")) {
          this.toolRegistry.unregisterByMcp(config.id);
          const activeClient = this.clients.get(config.id);
          if (activeClient?.getState().status === "connected") {
            void this.processes.retire(activeClient).catch(() => undefined);
            this.onServerDisconnected?.(config.id);
          }
        }
        throw error;
      }
    } : this.networkFetch;
    const registry = stageWindows ? new ToolRegistry() : this.toolRegistry;
    const candidateGovernance = approval ? this.governance.scopedRuntimeApproval(approval) : this.governance;
    const client: McpClient = new McpClient(
      connectConfig,
      candidateGovernance,
      registry,
      clientFetch,
      undefined,
      this.inputResolverFactory?.(config.id),
      undefined,
      config.transport === "stdio" ? () => { this.processes.assertCurrent(client); admitStart?.(); } : admitStart,
      undefined,
      marketplacePackage,
      config.transport === "stdio" ? {
        retire: () => this.processes.retire(client),
        onClose: () => { void this.processes.retire(client).catch(() => undefined); },
      } : undefined,
      undefined,
      config.transport === "stdio" ? { access, ownerApprovedMcp, folders, hostStartShown: ownerApprovedMcp && isHostStartShown(storedTrust) } : undefined,
    );
    if (epoch !== this.oauthEpoch(config.id) || this.clients.get(config.id) !== existing) throw new Error("MCP connection retired");
    this.processes.reserve(client, config);
    this.startFailures.delete(config.id);
    if (!stageWindows) this.clients.set(config.id, client);
    let finalizePublication: Promise<void> | undefined;
    try {
      if (image && owner) await client.connect(undefined, { requested, hostChoice: { owner, image: image.identity } });
      else if (access) {
        const result = await runWithCeiling(signal => client.connect(signal), TOOL_TIMEOUT_POLICY.mcpRequestMaxMs, undefined, "MCP startup");
        if (!result.ok) throw result.error;
      } else await client.connect(undefined, { requested });
      if (epoch !== this.oauthEpoch(config.id)) throw new Error("MCP connection retired");
      if (config.transport === "stdio") this.processes.assertCurrent(client);
      if (oauthSession && oauthSession.getStatus() !== "authenticated") throw new Error("MCP authentication required");
      if (stageWindows) {
        oauthSession?.assertCandidateCurrent();
        finalizePublication = this.publishUserConnection(config, client, existing, registry, approval, admitStart, () => {
          let saved: Promise<void> | undefined;
          if (stageOAuth) {
            if (oauthSession) this.oauthSessions.set(config.id, { fingerprint: JSON.stringify(config), session: oauthSession });
            else this.oauthSessions.delete(config.id);
            previousOAuth?.session.dispose();
            const key = oauthSession?.credentialKey;
            const previousKey = previousOAuth?.session.credentialKey;
            saved = (oauthSession?.publishCandidate() ?? Promise.resolve()).then(() => {
              if (this.oauthSessions.get(config.id)?.session === oauthSession) {
                void this.queueOAuthIndexUpdate(config.id, key, previousKey === key ? undefined : previousKey);
              }
            });
          }
          const retired = existing && this.processes.retire(existing);
          return Promise.all([saved, retired]).then(() => undefined);
        });
      }
      this.processes.publish(client);
      this.startFailures.delete(config.id);
      logPermissionEvent("mcp_server_connected", { sessionId: permissionLogId("mcp-manager"), serverId: permissionLogId(config.id, "token"),
        ...(config.transport === "stdio" ? { isolation: isMcpServerWrapped(config.id) ? "contained" : "unconfined",
          origin: explicit ? "settings" : "inherited" } : {}) });
      // Connected: whatever waited for this server id is answered.
      if (this.unconfinedStarts.delete(config.id)) dropExtensionStart(mcpStdioStartKey(config.id));
    } catch (err) {
      if (stageOAuth && oauthSession !== previousOAuth?.session && !authenticated) oauthSession?.dispose();
      await this.processes.retire(client);
      if (this.clients.get(config.id) === client) {
        this.clients.delete(config.id);
        this.toolRegistry.unregisterByMcp(config.id);
      }
      // A start waiting for a person, and a missing sign-in, already have their own row text.
      if (!isExtensionStartConsentRequired(err) && (!oauthSession || oauthSession.getStatus() === "authenticated")) keepReason(err);
      // Nothing confines this server: it waits for a person, who is asked at the next attended turn.
      // A connect that another one overtook leaves the newer waiting start alone.
      if (!explicit && epoch === this.oauthEpoch(config.id) && isExtensionStartConsentRequired(err) && this.unconfinedStarts.get(config.id) === waitedAtEntry) {
        this.unconfinedStarts.set(config.id, config);
        const recheck = err instanceof TrustedWindowsDesktopRequiredError ? err.recheck : () => probeExtensionStart();
        deferExtensionStart({ key: mcpStdioStartKey(config.id), identity: mcpStdioStartIdentity(config), kind: "mcp-stdio", label: config.id, cause: err.unconfinedCause,
          ...(err instanceof TrustedWindowsDesktopRequiredError
            ? { trustedWindowsTakeover: err.admission } : {}),
          recheck,
          retry: async () => {
            if (this.unconfinedStarts.get(config.id) !== config) return;
            try {
              if (selected) this.assertSelectedLaunchCurrent(config, selected);
              else assertServerCurrent(this.configPath, config);
            } catch (error) {
              this.forgetUnconfinedStart(config.id);
              throw error;
            }
            // A start that became confined runs without a question; any other one was approved just now.
            await this.connectServer(config, { force: stageWindows && force, requested: recheck() !== "confined" });
          } });
      }
      logPermissionEvent("mcp_server_connect_failed", { sessionId: permissionLogId("mcp-manager"), serverId: permissionLogId(config.id, "token") }, "warn");
      throw err;
    }
    await finalizePublication;
  }

  private publishUserConnection(
    config: McpServerConfig, client: McpClient, existing: McpClient | undefined, registry: ToolRegistry,
    approval: ReturnType<typeof userServerApproval> | undefined, admitStart: AveHomeAuthorityEffect | undefined, publishSession: () => Promise<void>,
  ): Promise<void> {
    if (this.clients.get(config.id) !== existing) throw new Error("MCP connection retired");
    const admission = approval ? this.governance.prepareRuntimeApprovals([config.id], [approval]) : undefined;
    if (!approval && !this.governance.validateServer(config).valid) throw new Error("mcp-policy-refused: Server startup is refused by policy");
    const replacement = this.toolRegistry.reserveMcpReplacement([config.id], registry.listAll());
    try {
      return runMcpAdmittedTurn(() => {
        admission?.publish();
        replacement.publish();
        existing?.setPublicationTargets(registry);
        client.setPublicationTargets(this.toolRegistry, this.governance);
        this.clients.set(config.id, client);
        return publishSession();
      }, admitStart);
    } finally {
      replacement.cancel();
    }
  }

  private prepareUserOAuthSession(config: McpServerConfig, previous?: OAuthSessionEntry): McpOAuthSession | undefined {
    if (config.transport !== "http" || config.auth !== "oauth") return undefined;
    return previous ? previous.session.stageReplacement(config)
      : new McpOAuthSession(config, this.oauthDependencies(), { stage: {} });
  }

  private oauthDependencies(): McpOAuthDependencies {
    if (!this.oauthPresentation) throw new Error("MCP authorization is unavailable");
    return { ...this.oauthPresentation, networkFetch: this.networkFetch,
      ...(process.platform === "win32" ? { admitEffect: this.admitConfigEffect, presentationConfigPath: this.configPath } : {}) };
  }

  /** Create one session synchronously per id so concurrent callers cannot spend a refresh token twice. */
  private oauthSessionFor(config: McpServerConfig): McpOAuthSession | undefined {
    const previous = this.oauthSessions.get(config.id);
    if (config.transport !== "http" || config.auth !== "oauth") {
      if (previous) {
        this.oauthSessions.delete(config.id);
        previous.session.dispose();
        void this.queueOAuthIndexUpdate(config.id, undefined, previous.session.credentialKey);
      }
      return undefined;
    }
    if (!this.oauthPresentation) throw new Error("MCP authorization is unavailable");
    const fingerprint = JSON.stringify(config);
    if (previous?.fingerprint === fingerprint) return previous.session;
    const session = this.replaceOAuthSession(config, previous?.session);
    this.oauthSessions.set(config.id, { fingerprint, session });
    return session;
  }

  /** Identity changes revoke old grants; same-key successors wait for in-flight refresh persistence. */
  private replaceOAuthSession(config: McpHttpServerConfig, previous: McpOAuthSession | undefined, after?: Promise<void>): McpOAuthSession {
    const dependencies = this.oauthDependencies();
    const key = tryMcpOAuthCredentialKey(config);
    if (previous && key !== undefined && previous.credentialKey === key) {
      const session = new McpOAuthSession(config, dependencies, { after: previous.handOff(), initialStatus: previous.getStatus() });
      void this.queueOAuthIndexUpdate(config.id, session.credentialKey);
      return session;
    }
    const session = new McpOAuthSession(config, dependencies, after ? { after } : {});
    previous?.dispose();
    void this.queueOAuthIndexUpdate(config.id, session.credentialKey, previous?.credentialKey);
    return session;
  }

  /** Serialized work on the credential store, so index updates and deletions never interleave. */
  private queueOAuthStoreWork(work: (secrets: McpOAuthSecrets) => Promise<void>): Promise<void> {
    const secrets = this.oauthPresentation?.secrets;
    if (!secrets) return Promise.resolve();
    const guarded: McpOAuthSecrets = process.platform === "win32" ? {
      getSecret: (key) => secrets.getSecret(key),
      canStoreEncrypted: () => secrets.canStoreEncrypted(),
      setSecret: (key, value) => runMcpAdmittedTurn(() => secrets.setSecret(key, value), this.admitConfigEffect),
      deleteSecret: (key) => runMcpAdmittedTurn(() => secrets.deleteSecret(key), this.admitConfigEffect),
    } : secrets;
    const next = this.oauthStoreWork.then(() => work(guarded)).catch((error: unknown) => {
      log.warn("MCP authorization credential index update failed: %s", errorMessage(error));
    });
    this.oauthStoreWork = next;
    return next;
  }

  /** Unreadable indexes authorize no deletion and rebuild only from successfully loaded config keys. */
  private async readOAuthIndex(secrets: McpOAuthSecrets): Promise<Record<string, string> | undefined> {
    let parsed: unknown;
    try {
      const raw = await secrets.getSecret(MCP_OAUTH_INDEX_KEY);
      if (raw === null) return {};
      parsed = JSON.parse(raw) as unknown;
    } catch {
      parsed = undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      Object.values(parsed).some((value) => typeof value !== "string" || !value.startsWith("mcp.oauth."))) {
      if (!this.oauthIndexUnreadable) {
        log.error("MCP authorization credential index is unreadable; stored sign-in cleanup is paused until it is rebuilt");
      }
      this.oauthIndexUnreadable = true;
      return undefined;
    }
    return { ...(parsed as Record<string, string>) };
  }

  private async writeOAuthIndex(secrets: McpOAuthSecrets, index: Record<string, string>): Promise<void> {
    await secrets.setSecret(MCP_OAUTH_INDEX_KEY, JSON.stringify(index));
  }

  /** Index credential keys because the encrypted store cannot enumerate records after identity changes. */
  private queueOAuthIndexUpdate(serverId: string, key: string | undefined, retiredKey?: string): Promise<void> {
    return this.queueOAuthStoreWork(async (secrets) => {
      if (retiredKey) await secrets.deleteSecret(retiredKey);
      if (!await secrets.canStoreEncrypted()) return;
      const index = await this.readOAuthIndex(secrets);
      if (!index) return;
      const recorded = index[serverId];
      if (recorded === key) return;
      if (recorded && usesWindowsMcpSelection(this.configPath)) {
        if (recorded !== retiredKey) preserveUnmatchedOAuthGrant(index, serverId, recorded);
      } else if (recorded) await secrets.deleteSecret(recorded);
      if (key) index[serverId] = key;
      else delete index[serverId];
      await this.writeOAuthIndex(secrets, index);
    });
  }

  /** Clean external grants only after verified config load; rebuild unreadable indexes without deleting. */
  private reconcileOAuthCredentials(configs: readonly McpServerConfig[]): Promise<void> {
    const desired = new Map<string, string>();
    for (const config of configs) {
      if (config.transport !== "http" || config.auth !== "oauth") continue;
      const key = tryMcpOAuthCredentialKey(config);
      if (key) desired.set(config.id, key);
    }
    if (process.platform === "win32") {
      // A saved edit can precede its runtime replacement. Reconciliation must keep the
      // still-selected grant while the new launch is preparing or waiting for admission.
      const configured = new Set(configs.map(({ id }) => id));
      for (const [id, { session }] of this.oauthSessions) {
        if (configured.has(id) && this.clients.has(id)) desired.set(id, session.credentialKey);
      }
    }
    return this.queueOAuthStoreWork(async (secrets) => {
      if (!await secrets.canStoreEncrypted()) return;
      const index = await this.readOAuthIndex(secrets);
      if (!index) {
        // An unreadable index may be the only durable pointer to grants from earlier declarations.
        if (usesWindowsMcpSelection(this.configPath)) return;
        const rebuilt = Object.fromEntries(desired);
        for (const [stableId, { session }] of this.bundledOAuthSessions) rebuilt[stableId] = session.credentialKey;
        // Index bundled grants only when their source can vouch for the installed set.
        for (const [kind, source] of this.bundledCredentialSources) {
          for (const [stableId, key] of (await this.bundledInventory(kind, source))?.declared ?? []) rebuilt[stableId] ??= key;
        }
        await this.writeOAuthIndex(secrets, rebuilt);
        this.oauthIndexUnreadable = false;
        log.error("MCP authorization credential index was rebuilt from the loaded configuration; earlier orphaned sign-ins were not deleted");
        return;
      }
      let changed = false;
      for (const [serverId, key] of Object.entries(index)) {
        if (serverId.startsWith("bundled:") || serverId.startsWith(WITHHELD_OAUTH_PREFIX) || desired.get(serverId) === key) continue;
        if (usesWindowsMcpSelection(this.configPath)) preserveUnmatchedOAuthGrant(index, serverId, key);
        else await secrets.deleteSecret(key);
        delete index[serverId];
        changed = true;
      }
      for (const [serverId, key] of desired) {
        if (index[serverId] === key) continue;
        index[serverId] = key;
        changed = true;
      }
      if (changed) await this.writeOAuthIndex(secrets, index);
    });
  }

  /** Defer unverifiable inventories or open transactions atomically so a settle signal cannot be missed. */
  private async bundledInventory(kind: BundledPackageRef["kind"], source: BundledCredentialSource): Promise<{
    installed: ReadonlySet<string>; listed: ReadonlySet<string>; declared: Map<string, string>;
  } | undefined> {
    const defer = (): undefined => {
      this.deferredBundledReconciles.add(kind);
      return undefined;
    };
    try {
      if (!this.packageTransactionsIdle()) return defer();
      const installed = await source.installedPackages();
      if (!installed || !this.packageTransactionsIdle()) return defer();
      const listed = new Set<string>();
      const declared = new Map<string, string>();
      for (const item of source.list()) {
        listed.add(item.packageName);
        if (item.transport !== "http" || item.auth !== "oauth" || !item.url) continue;
        const id = bundledConfigId({ kind, name: item.packageName }, item.serverName);
        const key = tryMcpOAuthCredentialKey({ id, transport: "http", url: item.url, auth: "oauth", ...(item.oauth ? { oauth: item.oauth } : {}) });
        if (key) declared.set(id, key);
      }
      return { installed, listed, declared };
    } catch (error) {
      log.warn("Bundled MCP package list unavailable; stored authorization cleanup skipped: %s", errorMessage(error));
      return defer();
    }
  }

  /** Prune only verified removals or dropped declarations; disabled installed packages retain grants.
     * Recheck transaction state when queued reconciliation runs and dispose sessions with retired grants. */
  private reconcileBundledOAuthCredentials(kind: BundledPackageRef["kind"], source: BundledCredentialSource): Promise<void> {
    return this.queueOAuthStoreWork(async (secrets) => {
      const inventory = await this.bundledInventory(kind, source);
      if (!inventory) return;
      this.deferredBundledReconciles.delete(kind);
      const claims = new Map(inventory.declared);
      for (const [stableId, live] of this.bundledOAuthSessions) {
        if (!this.bundledGrantRetired(stableId, kind, inventory)) continue;
        const proof = await proveRemoval({
          kind: "record", key: stableId,
          read: (id) => this.bundledOAuthSessions.get(id)?.session.credentialKey,
          erase: (id) => { claims.set(id, this.retireBundledSession(id)); },
        }, async () => {
          const current = await this.bundledInventory(kind, source);
          return !!current && this.bundledOAuthSessions.get(stableId) === live
            && this.bundledGrantRetired(stableId, kind, current);
        });
        if (proof) await removeContent(proof);
      }
      if (!await secrets.canStoreEncrypted()) return;
      const index = await this.readOAuthIndex(secrets);
      if (!index) return;
      const shared = this.sharedOAuthKeys(index, claims);
      let changed = false;
      for (const [serverId, key] of Object.entries(index)) {
        if (shared.has(key) || !this.bundledGrantRetired(serverId, kind, inventory)) continue;
        const proof = await proveRemoval({
          kind: "credential", key, read: (slot) => secrets.getSecret(slot), erase: async (slot) => {
            await secrets.deleteSecret(slot);
            delete index[serverId];
          },
        }, async () => {
          const current = await this.bundledInventory(kind, source);
          if (!current || !this.bundledGrantRetired(serverId, kind, current)) return false;
          const latest = await this.readOAuthIndex(secrets);
          return latest?.[serverId] === key && !this.sharedOAuthKeys(latest, current.declared).has(key);
        });
        if (!proof) continue;
        await removeContent(proof);
        changed = true;
      }
      for (const [serverId, key] of inventory.declared) {
        if (index[serverId] !== undefined) continue;
        index[serverId] = key;
        changed = true;
      }
      if (changed) await this.writeOAuthIndex(secrets, index);
    });
  }

  private bundledGrantRetired(serverId: string, kind: BundledPackageRef["kind"], inventory: {
    installed: ReadonlySet<string>; listed: ReadonlySet<string>; declared: Map<string, string>;
  }): boolean {
    if (inventory.declared.has(serverId)) return false;
    const owner = bundledGrantOwner(serverId);
    if (owner?.kind !== kind) return false;
    return !inventory.installed.has(owner.name) || inventory.listed.has(owner.name);
  }

  private discardOAuthSession(serverId: string, session: McpOAuthSession): void {
    session.dispose();
    if (this.oauthSessions.get(serverId)?.session === session) this.oauthSessions.delete(serverId);
  }

  private oauthEpoch(serverId: string): string {
    return `${this.oauthShutdownGeneration}:${this.oauthRetirements.get(serverId) ?? 0}`;
  }

  private retireOAuth(serverId: string): void {
    this.oauthRetirements.set(serverId, (this.oauthRetirements.get(serverId) ?? 0) + 1);
    this.oauthSessions.get(serverId)?.session.dispose();
  }

  private withBundledCredentialLock<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
    const operation = (this.bundledCredentialLocks.get(serverId) ?? Promise.resolve()).then(fn);
    const settled = operation.then(() => undefined, () => undefined);
    this.bundledCredentialLocks.set(serverId, settled);
    void settled.then(() => {
      if (this.bundledCredentialLocks.get(serverId) === settled) this.bundledCredentialLocks.delete(serverId);
    });
    return operation;
  }

  /** Browser interaction is reserved for the explicit settings action. */
  authenticate(serverId: string): Promise<McpAuthenticationResult> {
    const pending = this.authentications.get(serverId);
    if (pending) return pending;
    const bundledId = this.bundledOAuthStableId(serverId);
    const operation = (bundledId ? this.authenticateBundled(bundledId) : this.authenticateServer(serverId)).finally(() => {
      if (this.authentications.get(serverId) === operation) this.authentications.delete(serverId);
    });
    this.authentications.set(serverId, operation);
    return operation;
  }

  private async authenticateServer(serverId: string): Promise<McpAuthenticationResult> {
    const epoch = this.oauthEpoch(serverId);
    let unpublishedSession: McpOAuthSession | undefined;
    try {
      const config = (await this.loadFromConfig()).find((item) => item.id === serverId);
      if (!config || config.transport !== "http" || config.auth !== "oauth") return { connected: false, errorCode: "mcp-auth-failed" };
      const selected = usesWindowsMcpSelection(this.configPath) ? await readMcpSelection(this.configPath, config) : undefined;
      const checkPolicy = selected ? this.governance.bindLaunchPolicy() : undefined;
      if (selected) {
        await assertInstalledMcpFilesIntact(aveHome(), config.id, config, this.configPath, selected);
        // Until sign-in succeeds the published approval still belongs to the previous client, if any.
        const { approval } = await this.installUserServerApproval(config, true, selected);
        if (approval && !this.governance.validateUserConfig(config).valid) {
          return { connected: false, errorCode: "mcp-auth-failed" };
        }
      } else if (!this.governance.validateServer(config).valid) return { connected: false, errorCode: "mcp-auth-failed" };
      if (epoch !== this.oauthEpoch(serverId)) return { connected: false, errorCode: "mcp-auth-failed" };
      const admitAuthentication = () => {
        this.admitConfigEffect();
        checkPolicy?.();
        if (selected) this.assertSelectedLaunchCurrent(config, selected);
      };
      runMcpAdmittedTurn(() => undefined, admitAuthentication);
      const previous = this.oauthSessions.get(serverId);
      const stageOAuth = process.platform === "win32" && this.clients.has(serverId);
      const session = stageOAuth ? this.prepareUserOAuthSession(config, previous)! : this.oauthSessionFor(config)!;
      if (stageOAuth && session !== previous?.session) unpublishedSession = session;
      await withMcpStartAdmission(admitAuthentication, () => session.authenticate());
      {
        const current = (await this.loadFromConfig()).find((item) => item.id === serverId);
        const currentSession = this.oauthSessions.get(serverId)?.session;
        if (epoch !== this.oauthEpoch(serverId) || !current || JSON.stringify(current) !== JSON.stringify(config) ||
          currentSession !== (unpublishedSession ? previous?.session : session)) {
          if (!stageOAuth) this.discardOAuthSession(serverId, session);
          return { connected: false, errorCode: "mcp-auth-failed" };
        }
        if (unpublishedSession) await this.connectUserServer(current, true, unpublishedSession);
        else await this.connectServer(current, { force: true });
        unpublishedSession = undefined;
        const connected = this.clients.get(serverId);
        const latest = (await this.loadFromConfig()).find((item) => item.id === serverId);
        if (epoch !== this.oauthEpoch(serverId) || JSON.stringify(latest) !== JSON.stringify(current)) {
          if (connected && this.clients.get(serverId) === connected) {
            this.clients.delete(serverId);
            this.toolRegistry.unregisterByMcp(serverId);
            if (stageOAuth) connected.setPublicationTargets(new ToolRegistry());
            await this.processes.retire(connected);
          }
          return { connected: false, errorCode: "mcp-auth-failed" };
        }
        return { connected: true };
      }
    } catch (error) {
      if (error instanceof WindowsAveHomeDaclRefusedError) throw error;
      if (unpublishedSession) return { connected: false, errorCode: oauthErrorCode(error, unpublishedSession.getStatus()) };
      const status = this.oauthSessions.get(serverId)?.session.getStatus();
      if (status === "required" || status === "error") {
        const client = this.clients.get(serverId);
        const connected = client?.getState().status === "connected";
        this.toolRegistry.unregisterByMcp(serverId);
        if (client) await this.processes.retire(client).catch(() => undefined);
        if (connected) this.onServerDisconnected?.(serverId);
      }
      return { connected: false, errorCode: oauthErrorCode(error, status) };
    } finally {
      if (unpublishedSession && this.oauthSessions.get(serverId)?.session !== unpublishedSession) unpublishedSession.dispose();
    }
  }

  private bundledOAuthStableId(serverId: string): string | undefined {
    if (this.bundledOAuthSessions.has(serverId)) return serverId;
    return this.bundledOAuthRuntimeIds.get(serverId);
  }

  private bundledOAuthSessionFor(projection: PreparedPluginMcpProjection): McpOAuthSession {
    if (projection.config.transport !== "http") throw new Error("bundled MCP OAuth requires an HTTP server");
    const bundled = projection.approval.bundled;
    if (!bundled) throw new Error("bundled MCP approval is missing its package identity");
    if (!this.oauthPresentation) throw new Error("MCP authorization is unavailable");
    // Package/server keys survive generation updates.
    const packageRef = this.packageRefFromApproval(bundled.package);
    const stableId = bundledConfigId(packageRef, bundled.server);
    this.bundledOAuthRuntimeIds.set(projection.serverId, stableId);
    const config: McpHttpServerConfig = { ...projection.config, id: stableId };
    const fingerprint = JSON.stringify(config);
    const previous = this.bundledOAuthSessions.get(stableId);
    if (previous?.fingerprint === fingerprint) return previous.session;
    // Reinstalls wait for removal revocations before reading credentials.
    const removal = this.pendingBundledRemovals.get(`${packageRef.kind}/${packageRef.name}`);
    const session = this.replaceOAuthSession(config, previous?.session, removal);
    this.bundledOAuthSessions.set(stableId, { fingerprint, session });
    return session;
  }

  private async authenticateBundled(stableId: string): Promise<McpAuthenticationResult> {
    const entry = this.bundledOAuthSessions.get(stableId);
    const ref = parseBundledConfigId(stableId);
    const source = ref ? this.bundledCredentialSources.get(ref.packageRef.kind) : undefined;
    if (!entry || !ref || !source) return { connected: false, errorCode: "mcp-auth-failed" };
    const isThisServer = (serverId: string): boolean => this.bundledOAuthRuntimeIds.get(serverId) === stableId;
    const stageReplacement = process.platform === "win32" || ref.packageRef.kind === "local-agent-plugin";
    const candidate = stageReplacement && [...this.activeBundledServerIds].some(isThisServer)
      ? entry.session.stageReplacement() : undefined;
    try {
      const session = candidate ?? entry.session;
      try {
        runMcpAdmittedTurn(() => undefined, this.admitConfigEffect);
        await withMcpStartAdmission(this.admitConfigEffect, () => session.authenticate());
      } catch (error) {
        if (error instanceof WindowsAveHomeDaclRefusedError) throw error;
        return { connected: false, errorCode: oauthErrorCode(error, session.getStatus()) };
      }
      if (!stageReplacement) {
        for (const serverId of [...this.activeBundledServerIds]) {
          if (isThisServer(serverId)) await this.disconnectBundledServer(serverId);
        }
      }
      try { await this.reconnectBundled(source, ref.packageRef, ref.server, candidate); }
      catch (error) {
        if (error instanceof WindowsAveHomeDaclRefusedError) throw error;
        return { connected: false, errorCode: "mcp-auth-failed" };
      }
      const connected = [...this.activeBundledServerIds].some(isThisServer);
      return connected ? { connected: true } : { connected: false, errorCode: "mcp-auth-failed" };
    } finally {
      if (candidate && this.bundledOAuthSessions.get(stableId)?.session !== candidate) candidate.dispose();
    }
  }

  private async reconnectBundled(source: BundledCredentialSource, packageRef: BundledPackageRef, name: string, oauthCandidate?: McpOAuthSession): Promise<void> {
    if (process.platform !== "win32" && packageRef.kind !== "local-agent-plugin") {
      await source.reconnect(packageRef.name, name);
      return;
    }
    const stableId = bundledConfigId(packageRef, name);
    await this.runBundledReconnect(stableId, () => source.reconnect(packageRef.name, name), oauthCandidate);
  }

  private async runBundledReconnect(stableId: string, reconnect: () => Promise<void>, oauthCandidate?: McpOAuthSession): Promise<void> {
    const finalizations: Promise<Error | undefined>[] = [];
    let results: (Error | undefined)[];
    try {
      runMcpAdmittedTurn(() => undefined, this.admitConfigEffect);
      await this.bundledReconnect.run({ stableId, finalizations, oauthCandidate }, reconnect);
    } finally {
      results = await Promise.all(finalizations);
    }
    const failure = results.find((result) => result instanceof Error);
    if (failure) throw failure;
  }

  async reconnectLocalBundledServer(
    projection: PreparedPluginMcpProjection, trust: PluginMcpTrustStore,
    retryLocalStart: (projection: PreparedPluginMcpProjection, signal?: AbortSignal, assertTakeoverCurrent?: () => void) => Promise<boolean>,
    turnSignal?: AbortSignal,
    assertTakeoverCurrent?: () => void,
  ): Promise<void> {
    const { owner, serverId, approval } = projection;
    const local = owner.localExecution;
    const bundled = approval.bundled;
    if (!local || !bundled) throw new Error("Local MCP execution authority is unavailable");
    const signal = turnSignal ? AbortSignal.any([turnSignal, local.signal]) : local.signal;
    signal.throwIfAborted();
    await local.refreshPolicy();
    signal.throwIfAborted();
    local.assertReconnect();
    if (!trust.isApproved(projection)) throw new Error("Local MCP approval is required");
    const stableId = bundledConfigId(this.packageRefFromApproval(bundled.package), bundled.server);
    const finalizations: Promise<Error | undefined>[] = [];
    const inherited = this.bundledReconnect.getStore();
    const oauthCandidate = inherited?.stableId === stableId ? inherited.oauthCandidate : undefined;
    await this.bundledReconnect.run({ stableId, finalizations, oauthCandidate }, async () => {
      const prepared = await this.prepareBundledGeneration({ pluginId: owner.pluginId, generationId: owner.activationId },
        [projection], trust, { signal, retryLocalStart, targetServerId: serverId, assertTakeoverCurrent });
      try {
        await publishWithLocalPolicy(local.refreshPolicy, signal, () => {
          assertTakeoverCurrent?.();
          local.assertReconnect();
          this.publishBundledGeneration(prepared);
        });
      } catch (error) {
        await this.discardBundledGeneration(prepared);
        throw error;
      }
    });
    const failure = (await Promise.all(finalizations)).find(result => result instanceof Error);
    if (failure) throw failure;
  }

  private deferBundledStart(projection: PreparedPluginMcpProjection, start: PendingExtensionStart): void {
    const { owner, serverId } = projection;
    const signal = owner.localExecution?.signal;
    if (signal?.aborted || (!signal && !start.trustedWindowsTakeover)) return;
    const pending = this.bundledStarts.get(serverId);
    if (!pending || (pending.start !== start && (start.trustedWindowsTakeover || pending.start.trustedWindowsTakeover))) {
      pending?.drop();
      const drop = () => {
        this.bundledStarts.delete(serverId);
        signal?.removeEventListener("abort", drop);
        dropExtensionStart(start.key);
      };
      signal?.addEventListener("abort", drop, { once: true });
      this.bundledStarts.set(serverId, { owner, start, drop });
    }
    deferExtensionStart(start);
  }

  async prepareBundledGeneration(
    owner: { pluginId: string; generationId: string },
    projections: readonly PreparedPluginMcpProjection[],
    trust: PluginMcpTrustStore,
    options?: {
      signal?: AbortSignal;
      retryLocalStart?: (projection: PreparedPluginMcpProjection, signal?: AbortSignal, assertTakeoverCurrent?: () => void) => Promise<boolean>;
      targetServerId?: string;
      isGenerationCurrent?: () => boolean;
      assertTakeoverCurrent?: () => void;
      onPendingStartChanged?: () => void;
    },
  ): Promise<PreparedBundledMcpGeneration> {
    options?.signal?.throwIfAborted();
    const shutdown = this.oauthShutdownGeneration;
    const predecessorSet = new Set([...this.bundledOwners]
      .filter(([serverId, current]) =>
        this.activeBundledServerIds.has(serverId) && current.pluginId === owner.pluginId
        && (options?.targetServerId === undefined || serverId === options.targetServerId))
      .map(([serverId]) => serverId));
    const predecessorTools = this.toolRegistry.listAll()
      .filter(tool => tool.mcpServerId && predecessorSet.has(tool.mcpServerId));
    const records: PreparedBundledMcpRecord[] = [];
    const stagedSessions = new Set<McpOAuthSession>();
    const degraded: BundledMcpDegradedState[] = [];
    const pendingStarts: PreparedBundledMcpGeneration["pendingStarts"][number][] = [];
    const portable = owner.pluginId.startsWith("agent-plugin/") || owner.pluginId.startsWith("local-agent-plugin/");
    const report = (projection: PreparedPluginMcpProjection, code: BundledMcpDegradedState["code"], retryable: boolean, message?: string, blocked?: McpNameInTheWay) => {
      const localId = projection.owner.localId;
      degraded.push(Object.freeze({ pluginId: owner.pluginId, generationId: owner.generationId, localId, code, ...(blocked ? { blocked } : {}),
        message: message ?? MCP_DIAGNOSTIC_MESSAGES.connection[code], retryable, lastAttemptAt: new Date().toISOString() }));
      if (portable) {
        const subject = projection.owner.diagnosticSubject;
        if (subject === undefined) throw new Error("Portable MCP projection has no diagnostic subject");
        log.warn({ reason: code, subject }, "Agent plugin MCP connection status");
      }
    };
    const reconnect = this.bundledReconnect.getStore();
    const replacesActiveConnection = reconnect !== undefined &&
      [...this.activeBundledServerIds].some((id) => this.bundledStableIds.get(id) === reconnect.stableId);
    try {
      for (const inputProjection of projections) {
        const { McpClient } = await import("./mcp-client.js");
        options?.signal?.throwIfAborted();
        const policyApproval = this.governance.policyFingerprintApproval(inputProjection.approval);
        const projection = policyApproval
          ? { ...inputProjection, approval: policyApproval }
          : inputProjection;
        const bundledEntry = projection.approval.bundled;
        const replacingConnection = options?.targetServerId === projection.serverId ||
          (replacesActiveConnection && bundledEntry !== undefined &&
            bundledConfigId(this.packageRefFromApproval(bundledEntry.package), bundledEntry.server) === reconnect.stableId);
        if (!projection.owner.activationId) {
          throw new Error(`bundled MCP activation identity is missing for '${projection.serverId}'`);
        }
        if (
          projection.owner.pluginId !== owner.pluginId ||
          projection.owner.activationId !== owner.generationId
        ) {
          throw new Error(`bundled MCP owner mismatch for '${projection.serverId}'`);
        }
        if ((!policyApproval || projection.owner.localExecution) && !trust.isApproved(projection)) {
          if (replacingConnection) throw new Error("bundled MCP trust required");
          if (portable) report(projection, "approval-required", false);
          continue;
        }
        if (!this.governance.isRuntimeApprovalAdmitted(projection.approval)) {
          if (replacingConnection) throw new Error("runtime approval not admitted by policy");
          report(projection, "blocked-by-policy", false);
          continue;
        }
        if ("sandboxEnabled" in projection.config) throw new Error("invalid-mcp-route: Bundled servers cannot select a route");
        const stableId = bundledEntry && bundledConfigId(this.packageRefFromApproval(bundledEntry.package), bundledEntry.server);
        const scopeRecord = projection.config.transport === "stdio" ? trust.access(inputProjection) : undefined;
        if (stableId && projection.config.transport === "stdio" && trust.isApproved(inputProjection)) {
          const prior = this.bundledAccessReviews.get(stableId);
          this.bundledAccessReviews.set(stableId, { projection: inputProjection, trust,
            current: options?.isGenerationCurrent ?? (prior?.projection.serverId === inputProjection.serverId ? prior.current : undefined) });
        }
        const existing = this.clients.get(projection.serverId);
        const reuse = !replacingConnection && existing && this.activeBundledServerIds.has(projection.serverId);
        let oauthSession: McpOAuthSession | undefined;
        let stagedOAuth: PreparedBundledMcpRecord["stagedOAuth"];
        if (projection.config.auth === "oauth" && projection.config.transport === "http" && bundledEntry) {
          const stableId = bundledConfigId(this.packageRefFromApproval(bundledEntry.package), bundledEntry.server);
          const previous = this.bundledOAuthSessions.get(stableId);
          if ((process.platform === "win32" || projection.owner.localExecution) && reuse && previous) {
            oauthSession = previous.session;
          } else if ((process.platform === "win32" || projection.owner.localExecution) && previous &&
            [...this.bundledOAuthClients.values()].includes(previous.session)) {
            const config = { ...projection.config, id: stableId };
            const candidate = reconnect?.stableId === stableId ? reconnect.oauthCandidate : undefined;
            if (candidate && !candidate.matchesLaunchPolicy(config)) throw new Error("MCP connection retired");
            oauthSession = candidate ?? previous.session.stageReplacement(config);
            stagedOAuth = { stableId, previous, entry: { fingerprint: JSON.stringify(config), session: oauthSession } };
            stagedSessions.add(oauthSession);
          } else {
            oauthSession = this.bundledOAuthSessionFor(projection);
          }
          await oauthSession.whenReady();
          const authStatus = oauthSession.getStatus();
          // Only explicit settings authentication may open a browser; preparation cannot.
          if (authStatus !== "authenticated" && authStatus !== "insufficient_scope") {
            if (replacingConnection) throw new Error("MCP authentication required");
            if (stagedSessions.delete(oauthSession)) oauthSession.dispose();
            report(projection, "credential_required", true, portable ? undefined : "Authenticate this server in MCP settings");
            continue;
          }
        }
        let credential: string | null = null;
        if (projection.config.auth === "api-key") {
          if (!this.bundledSecrets) throw new Error("bundled MCP credential store is unavailable");
          const bundled = projection.approval.bundled;
          if (!bundled) throw new Error("bundled MCP approval is missing its package identity");
          const packageRef = this.packageRefFromApproval(bundled.package);
          const stored = await this.bundledSecrets.getSecret(bundledCredentialKey(packageRef, bundled.server));
          const bound = packageRef.kind !== "plugin" ? readBoundBundledCredential(stored) : null;
          credential = packageRef.kind !== "plugin"
            ? (bound?.declaration === bundledCredentialDeclaration(projection.config, projection.owner.localExecution
              ? projection.declarationApprovalDigest ?? projection.approvalDigest ?? undefined : undefined)
              ? bound.secret : null)
            : stored;
          if (!credential) {
            if (replacingConnection) throw new Error("bundled MCP credential required");
            report(projection, "credential_required", true);
            continue;
          }
        }
        if (reuse) {
          const baseTools = this.bundledToolSnapshots.get(projection.serverId);
          if (!baseTools) {
            throw new Error(`bundled MCP tool snapshot is missing for '${projection.serverId}'`);
          }
          const tools = baseTools.map((tool) => this.bindBundledTool(tool, projection.owner, existing));
          records.push({ projection, client: existing, baseTools, tools: Object.freeze(tools), reused: true });
          continue;
        }

        const candidateScope = readMcpAccess(scopeRecord ?? null);
        if (stableId) this.blockedSites.delete(stableId);
        let access: McpStdioAccess | undefined;
        try {
          if (candidateScope?.trust === bundledAccessIdentity(inputProjection)) {
            access = await openMcpAccess(candidateScope, host => this.noteBlockedSite(stableId ?? projection.serverId, host));
          }
        } catch (error) {
          // A deleted write folder is this server's failure; the package's other servers and its update go on.
          if (replacingConnection) throw error;
          report(projection, "connection_failed", true, portable ? undefined : errorMessage(error));
          continue;
        }
        const scopedGovernance = this.governance.scopedRuntimeApproval(projection.approval);
        const stagingRegistry = new ToolRegistry();
        const connectConfig = projection.config.transport === "stdio"
          ? { ...projection.config, ...(credential ? { apiKey: credential } : {}), sandboxRoot: access?.home ?? await this.ensureStdioSandboxRoot(projection.serverId), ...(access ? { sandboxEnabled: true } : {}) }
          : { ...projection.config, ...(credential ? { apiKey: credential } : {}) };
        const local = projection.owner.localExecution;
        const signal = options?.signal ?? local?.signal;
        if (local) await local.refreshPolicy();
        signal?.throwIfAborted();
        const windowsStdio = process.platform === "win32" && connectConfig.transport === "stdio";
        const assertTakeoverCurrent = options?.assertTakeoverCurrent;
        const admitStart = local || assertTakeoverCurrent ? () => {
          this.admitConfigEffect();
          signal?.throwIfAborted();
          assertTakeoverCurrent?.();
          if (options?.targetServerId) local?.assertReconnect();
          else local?.assertStart();
        } : process.platform === "win32" ? this.admitConfigEffect : undefined;
        runMcpAdmittedTurn(() => undefined, admitStart);
        const assertLaunchCurrent = projection.assertLaunchCurrent;
        const client: McpClient = new McpClient(
          connectConfig,
          scopedGovernance,
          stagingRegistry,
          oauthSession ? oauthSession.fetch : this.networkFetch,
          undefined,
          this.inputResolverFactory?.(projection.serverId),
          undefined,
          connectConfig.transport === "stdio" ? () => {
            this.processes.assertCurrent(client);
            admitStart?.();
            assertLaunchCurrent?.();
            if (access && trust.access(inputProjection) !== scopeRecord) throw new Error("mcp-trust-stale: Bundled server access changed");
          } : assertLaunchCurrent ? () => { admitStart?.(); assertLaunchCurrent(); } : admitStart,
          windowsStdio && local?.scope === "project" ? local.project ?? null : undefined,
          undefined,
          connectConfig.transport === "stdio" ? {
            retire: () => {
              this.retiredBundledClients.add(client);
              return this.processes.retire(client);
            },
            onClose: () => { void this.processes.retire(client).catch(() => undefined); },
          } : undefined,
          windowsStdio ? local?.componentLaunchEvidence("mcp", projection.owner.localId) : undefined,
          access ? { access, ownerApprovedMcp: false } : undefined,
        );
        if (shutdown !== this.oauthShutdownGeneration) throw new Error("MCP connection retired");
        this.processes.reserve(client, connectConfig,
          bundledEntry && bundledConfigId(this.packageRefFromApproval(bundledEntry.package), bundledEntry.server), projection.owner);
        try {
          if (access) {
            const result = await runWithCeiling(startSignal => client.connect(startSignal), TOOL_TIMEOUT_POLICY.mcpRequestMaxMs, signal, "MCP startup");
            if (!result.ok) throw result.error;
          } else await client.connect(signal, portable ? { requireVerifiedCleanup: true } : undefined);
          signal?.throwIfAborted();
          if (local) logPermissionEvent("local_component_started", {
            component: "mcp", source: local.source, scope: local.scope,
            sourceId: permissionLogId(local.sourceId, "local-source"), reason: local.launchReason, transport: projection.config.transport,
          });
        } catch (error) {
          if (oauthSession && stagedSessions.delete(oauthSession)) oauthSession.dispose();
          await this.disconnectBundledCandidate(client, projection.serverId, "connection and cleanup failed", portable || local !== undefined);
          signal?.throwIfAborted();
          if (windowsStdio && error instanceof TrustedWindowsDesktopRequiredError) {
            const key = mcpStdioStartKey(connectConfig.id);
            const assertCurrent = () => {
              if (this.bundledStarts.get(connectConfig.id)?.start !== start || options?.isGenerationCurrent?.() === false) {
                throw new Error("MCP connection retired");
              }
              if ((!policyApproval || local) && !trust.isApproved(projection)) throw new Error("Bundled MCP trust required");
              local?.assertReconnect();
            };
            const start: PendingExtensionStart = {
              key, identity: error.start?.identity ?? mcpStdioStartIdentity(connectConfig), kind: "mcp-stdio",
              label: projection.owner.localId, cause: error.unconfinedCause, trustedWindowsTakeover: error.admission,
              recheck: () => {
                try { assertCurrent(); }
                catch { return "refused"; }
                return error.recheck();
              },
              retry: async (turnSignal) => {
                assertCurrent();
                const retryLocal = options?.retryLocalStart;
                if (local && retryLocal) {
                  if (!await retryLocal(projection, turnSignal, assertCurrent) && !turnSignal?.aborted) {
                    assertCurrent();
                    this.deferBundledStart(projection, start);
                  }
                  return;
                }
                try {
                  if (!bundledEntry) throw new Error("bundled MCP approval is missing its package identity");
                  const stableId = bundledConfigId(this.packageRefFromApproval(bundledEntry.package), bundledEntry.server);
                  await this.runBundledReconnect(stableId, async () => {
                    const prepared = await this.prepareBundledGeneration(owner, [projection], trust, {
                      signal: turnSignal, targetServerId: connectConfig.id,
                      isGenerationCurrent: options?.isGenerationCurrent, assertTakeoverCurrent: assertCurrent,
                      onPendingStartChanged: options?.onPendingStartChanged,
                    });
                    try {
                      assertCurrent();
                      turnSignal?.throwIfAborted();
                      this.publishBundledGeneration(prepared);
                    } catch (retryError) {
                      await this.discardBundledGeneration(prepared);
                      throw retryError;
                    }
                    options?.onPendingStartChanged?.();
                  });
                } finally {
                  const pending = this.bundledStarts.get(connectConfig.id);
                  if (pending?.start === start) pending.drop();
                }
              },
            };
            pendingStarts.push({ projection, start });
            if (portable && !replacingConnection) report(projection, "start-pending", true);
            if (replacingConnection && existing) predecessorSet.delete(projection.serverId);
            continue;
          }
          if (local && connectConfig.transport === "stdio" && options?.retryLocalStart && isExtensionStartConsentRequired(error)) {
            const retry = options.retryLocalStart;
            const start: PendingExtensionStart = {
              key: mcpStdioStartKey(connectConfig.id), identity: mcpStdioStartIdentity(connectConfig), kind: "mcp-stdio",
              label: projection.owner.localId, cause: error.unconfinedCause,
              recheck: () => {
                try { local.assertReconnect(); }
                catch { return "refused"; }
                return probeExtensionStart();
              },
              retry: async (turnSignal) => {
                if (!await retry(projection, turnSignal) && !turnSignal?.aborted) this.deferBundledStart(projection, start);
              },
            };
            pendingStarts.push({ projection, start });
            if (portable) report(projection, "start-pending", true);
            continue;
          }
          if (stagedOAuth || replacingConnection || isStopFailure(error) || error instanceof WindowsAveHomeDaclRefusedError
            || (portable && error instanceof MxcProcessCleanupError)) throw error;
          // Shared authority is checked again before isolating an ordinary server failure.
          runMcpAdmittedTurn(() => undefined, admitStart);
          const message = portable ? undefined : scrubSecrets(errorMessage(error));
          const blocked = findNameInTheWay(error, [projection.config.transport === "stdio" ? projection.config.pluginDataDir : undefined]);
          const code = blocked ? "name-in-the-way" : portable && isHostProgramNotFound(error) ? "executable-unavailable" : "connection_failed";
          report(projection, code, true, message, blocked);
          if (message !== undefined) log.warn(`bundled MCP candidate degraded (${projection.serverId}): %s`, message);
          continue;
        }
        const baseTools = Object.freeze(stagingRegistry.listAll());
        const tools = baseTools.map((tool) => this.bindBundledTool(tool, projection.owner, client));
        records.push({ projection, client, baseTools, tools: Object.freeze(tools), reused: false,
          oauthSession: process.platform === "win32" || local ? oauthSession : undefined, stagedOAuth });
      }
      if (portable && options?.targetServerId === undefined && !replacesActiveConnection) {
        const inventories = new Map<string, PreparedBundledMcpRecord>();
        const conflicts = new Set<PreparedBundledMcpRecord>();
        for (const record of records) {
          for (const tool of record.tools) {
            const previous = inventories.get(tool.name);
            if (previous && previous !== record) {
              conflicts.add(previous);
              conflicts.add(record);
            } else inventories.set(tool.name, record);
          }
        }
        for (const record of conflicts) {
          if (!record.reused) {
            await this.disconnectBundledCandidate(record.client, record.projection.serverId, "conflicting inventory", true);
          }
          records.splice(records.indexOf(record), 1);
          report(record.projection, "tool-name-conflict", false);
        }
      }
      const predecessorServerIds = [...predecessorSet];
      const predecessorToolNames = predecessorTools
        .filter((tool) => tool.mcpServerId && predecessorSet.has(tool.mcpServerId))
        .map((tool) => tool.name);
      const replacementTools = records.flatMap((record) => [...record.tools]);
      const governancePublication = this.governance.prepareRuntimeApprovals(
        predecessorServerIds,
        records.map((record) => record.projection.approval),
      );
      // Reserve the shared registry last so later preparation failure cannot strand reservations.
      const registryReplacement = this.toolRegistry.reserveMcpReplacement(
        predecessorServerIds,
        replacementTools,
      );
      return {
        pluginId: owner.pluginId,
        generationId: owner.generationId,
        predecessorServerIds: Object.freeze(predecessorServerIds),
        predecessorToolNames: Object.freeze(predecessorToolNames),
        records: Object.freeze(records),
        degraded: Object.freeze(degraded),
        pendingStarts,
        targetServerId: options?.targetServerId,
        registryReplacement,
        governancePublication,
        published: false,
      };
    } catch (error) {
      for (const session of stagedSessions) session.dispose();
      const cleanupResults = await Promise.allSettled(records
        .filter((record) => !record.reused)
        .map((record) => this.disconnectBundledCandidate(
          record.client,
          record.projection.serverId,
          "aborted preparation",
          portable || record.projection.owner.localExecution !== undefined,
        )));
      const cleanupErrors = cleanupResults
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) =>
          result.reason instanceof Error ? result.reason : new Error(String(result.reason)));
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          [
            error instanceof Error ? error : new Error(String(error)),
            ...cleanupErrors,
          ],
          `bundled MCP preparation and candidate cleanup failed (${owner.pluginId})`,
        );
      }
      throw error;
    }
  }

  assertBundledGenerationAdmitted(prepared: PreparedBundledMcpGeneration): void {
    if (prepared.published) return;
    runMcpAdmittedTurn(() => {
      prepared.governancePublication.assertAdmitted();
      for (const { stagedOAuth, projection, client } of prepared.records) {
        if (projection.config.transport === "stdio") this.processes.assertCurrent(client);
        if (!stagedOAuth) continue;
        if (this.bundledOAuthSessions.get(stagedOAuth.stableId) !== stagedOAuth.previous) throw new Error("MCP connection retired");
        stagedOAuth.entry.session.assertCandidateCurrent();
      }
    }, this.admitConfigEffect);
  }

  publishBundledGeneration(prepared: PreparedBundledMcpGeneration): void {
    if (prepared.published) return;
    const reconnect = this.bundledReconnect.getStore();
    const predecessors: Array<{ id: string; client: McpClient; signal?: AbortSignal }> = [];
    runMcpAdmittedTurn(() => {
      this.assertBundledGenerationAdmitted(prepared);
      prepared.registryReplacement.publish();
      prepared.governancePublication.publish();
      for (const serverId of prepared.predecessorServerIds) this.activeBundledServerIds.delete(serverId);
      for (const record of prepared.records) {
        const serverId = record.projection.serverId;
        if (reconnect && this.bundledStableIds.get(serverId) === reconnect.stableId) {
          const previous = this.clients.get(serverId);
          if (previous && previous !== record.client) predecessors.push({ id: serverId, client: previous, signal: record.projection.owner.localExecution?.signal });
        }
        this.processes.publish(record.client);
        this.clients.set(serverId, record.client);
        if (record.oauthSession) this.bundledOAuthClients.set(record.client, record.oauthSession);
        this.bundledOwners.set(serverId, record.projection.owner);
        const bundled = record.projection.approval.bundled;
        if (bundled) this.bundledStableIds.set(serverId, bundledConfigId(this.packageRefFromApproval(bundled.package), bundled.server));
        if (record.stagedOAuth) {
          this.bundledOAuthRuntimeIds.set(serverId, record.stagedOAuth.stableId);
          this.bundledOAuthSessions.set(record.stagedOAuth.stableId, record.stagedOAuth.entry);
        }
        this.bundledToolSnapshots.set(serverId, record.baseTools);
        this.activeBundledServerIds.add(serverId);
      }
      if (prepared.targetServerId === undefined) {
        for (const { owner, start, drop } of this.bundledStarts.values()) {
          if (owner.pluginId === prepared.pluginId && start.trustedWindowsTakeover) drop();
        }
      }
      for (const { projection } of prepared.records) this.bundledStarts.get(projection.serverId)?.drop();
      for (const { projection, start } of prepared.pendingStarts) this.deferBundledStart(projection, start);
      const degradedKey = `${prepared.pluginId}\0${prepared.generationId}`;
      const localId = prepared.records[0]?.projection.owner.localId ?? prepared.pendingStarts[0]?.projection.owner.localId;
      const degraded = prepared.targetServerId === undefined ? prepared.degraded : [
        ...(this.bundledDegraded.get(degradedKey) ?? []).filter((state) => state.localId !== localId), ...prepared.degraded,
      ];
      if (degraded.length > 0) this.bundledDegraded.set(degradedKey, degraded);
      else this.bundledDegraded.delete(degradedKey);
      prepared.published = true;
      for (const { stagedOAuth } of prepared.records) {
        if (!stagedOAuth) continue;
        const { stableId, entry, previous } = stagedOAuth;
        const saved = entry.session.publishCandidate(previous.session).then(() => {
          if (this.bundledOAuthSessions.get(stableId) !== entry) return;
          const key = entry.session.credentialKey;
          const priorKey = previous.session.credentialKey;
          void this.queueOAuthIndexUpdate(stableId, key, key === priorKey ? undefined : priorKey);
          return undefined;
        }).catch((error: unknown) => {
          log.warn("Bundled MCP credential publication failed (%s): %s", stableId, scrubSecrets(errorMessage(error)));
          return error instanceof Error ? error : new Error(String(error));
        });
        this.oauthStoreWork = Promise.all([this.oauthStoreWork, saved]).then(() => undefined);
        reconnect?.finalizations.push(saved);
      }
      for (const { id, client, signal } of predecessors) {
        this.retiredBundledClients.add(client);
        let closing: Promise<Error | undefined> | undefined;
        const disconnect = () => {
          signal?.removeEventListener("abort", abort);
          closing ??= this.disconnectBundledCandidate(client, id, "replaced connection", signal !== undefined).then(() => undefined, (error: Error) => error);
          return closing;
        };
        const abort = () => { void disconnect(); };
        const lease = this.bundledClientLeases.get(client);
        if (lease && !signal?.aborted) {
          lease.onDrain = async () => { await disconnect(); };
          signal?.addEventListener("abort", abort, { once: true });
        } else reconnect?.finalizations.push(disconnect());
      }
    }, this.admitConfigEffect);
  }

  async discardBundledGeneration(prepared: PreparedBundledMcpGeneration): Promise<void> {
    if (prepared.published) return;
    prepared.registryReplacement.cancel();
    for (const record of prepared.records) record.stagedOAuth?.entry.session.dispose();
    await Promise.all(
      prepared.records
        .filter((record) => !record.reused)
        .map((record) => this.disconnectBundledCandidate(
          record.client,
          record.projection.serverId,
          "discarded preparation",
          record.projection.owner.localExecution !== undefined || record.projection.owner.pluginId.startsWith("agent-plugin/"),
        )),
    );
  }

  private async disconnectBundledCandidate(
    client: McpClient,
    serverId: string,
    context: string,
    waitForExit = false,
  ): Promise<void> {
    try {
      if (client.isStdio || !waitForExit) await this.processes.retire(client);
      else await client.disconnect(true);
    } catch (error) {
      throw new BundledMcpCleanupError(
        isStopFailure(error) ? scrubSecrets(errorMessage(error)) : `bundled MCP candidate cleanup remains pending (${serverId}, ${context}): ${scrubSecrets(errorMessage(error))}`,
        { cause: error },
      );
    } finally {
      this.releaseBundledOAuthClient(client);
    }
  }

  /** Tear down only omitted clients from this generation; predecessors stay live until leases drain. */
  async retirePublishedMcpReplacement(prepared: PreparedBundledMcpGeneration): Promise<void> {
    if (!prepared.published) throw new Error("bundled MCP replacement is not published");
    const replacementIds = new Set(prepared.records.map((record) => record.projection.serverId));
    await Promise.all(prepared.predecessorServerIds.map(async serverId => {
      const owner = this.bundledOwners.get(serverId);
      if (!replacementIds.has(serverId) && owner?.activationId === prepared.generationId) {
        await runMcpAdmittedTurn(() => this.disconnectBundledServer(serverId), this.admitConfigEffect);
      }
    }));
  }

  async disconnectBundledGeneration(pluginId: string, generationId: string): Promise<void> {
    for (const { owner, drop } of this.bundledStarts.values()) {
      if (owner.pluginId === pluginId && owner.activationId === generationId) drop();
    }
    const ids = [...this.bundledOwners]
      .filter(([, owner]) => owner.pluginId === pluginId &&
        owner.activationId === generationId)
      .map(([serverId]) => serverId);
    const retiring = new Set([...ids, ...this.processes.generationIds(pluginId, generationId)]);
    await Promise.all([...retiring].map(id => this.disconnectBundledServer(id)));
    this.bundledDegraded.delete(`${pluginId}\0${generationId}`);
  }

  async revokeLocalBundledServer({ owner, serverId }: PreparedPluginMcpProjection): Promise<void> {
    if (!owner.localExecution) throw new Error("Local MCP execution authority is unavailable");
    this.bundledStarts.get(serverId)?.drop();
    const key = `${owner.pluginId}\0${owner.activationId}`;
    const remaining = this.bundledDegraded.get(key)?.filter(({ localId }) => localId !== owner.localId);
    if (remaining?.length) this.bundledDegraded.set(key, remaining);
    else this.bundledDegraded.delete(key);
    const client = this.clients.get(serverId);
    if (client) this.retiredBundledClients.add(client);
    await this.disconnectBundledServer(serverId);
  }

  async handlePolicyWithdrawal(serverIds: readonly string[]): Promise<void> {
    await Promise.all(serverIds.map(async serverId => {
      const owner = this.bundledOwners.get(serverId);
      if (!owner) {
        return this.killSwitch(serverId);
      }
      const key = `${owner.pluginId}\0${owner.activationId}`;
      await this.disconnectBundledServer(serverId);
      const remaining = (this.bundledDegraded.get(key) ?? []).filter((state) => state.localId !== owner.localId);
      this.bundledDegraded.set(key, Object.freeze([...remaining, Object.freeze({
        pluginId: owner.pluginId, generationId: owner.activationId, localId: owner.localId,
        code: "blocked-by-policy" as const, message: "runtime approval not admitted by policy",
        retryable: false, lastAttemptAt: new Date().toISOString(),
      })]));
    }));
  }

  private async disconnectBundledServer(serverId: string): Promise<void> {
    const wasActive = this.activeBundledServerIds.delete(serverId);
    const client = this.clients.get(serverId);
    const closing = this.processes.stop(serverId);
    this.clients.delete(serverId);
    this.bundledOwners.delete(serverId);
    this.bundledStableIds.delete(serverId);
    this.bundledToolSnapshots.delete(serverId);
    if (wasActive) {
      this.toolRegistry.unregisterByMcp(serverId);
      this.governance.unregisterRuntimeApproval(serverId);
    }
    try {
      await Promise.all([closing, client && !client.isStdio ? client.disconnect() : undefined]);
    } finally {
      if (client) this.releaseBundledOAuthClient(client);
      this.onServerDisconnected?.(serverId);
    }
  }

  private releaseBundledOAuthClient(client: McpClient): void {
    const session = this.bundledOAuthClients.get(client);
    if (!session) return;
    this.bundledOAuthClients.delete(client);
    if ([...this.bundledOAuthClients.values()].includes(session)) return;
    if ([...this.bundledOAuthSessions.values()].some((entry) => entry.session === session)) return;
    session.dispose();
  }

  async disconnectAll(): Promise<void> {
    this.oauthShutdownGeneration++;
    for (const id of this.unconfinedStarts.keys()) this.forgetUnconfinedStart(id);
    for (const { drop } of this.bundledStarts.values()) drop();
    for (const { session } of this.oauthSessions.values()) session.dispose();
    const bundledSessions = new Set(this.bundledOAuthClients.values());
    for (const { session } of this.bundledOAuthSessions.values()) bundledSessions.add(session);
    for (const session of bundledSessions) session.dispose();
    this.bundledOAuthClients.clear();
    const closing = [...this.clients];
    const retirements: Promise<void>[] = [this.processes.stop()];
    for (const [client, lease] of this.bundledClientLeases) {
      if (!client.isStdio && lease.onDrain) retirements.push(lease.onDrain());
      lease.onDrain = undefined;
    }
    for (const [id, client] of closing) {
      this.toolRegistry.unregisterByMcp(id);
      if (!client.isStdio) retirements.push(client.disconnect());
    }
    this.oauthSessions.clear();
    this.bundledOAuthSessions.clear();
    this.bundledOAuthRuntimeIds.clear();
    for (const id of this.bundledOwners.keys()) this.governance.unregisterRuntimeApproval?.(id);
    this.bundledOwners.clear();
    this.bundledStableIds.clear();
    this.bundledAccessReviews.clear();
    this.blockedSites.clear();
    this.activeBundledServerIds.clear();
    this.bundledDegraded.clear();
    const results = await Promise.allSettled([...retirements, this.oauthStoreWork]);
    const failures = this.processes.diagnostics();
    for (const [id, client] of closing) {
      if (failures.has(id) || this.clients.get(id) !== client) continue;
      this.clients.delete(id);
      this.onServerDisconnected?.(id);
    }
    for (const result of results) if (result.status === "rejected") throw result.reason;
    log.info("All MCP servers disconnected");
  }

  /** Derive a private per-server write root from a safe single-segment id.
     * Root creation failure refuses connection without a permissive fallback. */
  private async ensureStdioSandboxRoot(serverId: string): Promise<string> {
    // Remove separators and leading dots so ids cannot escape or alias the namespace root.
    const safeId = serverId
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .replace(/^\.+/, "");
    if (safeId.length === 0) {
      throw new Error(
        `[mcp-manager] cannot derive a sandbox root for server id '${serverId}' (empty after sanitization)`,
      );
    }
    const root = join(aveHome(), "mcp", safeId, "sandbox");
    await bindAveHomeFiles(root).mkdir(root, { recursive: true, mode: 0o700 });
    return root;
  }

  /** Immediate teardown removes tools and rejects in-flight requests. */
  async killSwitch(serverId: string): Promise<void> {
    this.bundledStarts.get(serverId)?.drop();
    this.forgetUnconfinedStart(serverId);
    this.retireOAuth(serverId);
    this.oauthSessions.delete(serverId);
    const client = this.clients.get(serverId);
    const closing = this.processes.stop(serverId);
    this.toolRegistry.unregisterByMcp(serverId);
    this.activeBundledServerIds.delete(serverId);
    const bundled = this.bundledOwners.delete(serverId);
    this.bundledStableIds.delete(serverId);
    this.governance.unregisterRuntimeApproval?.(serverId);
    await Promise.all([closing, client && !client.isStdio ? client.disconnect() : undefined]);
    if (this.clients.get(serverId) === client) this.clients.delete(serverId);
    logPermissionEvent("mcp_kill_switch", { sessionId: permissionLogId("mcp-manager"), serverId: permissionLogId(serverId, bundled ? "bundled-server" : "token") });

    this.onServerDisconnected?.(serverId);

    log.warn(`Kill switch completed: ${serverId} — all tools unregistered`);
  }

  listServers(): McpServerState[] {
    const states = Array.from(this.clients.entries())
      .filter(([serverId]) => !this.bundledOwners.has(serverId) || this.activeBundledServerIds.has(serverId))
      .map(([serverId, client]) => this.withAuthState(serverId, client.getState()));
    for (const serverId of this.oauthSessions.keys()) {
      if (!this.clients.has(serverId)) states.push(this.withAuthState(serverId, { id: serverId, status: "disconnected", registeredTools: [] }));
    }
    const running = new Set(states.flatMap((state) => {
      const stableId = this.bundledOAuthStableId(state.id);
      return stableId ? [stableId] : [];
    }));
    for (const stableId of this.bundledOAuthSessions.keys()) {
      if (!running.has(stableId)) states.push(this.withAuthState(stableId, { id: stableId, status: "disconnected", registeredTools: [] }));
    }
    for (const [id, lastError] of [...this.startFailures, ...this.processes.diagnostics()]) {
      const state = states.find(row => row.id === id);
      if (state) {
        if (state.status !== "connected") state.status = "error";
        state.lastError = lastError;
      }
      else states.push({ id, status: "error", registeredTools: [], lastError });
    }
    for (const [id, lastError] of this.bundledStartFailures()) {
      if (!running.has(id) && !states.some((row) => row.id === id)) {
        states.push({ id, status: "error", registeredTools: [], lastError });
      }
    }
    return states;
  }

  /** Why a published package has no connection for a server, by the id its settings row has. A server that waits for
   * the person, for an approval or a key, is no failure. */
  private bundledStartFailures(): Map<string, string> {
    return new Map([...this.bundledDegraded.values()].flat().filter(({ code }) => code === "executable-unavailable" || code === "connection_failed" || code === "name-in-the-way").map(({ pluginId, localId, code, blocked }) => {
      const [kind, name] = pluginId.includes("/") ? pluginId.split("/") as [BundledPackageRef["kind"], string] : ["plugin" as const, pluginId];
      return [bundledConfigId({ kind, name }, localId), blocked ? mcpNameInTheWayMessage(blocked) : `${MCP_PACKAGE_START_FAILED}:${code}`];
    }));
  }

  private oauthSessionForState(serverId: string): McpOAuthSession | undefined {
    const external = this.oauthSessions.get(serverId)?.session;
    if (external) return external;
    const stableId = this.bundledOAuthStableId(serverId);
    return stableId ? this.bundledOAuthSessions.get(stableId)?.session : undefined;
  }

  private withAuthState(serverId: string, state: McpServerState): McpServerState {
    const session = this.oauthSessionForState(serverId);
    const authStatus = session?.getStatus();
    if (!session || !authStatus) return state;
    const authError = this.oauthIndexUnreadable ? "mcp-auth-index-unreadable" as const : undefined;
    if (authStatus === "required" || authStatus === "error") {
      return { id: serverId, status: "disconnected", registeredTools: [], authStatus, ...(authError ? { authError } : {}) };
    }
    return { ...state, authStatus, ...(authError ? { authError } : {}) };
  }

  getServerState(serverId: string): McpServerState | undefined {
    if (this.bundledOwners.has(serverId) && !this.activeBundledServerIds.has(serverId)) return undefined;
    const state = this.clients.get(serverId)?.getState();
    const lastError = this.processes.diagnostics().get(serverId);
    if (lastError) return { id: serverId, registeredTools: [], ...state, status: state?.status === "connected" ? "connected" : "error", lastError };
    if (state) return this.withAuthState(serverId, state);
    if (this.oauthSessions.has(serverId) || this.bundledOAuthSessions.has(serverId)) {
      return this.withAuthState(serverId, { id: serverId, status: "disconnected", registeredTools: [] });
    }
    return undefined;
  }

  transportEndpoint(serverId: string): string | undefined {
    return this.clients.get(serverId)?.transportEndpoint();
  }

  /** Read card HTML with resource-owned CSP and permissions, never tool-result policy. */
  async readUiResource(serverId: string, uri: string): Promise<McpUiResourceRead> {
    const client = this.clients.get(serverId);
    if (!client) {
      throw new Error(`[mcp-manager] ${t("be_mcpManager.serverNotFound", { serverId })}`);
    }
    return this.withBundledLease(serverId, client, () => client.readResource(uri));
  }

  /** Resolve server-local names through governance; registry mcpServerId, not namespacing, proves ownership. */
  namespacedToolName(serverId: string, toolName: string): string {
    return this.governance.applyToolNamespace(serverId, toolName);
  }

  listSkills(): Array<{ serverId: string; skill: McpSkill }> {
    return this.listServers().filter((server) => server.status === "connected").flatMap((server) =>
      (this.clients.get(server.id)?.getSkillEntries() ?? []).map((skill) => ({ serverId: server.id, skill })));
  }

  async getSkill(serverId: string, uri: string): Promise<McpSkill> {
    const client = this.clients.get(serverId);
    if (!client || this.getServerState(serverId)?.status !== "connected") throw new Error("Skill server is disconnected");
    return this.withBundledLease(serverId, client, () => client.getSkill(uri));
  }

  async readSkillResource(serverId: string, skill: McpSkill, uri: string): Promise<Buffer> {
    const client = this.clients.get(serverId);
    if (!client || this.getServerState(serverId)?.status !== "connected") throw new Error("Skill server is disconnected");
    return this.withBundledLease(serverId, client, () => client.readSkillResource(skill, uri));
  }

  async getConfigs(): Promise<McpServerConfigDto[]> {
    const configs = await this.loadFromConfig();
    return [...configs.map((config) => this.toConfigDto(config)), ...this.bundledConfigs()];
  }

  private bundledConfigs(): McpServerConfigDto[] {
    const bundled: McpServerConfigDto[] = [];
    for (const [kind, source] of this.bundledCredentialSources) {
      for (const declaration of source.list()) {
        const packageRef = { kind, name: declaration.packageName };
        const stableId = bundledConfigId(packageRef, declaration.serverName);
        const runtimeId = [...this.bundledStableIds].find(([serverId, candidate]) =>
          this.activeBundledServerIds.has(serverId) && candidate === stableId)?.[0];
        const id = runtimeId ?? stableId;
        const identity = { kind, name: declaration.packageName, server: declaration.serverName };
        if (declaration.transport === "stdio") {
          if (!declaration.command) throw new Error("bundled MCP stdio declaration has no command");
          bundled.push({ id, transport: "stdio", command: declaration.command, auth: declaration.auth,
            apiKeyEnv: declaration.apiKeyEnv, bundled: identity });
        } else {
          if (!declaration.url) throw new Error("bundled MCP HTTP declaration has no URL");
          bundled.push({ id, transport: "http", url: declaration.url, auth: declaration.auth,
            apiKeyHeader: declaration.apiKeyHeader, bundled: identity });
        }
      }
    }
    return bundled;
  }

  /** Studio-only projection; ordinary settings keep arguments and environment values write-only. */
  async getStudioConnectorSource(serverId: string): Promise<{ spec: McpServerConfigDto; args: string[]; env: Record<string, string> }> {
    const config = (await this.loadFromConfig()).find((item) => item.id === serverId);
    if (!config) {
      const ref = this.bundledCredentialRefForConfigId(serverId);
      const declaration = ref && this.bundledCredentialSources.get(ref.packageRef.kind)?.list().find((item) =>
        item.packageName === ref.packageRef.name && item.serverName === ref.server);
      const spec = declaration && (await this.getConfigs()).find((item) => item.id === serverId);
      if (!declaration || !spec) throw new Error(`Configured connector ${serverId} does not exist`);
      const args = [...(declaration.args ?? [])];
      const env = { ...(declaration.env ?? {}) };
      const credential = ref ? await this.bundledStudioCredential(ref.packageRef, ref.server) : null;
      if (credential && declaration.apiKeyEnv && env[declaration.apiKeyEnv] === credential) delete env[declaration.apiKeyEnv];
      if ((await this.getStudioStoredCredentialValues()).some((key) => containsStoredCredential({ spec, args, env }, key))) {
        throw new Error("Connector arguments or environment contain its stored credential");
      }
      return { spec, args, env };
    }
    if (config.transport !== "stdio" && config.transport !== "http") throw new Error("Connector transport is not portable");
    if (config.apiKey && config.auth !== "api-key") throw new Error("Connector stored credential needs an API key declaration");
    if (config.headers && Object.keys(config.headers).length) throw new Error("Connector custom headers cannot be copied by Studio");
    const spec = this.toConfigDto(config);
    const args = config.transport === "stdio" ? [...(config.args ?? [])] : [];
    const env = config.transport === "stdio" ? { ...(config.env ?? {}) } : {};
    if (config.apiKey && config.transport === "stdio" && config.apiKeyEnv && env[config.apiKeyEnv] === config.apiKey) {
      delete env[config.apiKeyEnv];
    }
    if ((await this.getStudioStoredCredentialValues()).some((key) => containsStoredCredential({ spec, args, env }, key))) {
      throw new Error("Connector arguments or environment contain its stored credential");
    }
    return { spec, args, env };
  }

  private async bundledStudioCredential(packageRef: BundledPackageRef, server: string): Promise<string | null> {
    const declaration = this.bundledCredentialSources.get(packageRef.kind)?.list().find((item) =>
      item.packageName === packageRef.name && item.serverName === server);
    if (!declaration || declaration.auth !== "api-key" || !this.bundledSecrets) return null;
    const stored = await this.bundledSecrets.getSecret(bundledCredentialKey(packageRef, server));
    if (packageRef.kind === "plugin") return stored;
    const bound = readBoundBundledCredential(stored);
    return bound?.declaration === bundledCredentialDeclaration(declaration, declaration.credentialDefinition) ? bound.secret : null;
  }

  async getStudioStoredCredentialValues(): Promise<string[]> {
    return this.storedCredentialValues(await this.loadFromConfig());
  }

  private async storedCredentialValues(configs: readonly McpServerConfig[]): Promise<string[]> {
    const keys = configs.flatMap((config) => config.apiKey ? [config.apiKey] : []);
    for (const [kind, source] of this.bundledCredentialSources) for (const declaration of source.list()) {
      const key = await this.bundledStudioCredential({ kind, name: declaration.packageName }, declaration.serverName);
      if (key) keys.push(key);
    }
    return [...new Set(keys)];
  }

  async assertStudioConnectorWriteSafe(serverId: string, value: unknown): Promise<void> {
    const config = (await this.loadFromConfig()).find((item) => item.id === serverId);
    const ref = config ? null : this.bundledCredentialRefForConfigId(serverId);
    if (!config && !ref) throw new Error(`Configured connector ${serverId} does not exist`);
    if ((await this.getStudioStoredCredentialValues()).some((credential) => containsStoredCredential(value, credential))) {
      throw new Error("Connector copy contains its stored credential");
    }
  }

  async getStudioConnectorSummary(serverId: string): Promise<{ digest: string; argsCount: number; envCount: number }> {
    const { spec, args, env } = await this.getStudioConnectorSource(serverId);
    return { digest: studioConnectorSpecDigest(spec, args, env), argsCount: args.length, envCount: Object.keys(env).length };
  }

  getConfigPath(): string {
    return this.configPath;
  }

  private assertConfigRecoverable(): void {
    if (this.configRecoveryBlocked) {
      throw new McpConfigRecoveryError();
    }
  }

  /** Call only while holding both configuration locks; no runtime client changes until this commits. */
  private async commitServerMutation(
    configs: McpServerConfig[] | undefined,
    changes: ReadonlyMap<string, string | null>,
    afterSave?: () => Promise<void>,
    packageUpdate?: { id: string; revision: McpPackageRevision | null },
    beforeWrite?: () => void,
  ): Promise<McpSelection | undefined> {
    this.assertConfigRecoverable();
    assertAveHomeInputWritable(this.configPath);
    if (usesWindowsMcpSelection(this.configPath)) {
      if (afterSave) throw new Error("Windows MCP installs require a package revision");
      const current = await this.readConfigFile();
      if (current.primaryInvalid) throw new Error("Invalid MCP configuration");
      const previous = current.selection ?? { credentials: {}, packages: {} };
      const selection = await this.saveMcpSelection(configs ?? current.servers, previous, changes, packageUpdate, undefined, beforeWrite);
      const retired = [...changes.keys()].flatMap((key) => {
        const revision = previous.credentials[key];
        return revision && previous.legacyRetirement?.credentials[key] !== revision ? [mcpSelectedCredentialKey(key, revision)] : [];
      });
      await this.retireMcpSecrets(retired);
      return selection;
    }
    const previousFile = await readAveHomeInput(this.configPath);
    if (previousFile.status !== "trusted" && previousFile.status !== "absent") throw new Error("MCP configuration is not writable");
    const previousBytes = previousFile.status === "trusted" ? previousFile.bytes : undefined;
    const snapshots = new Map<string, string | null>();
    for (const key of changes.keys()) snapshots.set(key, await this.bundledSecrets?.getSecret(key) ?? null);
    const writeSecret = async (key: string, value: string | null): Promise<void> => {
      if (value === null) await this.bundledSecrets?.deleteSecret(key);
      else {
        if (!this.bundledSecrets) throw new Error("MCP credentials require encrypted secret storage");
        await this.bundledSecrets.setSecret(key, value, { requireEncrypted: true });
      }
    };
    const configFirst = isWindowsAveHomeAuthorityPath(this.configPath);
    const attemptedSecrets: string[] = [];
    let configSaved = false;
    let writeRejected = false;
    const validate = beforeWrite && (() => {
      writeRejected = true;
      beforeWrite();
      writeRejected = false;
    });
    try {
      if (configFirst && configs !== undefined) {
        await this.saveConfigs(configs, validate);
        configSaved = true;
      }
      for (const [key, value] of changes) {
        this.admitConfigEffect();
        attemptedSecrets.push(key);
        await writeSecret(key, value);
      }
      if (!configFirst && configs !== undefined) {
        await this.saveConfigs(configs, validate);
      }
      await afterSave?.();
    } catch (error) {
      if (configFirst && !configSaved && error instanceof WindowsAveHomeDaclRefusedError && attemptedSecrets.length === 0) throw error;
      const recoveryErrors: unknown[] = [];
      // A refused pre-write check leaves the concurrent writer's bytes alone. Only our staged receipt needs recovery.
      if (!writeRejected) try {
        const current = await readAveHomeInput(this.configPath);
        const currentBytes = current.status === "trusted" ? current.bytes : undefined;
        if (current.status !== "trusted" && current.status !== "absent") throw new Error("MCP configuration changed during recovery");
        const unchanged = previousBytes === undefined ? currentBytes === undefined : currentBytes?.equals(previousBytes) === true;
        if (!unchanged) {
          const written = configs === undefined ? undefined : Buffer.from(this.serializedConfigs(configs));
          if (!written || currentBytes?.equals(written) !== true) throw new Error("MCP configuration changed during recovery");
          if (previousBytes === undefined) await this.configFiles.unlink(this.configPath);
          else await writeAuthorityFileAtomicAtPath(this.configPath, previousBytes, beforeWrite && {
            validate: () => {
              const live = readAveHomeInputSync(this.configPath);
              if (live.status !== "trusted" || !live.bytes.equals(written)) throw new Error("MCP configuration changed during recovery");
            },
            publish() {},
          });
        }
      } catch (recoveryError) { recoveryErrors.push(recoveryError); }
      // A failed file recovery may leave a different server at this id; never attach its predecessor's credentials.
      if (recoveryErrors.length === 0) {
        for (const key of (configFirst ? attemptedSecrets : snapshots.keys())) {
          try {
            this.admitConfigEffect();
            await writeSecret(key, snapshots.get(key) ?? null);
          }
          catch (recoveryError) { recoveryErrors.push(recoveryError); }
        }
      }
      if (recoveryErrors.length > 0) {
        this.configRecoveryBlocked = true;
        if (error instanceof WindowsAveHomeDaclRefusedError) throw error;
        throw new McpConfigRecoveryError(new AggregateError([error, ...recoveryErrors], "MCP configuration transaction failed"));
      }
      throw error;
    }
  }

  /** One restart should be enough, so Settings lists every name refused since the last start. */
  private noteBlockedSite(id: string, host: string): void {
    const sites = this.blockedSites.get(id) ?? [];
    if (sites.length < MAX_BLOCKED_SITES && !sites.includes(host)) this.blockedSites.set(id, [...sites, host]);
  }

  private async installUserServerApproval(config: McpServerConfig, stage: boolean, selected: McpSelection | undefined, image?: string):
    Promise<{ approval?: ReturnType<typeof userServerApproval>; storedTrust: string | null }> {
    const approval = this.governance.getApproval(config.id);
    const managed = approval && approval.userConfigFingerprint === undefined;
    if (managed && config.sandboxEnabled === undefined) {
      if (!this.governance.validateServer(config).valid) throw new Error("mcp-policy-refused: Server startup is refused by policy");
      return { storedTrust: null };
    }
    const stored = selected ? await this.readSelectedSecret(selected, userServerTrustSecretId(config.id)) : await this.readUserServerTrust(config);
    const fingerprint = userServerFingerprint(config);
    if (mcpTrustValue(stored) !== (image ? `host:${image}` : fingerprint)) {
      if (!stage) this.governance.unregisterRuntimeApproval(config.id);
      throw new Error("mcp-trust-required: Review the server command and arguments before starting");
    }
    if (managed) {
      if (!this.governance.validateServer(config).valid) throw new Error("mcp-policy-refused: Server startup is refused by policy");
      return { storedTrust: stored };
    }
    const userApproval = userServerApproval(config);
    if (stage) return { approval: userApproval, storedTrust: stored };
    this.admitConfigEffect();
    this.governance.unregisterRuntimeApproval(config.id);
    this.governance.registerRuntimeApproval(userApproval);
    return { storedTrust: stored };
  }

  /** The folders every saved server approval lets a contained server write, whether or not that server runs now. */
  async savedWriteFolders(): Promise<readonly string[]> {
    const { servers, primaryInvalid } = await this.readConfigFile();
    if (primaryInvalid) throw new Error("MCP server configuration cannot be read");
    const receipts = contributedMcpAccess();
    for (const server of servers) {
      if (server.transport === "stdio" && server.sandboxEnabled === true) receipts.push(await this.readUserServerTrust(server) ?? "");
    }
    return receipts.flatMap(receipt => readMcpAccess(receipt)?.scope.folders ?? []);
  }

  async getManagementState(): Promise<McpManagementState> {
    // Keep this view on one verified revision. Launch and approval paths read their own current selection.
    const { servers: configs, selection } = await this.withConfigFileLock(() => this.loadConfigFile());
    const secrets = await this.storedCredentialValues(configs);
    const policy = this.governance.getUserServerPolicy();
    const servers: McpManagementState["servers"] = {};
    for (const config of configs) {
      const fingerprint = userServerFingerprint(config);
      const approval = this.governance.getApproval(config.id);
      const managed = approval?.status === "approved" && approval.userConfigFingerprint === undefined;
      let image: ReturnType<typeof reviewedHostImage> | undefined;
      if (config.transport === "stdio") {
        try { image = reviewedHostImage(config); }
        catch { /* An unresolved image cannot be reviewed for a host start. */ }
      }
      const expected = config.sandboxEnabled === false ? image && `host:${image.identity}` : fingerprint;
      const stored = selection
        ? await this.readSelectedSecret(selection, userServerTrustSecretId(config.id))
        : await this.readUserServerTrust(config);
      const scope = readMcpAccess(stored);
      const trusted = managed && config.sandboxEnabled === undefined
        || (managed || policy.userServersAllowed) && expected !== undefined && mcpTrustValue(stored) === expected;
      const route = config.transport !== "stdio" ? undefined
        : this.clients.get(config.id)?.getState().status === "connected"
          ? isMcpServerWrapped(config.id) ? "contained" : "unconfined"
          : stdioRoute(config.sandboxEnabled, trusted);
      servers[config.id] = { fingerprint, trusted, ...(route ? {
        route, image, accessRevision: sha256Hex(stored ?? ""), inheritedSites: workerEgressAllowedDomains(undefined),
        ...(scope && scope.trust === expected ? { access: scope.scope, unavailableFolders: await unavailableMcpFolders(scope) } : {}),
        blockedSites: this.blockedSites.get(config.id),
      } : {}),
        arguments: (config.args ?? []).map((argument) => secrets.some((secret) => containsStoredCredential(argument, secret)) ? "[redacted]" : argument),
        argumentCount: config.args?.length ?? 0,
        environmentKeys: Object.keys(config.env ?? {}) };
    }
    const hasApiKey = Object.fromEntries(configs.map((config) => [config.id, config.apiKey !== undefined]));
    for (const config of this.bundledConfigs()) {
      if (!config.bundled) continue;
      if (!this.bundledSecrets) throw new Error("MCP credential store is unavailable");
      hasApiKey[config.id] = await this.bundledSecrets.getSecret(bundledCredentialKey(config.bundled, config.bundled.server)) !== null;
      const stableId = bundledConfigId(config.bundled, config.bundled.server);
      const review = this.bundledAccessReviews.get(stableId);
      if (!review || review.current?.() === false) continue;
      if (!review.trust.isApproved(review.projection)) continue;
      const scope = review.trust.access(review.projection);
      const definition = review.projection.config;
      const fingerprint = bundledAccessFingerprint(review.projection);
      const access = readMcpAccess(scope ?? null);
      const reviewed = access?.trust === bundledAccessIdentity(review.projection) ? access : undefined;
      let unavailableFolders: readonly string[] | undefined;
      if (reviewed?.scope.folders.length) {
        unavailableFolders = await unavailableMcpFolders(reviewed);
        if (this.bundledAccessReviews.get(stableId) !== review || review.current?.() === false
          || !review.trust.isApproved(review.projection) || review.trust.access(review.projection) !== scope) continue;
      }
      servers[config.id] = { fingerprint, trusted: true, accessRevision: sha256Hex(scope ?? ""),
        inheritedSites: workerEgressAllowedDomains(undefined), blockedSites: this.blockedSites.get(stableId),
        ...(reviewed ? { access: reviewed.scope, unavailableFolders } : {}),
        arguments: (definition.args ?? []).map(argument => secrets.some(secret => containsStoredCredential(argument, secret)) ? "[redacted]" : argument),
        argumentCount: definition.args?.length ?? 0, environmentKeys: Object.keys(definition.env ?? {}) };
    }
    return { ...policy, servers, hasApiKey };
  }

  async startServer(serverId: string, approvedFingerprint?: string, change?: McpRouteChange, owner?: () => boolean): Promise<McpConfigMutationResult> {
    const bundled = this.bundledCredentialRefForConfigId(serverId);
    if (bundled && change?.mode === "on" && change.access) {
      return this.reviewBundledAccess(bundled, approvedFingerprint, change, owner);
    }
    let epoch = this.oauthEpoch(serverId);
    const assertCurrent = () => {
      if (epoch !== this.oauthEpoch(serverId)) throw new Error("MCP connection retired");
    };
    const { config, commitOff } = await this.withConfigLock(() => this.withConfigFileLock(async () => {
      const checkRevision = change && bindConfigRevision(this.configPath);
      const servers = await this.loadConfigForWrite();
      const found = servers.find((server) => server.id === serverId);
      if (!found) throw new Error("mcp-server-missing: Server configuration does not exist");
      if (change && checkRevision) {
        if (found.transport !== "stdio") throw new Error("invalid-mcp-route: Expected a local server");
        if (approvedFingerprint !== userServerFingerprint(found)) throw new Error("mcp-trust-stale: Server configuration changed");
        const next = { ...found };
        if (change.mode === "inherit") delete next.sandboxEnabled;
        else next.sandboxEnabled = change.mode === "on";
        if (!this.governance.validateUserConfig(next).valid) throw new Error("mcp-policy-refused: Server trust is refused by policy");
        const checkPolicy = this.governance.bindLaunchPolicy();
        const selection = usesWindowsMcpSelection(this.configPath) ? await readMcpSelection(this.configPath, found) : undefined;
        if (selection && !selectedMcpPackageMatchesLaunch(selection, found)) throw new Error("mcp-trust-stale: Server package changed");
        const revision = selection?.packages[serverId];
        const oldTrust = selection ? await this.readSelectedSecret(selection, userServerTrustSecretId(serverId)) : await this.readUserServerTrust(found);
        const previousAccess = readMcpAccess(oldTrust);
        const trust = change.mode === "off" ? `host:${change.image}` : userServerFingerprint(next);
        const { sandboxEnabled: _route, ...definition } = found;
        const definitionFingerprint = userServerFingerprint(definition);
        let access = previousAccess?.definition === definitionFingerprint ? { ...previousAccess, trust } : undefined;
        if (change.mode === "on" && change.access) {
          if (change.accessRevision !== sha256Hex(oldTrust ?? "")) throw new Error("mcp-trust-stale: Server access changed");
          const installed = await verifyInstalledMcpFiles(aveHome(), serverId, selection ? found : undefined, this.configPath, selection);
          access = await prepareMcpAccess(change.access, trust, definitionFingerprint, installed?.digest ?? "", previousAccess);
        }
        const changes = new Map<string, string>();
        if (selection && found.apiKey && next.sandboxEnabled !== found.sandboxEnabled) changes.set(serverApiKeySecretId(serverId), found.apiKey);
        const assertReviewCurrent = () => {
          assertCurrent();
          checkRevision();
          checkPolicy();
          requireLocalOwner(owner);
          if (change.mode === "off") {
            assertHostRouteAllowed();
            if (change.image !== reviewedHostImage(next).identity) throw new Error("mcp-trust-stale: Server executable changed");
          }
        };
        assertReviewCurrent();
        changes.set(userServerTrustSecretId(serverId), access ? JSON.stringify(access) : trust);
        logPermissionEvent("mcp_server_trust_requested", { serverId: permissionLogId(serverId, "token"), route: change.mode });
        const commit = () => this.commitServerMutation(servers.map(server => server === found ? next : server), changes, undefined,
          revision && { id: serverId, revision: { ...revision, launchFingerprint: mcpPackageLaunchFingerprint(next, revision) } }, () => {
            assertReviewCurrent();
            if (change.mode === "off") this.processes.assertEmpty(serverId);
          });
        if (change.mode === "off") {
          if (next.auth === "api-key" && !next.apiKey) throw new Error("mcp-api-key-required: Add an API key before starting this server");
          return { config: next, commitOff: commit };
        }
        await commit();
        return { config: next };
      }
      if (approvedFingerprint !== undefined) {
        if (found.sandboxEnabled === false) throw new Error("mcp-trust-required: Review the host route in Settings");
        if (approvedFingerprint !== userServerFingerprint(found)) throw new Error("mcp-trust-stale: Server configuration changed; review it again");
        const validation = this.governance.validateUserConfig(found);
        if (!validation.valid) throw new Error("mcp-policy-refused: Server trust is refused by policy");
        logPermissionEvent("mcp_server_trust_requested", { serverId: permissionLogId(serverId, "token") });
        await this.commitServerMutation(undefined, new Map([[userServerTrustSecretId(serverId), approvedFingerprint]]));
      }
      return { config: found };
    }));
    try {
      assertCurrent();
      if (change) {
        const closing = this.killSwitch(serverId);
        epoch = this.oauthEpoch(serverId);
        await closing;
        assertCurrent();
        if (commitOff) await this.withConfigLock(() => this.withConfigFileLock(commitOff));
        assertCurrent();
      }
      if (config.sandboxEnabled === true) {
        const route = stdioRoute(true, false);
        if (route === "restart" || route === "checking") return { connected: false, pending: route };
      }
      if (config.sandboxEnabled === false) await this.connectUserServer(config, true, undefined, owner, true);
      else await this.connectServer(config, { force: true, requested: true });
      return { connected: true };
    } catch (error) {
      if ((change && !commitOff || approvedFingerprint && !change) && isStopFailure(error)) {
        return { connected: false, warning: errorMessage(error) };
      }
      if (config.transport === "http" && config.auth === "oauth") {
        const status = this.oauthSessions.get(serverId)?.session.getStatus();
        return { connected: false, errorCode: oauthErrorCode(error, status) };
      }
      throw error;
    }
  }

  private async reviewBundledAccess(
    bundled: { packageRef: BundledPackageRef; server: string }, fingerprint: string | undefined,
    change: Extract<McpRouteChange, { mode: "on" }>, owner?: () => boolean,
  ): Promise<McpConfigMutationResult> {
    const stableId = bundledConfigId(bundled.packageRef, bundled.server);
    return this.withBundledCredentialLock(stableId, async () => {
      requireLocalOwner(owner);
      const review = this.bundledAccessReviews.get(stableId);
      const source = this.bundledCredentialSources.get(bundled.packageRef.kind);
      if (!review || !source || !change.access || review.current?.() === false
        || fingerprint !== bundledAccessFingerprint(review.projection)
        || !this.governance.isRuntimeApprovalAdmitted(review.projection.approval)) {
        throw new Error("mcp-trust-stale: Bundled server definition changed");
      }
      const { trust, projection } = review;
      const previous = trust.access(projection);
      if (!trust.isApproved(projection) || change.accessRevision !== sha256Hex(previous ?? "")) {
        throw new Error("mcp-trust-stale: Bundled server access changed");
      }
      const identity = bundledAccessIdentity(projection);
      const access = await prepareMcpAccess(change.access, identity, identity, "", readMcpAccess(previous ?? null));
      this.admitConfigEffect();
      await trust.setAccess(projection, JSON.stringify(access), () => {
        requireLocalOwner(owner);
        this.admitConfigEffect();
        return this.bundledAccessReviews.get(stableId) === review && this.bundledCredentialSources.get(bundled.packageRef.kind) === source
          && review.current?.() !== false && trust.isApproved(projection) && trust.access(projection) === previous
          && fingerprint === bundledAccessFingerprint(projection)
          && this.governance.isRuntimeApprovalAdmitted(projection.approval);
      });
      await this.disconnectBundledServer(projection.serverId);
      const route = stdioRoute(true, false);
      if (route === "restart" || route === "checking") return { connected: false, pending: route };
      await this.reconnectBundled(source, bundled.packageRef, bundled.server);
      return { connected: [...this.bundledStableIds.values()].includes(stableId) };
    });
  }

  async undoRemove(serverId: string): Promise<void> {
    await this.withConfigLock(async () => {
      const removed = this.removedUserServer;
      if (!removed || removed.config.id !== serverId) throw new Error("mcp-undo-unavailable: Removed server is no longer available");
      await this.withConfigFileLock(async () => {
        const existing = await this.loadConfigForWrite();
        if (existing.some((config) => config.id === serverId)) throw new Error("mcp-server-exists: A server with this identifier already exists");
        const validation = this.governance.validateUserConfig(removed.config);
        if (!validation.valid) throw new Error("mcp-policy-refused: Server restore is refused by policy");
        await this.commitServerMutation([...existing, removed.config], new Map([
          [serverApiKeySecretId(serverId), removed.config.apiKey ?? null],
          [userServerTrustSecretId(serverId), removed.trust],
        ]), undefined, removed.packageRevision ? { id: serverId, revision: removed.packageRevision } : undefined);
        this.removedUserServer = undefined;
      });
    });
  }

  /** Serialize additions, persist before connecting, and reject duplicate ids. */
  /** `pressed`: a person installs the server from a window that shows it. */
  validateConfig(config: McpServerConfig, pressed = false): ValidationResult {
    return pressed && this.governance.leavesInstallsToUser() ? this.governance.validateUserConfig(config) : this.governance.validateServer(config);
  }

  async reviewInstall(config: McpServerConfig, keepIsolation: "on" | "both" | undefined): Promise<{
    isolation: "off" | "on" | "asks" | "blocked" | null; approves: boolean; needsReview: boolean; inUse: boolean;
  }> {
    const saved = (await this.loadFromConfig()).find(({ id }) => id === config.id);
    const kept = keepIsolation === "both" || keepIsolation === "on" && saved?.sandboxEnabled ? saved?.sandboxEnabled : undefined;
    const route = config.transport === "stdio" ? stdioRoute(kept, true) : null;
    const approval = this.governance.getApproval(config.id);
    const listed = approval !== undefined && approval.userConfigFingerprint === undefined;
    const personDecides = !listed && this.governance.leavesInstallsToUser();
    // An address keeps no isolation choice.
    const off = config.transport === "stdio" && kept === false;
    return {
      // Until the check is done, the server starts isolated or asks; it never starts isolated less than shown.
      isolation: route === null ? null : route === "unconfined" ? "off" : route === "approval" ? "asks"
        : route === "contained" || route === "checking" ? "on" : "blocked",
      approves: personDecides && !off,
      needsReview: personDecides && off,
      inUse: saved !== undefined && (await this.getManagementState()).servers[config.id]?.trusted === true,
    };
  }

  serverLimitReached(config: McpServerConfig): number | null {
    return this.governance.serverLimitReached(config);
  }

  policyFileRefuses(config: McpServerConfig): boolean {
    return this.governance.policyFileRefuses(config);
  }

  /** Whether the saved definition is the one its package recorded, apart from the isolation choice. */
  async matchesInstallRecord(recorded: McpServerConfig): Promise<boolean> {
    const saved = (await this.loadFromConfig()).find(({ id }) => id === recorded.id);
    if (!saved) return false;
    const selection = usesWindowsMcpSelection(this.configPath) ? await readMcpSelection(this.configPath) : undefined;
    if (selection) return Object.hasOwn(selection.packages, saved.id) && selectedMcpPackageMatchesLaunch(selection, saved);
    const { sandboxEnabled: _isolation, ...definition } = saved;
    return userServerFingerprint(definition) === userServerFingerprint(recorded);
  }

  async addConfig(config: McpServerConfig, transaction?: { replaceExisting?: boolean; requested?: boolean; afterSave?: () => Promise<void>; packageRevision?: McpPackageRevision; keepIsolation?: "on" | "both" | "import";
    /** Approves the definition being saved as Settings does; throws when the person did not approve that one. */
    approve?: (saved: McpServerConfig) => { hostStartShown: boolean } }): Promise<McpConfigMutationResult> {
    // IPC type casts do not validate runtime payloads.
    if (!config?.id || typeof config.id !== "string") {
      throw new Error(`[mcp-manager] ${t("be_mcpManager.invalidServerId")}`);
    }
    const validTransports = ["stdio", "http"] as const;
    if (!validTransports.includes(config.transport as (typeof validTransports)[number])) {
      throw new Error(`[mcp-manager] ${t("be_mcpManager.invalidTransport", { transport: String(config.transport) })}`);
    }
    if (config.transport === "stdio" && !(config as { command?: string }).command?.trim()) {
      throw new Error(`[mcp-manager] ${t("be_mcpManager.stdioCommandRequired")}`);
    }
    if (config.transport === "http" && !(config as { url?: string }).url?.trim()) {
      throw new Error(`[mcp-manager] ${t("be_mcpManager.httpUrlRequired")}`);
    }

    const normalizedId = config.id.trim();
    if (!normalizedId) {
      throw new Error(`[mcp-manager] ${t("be_mcpManager.serverIdBlank")}`);
    }
    // Bound ids at ingestion and encoding because persisted configuration bypasses this entry point.
    if (normalizedId.length > MAX_SERVER_ID_LEN) {
      throw new Error(
        `[mcp-manager] server id exceeds ${MAX_SERVER_ID_LEN} characters`,
      );
    }
    if (!validMcpRoute(config)) throw new Error("invalid-mcp-route: Invalid server confinement setting");
    let normalizedConfig = structuredClone({ ...config, id: normalizedId }) as McpServerConfig;
    let packageUpdate = transaction?.packageRevision && { id: normalizedId, revision: transaction.packageRevision };
    let requiresTrust = false;
    let trust: string | null = null;

    const pending = await this.withConfigLock(async () => {
      const save = async () => {
        let validation = this.governance.validateServer(normalizedConfig);
        if ((!validation.valid && validation.layer === 1 && validation.reasonCode === "mcp-governance-unapproved-server")
          || transaction?.replaceExisting && this.governance.getApproval(normalizedId)?.userConfigFingerprint) {
          validation = this.governance.validateUserConfig(normalizedConfig);
          requiresTrust = validation.valid;
        }
        if (!validation.valid) {
          const message = `[mcp-manager] ${t("be_mcpManager.governanceValidationFailed", { layer: String(validation.layer), reason: validation.reason })}`;
          // Invoke rejections preserve message text, not custom error fields.
          const code = validation.layer === 1 ? validation.reasonCode : undefined;
          throw new Error(code ? `${code}: ${message}` : message);
        }
        const existing = await this.loadConfigForWrite();
        const previous = existing.find((server) => server.id === normalizedId);
        const exists = previous !== undefined;
        if (exists && !transaction?.replaceExisting) {
          throw new Error(`[mcp-manager] ${t("be_mcpManager.serverIdAlreadyExists", { id: normalizedId })}`);
        }
        if (!exists && transaction?.replaceExisting) throw new Error("The previous MCP configuration is missing");
        const importing = transaction?.keepIsolation === "import";
        if (importing) {
          if (previous?.transport !== "stdio" || normalizedConfig.transport !== "stdio") {
            throw new Error("mcp-trust-stale: Server changed during import");
          }
          normalizedConfig = withIsolationChoice(normalizedConfig, previous.sandboxEnabled);
        } else if (transaction?.keepIsolation && previous) {
          const selection = usesWindowsMcpSelection(this.configPath) ? await readMcpSelection(this.configPath) : undefined;
          const recorded = selection !== undefined && Object.hasOwn(selection.packages, normalizedId)
            && selectedMcpPackageMatchesLaunch(selection, previous);
          const keepsOff = transaction.keepIsolation === "both" && recorded;
          normalizedConfig = withIsolationChoice(normalizedConfig, previous.sandboxEnabled || keepsOff ? previous.sandboxEnabled : undefined);
          if (packageUpdate) {
            const { revision } = packageUpdate;
            packageUpdate = { id: normalizedId, revision: { ...revision, launchFingerprint: mcpPackageLaunchFingerprint(normalizedConfig, revision) } };
          }
        }
        // Off is given to one reviewed program, in Settings only.
        if (!importing && requiresTrust && transaction?.approve && normalizedConfig.sandboxEnabled !== false && this.governance.leavesInstallsToUser()) {
          const shown = transaction.approve(normalizedConfig);
          trust = userServerFingerprint(normalizedConfig);
          if (shown.hostStartShown && normalizedConfig.transport === "stdio") trust = trustWithHostStartShown(trust);
        }
        const updated = exists
          ? existing.map((server) => server.id === normalizedId ? normalizedConfig : server)
          : [...existing, normalizedConfig];
        return this.commitServerMutation(updated, new Map([
          [serverApiKeySecretId(normalizedId), normalizedConfig.apiKey === undefined ? null : validatedApiKey(normalizedConfig.apiKey)],
          [userServerTrustSecretId(normalizedId), trust],
        ]), transaction?.afterSave, importing ? { id: normalizedId, revision: null } : packageUpdate);
      };
      try {
        await this.withConfigFileLock(save);
      } catch (error) {
        if (!packageUpdate || !usesWindowsMcpSelection(this.configPath)) throw error;
        const expected = JSON.parse(JSON.stringify(packageUpdate.revision)) as McpPackageRevision;
        const matches = (selection: McpSelection | undefined) => {
          const selected = selection?.packages[normalizedId];
          return selected !== undefined && isDeepStrictEqual(JSON.parse(JSON.stringify(selected)), expected);
        };
        const committed = error instanceof FileLockReleaseError && matches(error.result);
        const current = await readMcpSelection(this.configPath, normalizedConfig).catch(() => undefined);
        if (!committed && !matches(current)) throw error;
        log.warn({ err: error }, "MCP package selected before its configuration coordination failed");
        return { connected: false, warning: errorMessage(error) };
      }
      return undefined;
    });
    if (pending) return pending;
    try {
      if (trust === null && (requiresTrust || normalizedConfig.sandboxEnabled !== undefined)) {
        if (transaction?.replaceExisting) await this.killSwitch(normalizedId);
        return { connected: false, requiresTrust: true };
      }
      this.admitConfigEffect();
      await this.connectServer(normalizedConfig, { force: transaction?.replaceExisting, requested: transaction?.requested });
      return { connected: true };
    } catch (err) {
      if (normalizedConfig.transport === "http" && normalizedConfig.auth === "oauth") {
        const session = this.oauthSessions.get(normalizedId)?.session;
        return { connected: false, errorCode: session?.getBlockedCode() ?? oauthErrorCode(err, session?.getStatus()) };
      }
      const warning = errorMessage(err);
      log.warn(`Connection after server add failed (${normalizedId}): %s`, err);
      return { connected: false, warning };
    }
  }

  private isBundledCredentialServer(serverId: string, packageRef: BundledPackageRef, serverName: string): boolean {
    const owner = this.bundledCredentialRefForConfigId(serverId);
    return owner?.packageRef.kind === packageRef.kind && owner.packageRef.name === packageRef.name && owner.server === serverName;
  }

  async setBundledApiKey(packageRef: BundledPackageRef, serverName: string, value: string): Promise<{ connected: boolean; warning?: string }> {
    const source = await this.withBundledCredentialLock(bundledConfigId(packageRef, serverName), async () => {
      this.assertConfigRecoverable();
      const source = this.bundledCredentialSources.get(packageRef.kind);
      if (!source) throw new Error("bundled MCP credential source is unavailable");
      const declarations = source.list().filter((entry) => entry.packageName === packageRef.name && entry.serverName === serverName);
      const declaration = declarations[0];
      if (declarations.length !== 1 || !declaration || declaration.auth !== "api-key"
        || (declaration.transport === "stdio" && !declaration.apiKeyEnv)
        || (declaration.transport === "http" && !declaration.apiKeyHeader)) {
        throw new Error("bundled MCP server has no valid credential declaration");
      }
      if (!this.bundledSecrets) throw new Error("bundled MCP credential store is unavailable");
      const secret = validatedApiKey(value);
      this.admitConfigEffect();
      await this.bundledSecrets.setSecret(bundledCredentialKey(packageRef, serverName),
        packageRef.kind !== "plugin" ? boundBundledCredential(bundledCredentialDeclaration(declaration, declaration.credentialDefinition), secret) : secret);
      return source;
    });
    try {
      if (process.platform !== "win32" && packageRef.kind !== "local-agent-plugin") {
        for (const serverId of this.bundledOwners.keys()) {
          if (this.activeBundledServerIds.has(serverId) && this.isBundledCredentialServer(serverId, packageRef, serverName)) {
            await this.disconnectBundledServer(serverId);
          }
        }
      }
      await this.reconnectBundled(source, packageRef, serverName);
    } catch (error) { return { connected: false, warning: scrubSecrets(errorMessage(error)) }; }
    const connected = [...this.bundledOwners.keys()].some((serverId) => this.activeBundledServerIds.has(serverId) && this.isBundledCredentialServer(serverId, packageRef, serverName));
    return connected ? { connected: true } : { connected: false, warning: "server did not connect" };
  }

  /** Drop obsolete declaration values during preparation and restore them on rollback. */
  async stageBundledCredentialDrop(packageRef: BundledPackageRef, serverName: string, expectedDeclaration?: string): Promise<() => Promise<void>> {
    const secrets = this.bundledSecrets;
    if (!secrets) throw new Error("bundled MCP credential store is unavailable");
    const key = bundledCredentialKey(packageRef, serverName);
    const previous = await secrets.getSecret(key);
    if (previous === null) return async () => undefined;
    if (expectedDeclaration && readBoundBundledCredential(previous)?.declaration === expectedDeclaration) return async () => undefined;
    this.admitConfigEffect();
    await secrets.deleteSecret(key);
    return async () => {
      this.admitConfigEffect();
      await secrets.setSecret(key, previous);
    };
  }

  async setApiKey(serverId: string, apiKey: string): Promise<{ connected: boolean; warning?: string }> {
    const id = serverId.trim();
    if (!id) {
      throw new Error(`[mcp-manager] ${t("be_mcpManager.serverIdBlank")}`);
    }
    if (this.bundledOwners.has(id) || id.startsWith("bundled:")) {
      throw new Error("bundled MCP credentials require setBundledApiKey");
    }

    const trimmedKey = validatedApiKey(apiKey);

    let updatedConfig: McpServerConfig | undefined;
    let requiresTrust = false;

    // Validate under the file lock before persisting any config change.
    await this.withConfigLock(async () => {
      await this.withConfigFileLock(async () => {
        const existing = await this.loadConfigForWrite();
        const idx = existing.findIndex((server) => server.id === id);
        if (idx === -1) {
          throw new Error(`[mcp-manager] ${t("be_mcpManager.serverIdNotFound", { id })}`);
        }
        const current = existing[idx];
        if (current.auth !== "api-key") {
          throw new Error(`[mcp-manager] ${t("be_mcpManager.serverNotApiKey", { id })}`);
        }
        const candidate = { ...current, apiKey: trimmedKey } as McpServerConfig;
        let validation = this.governance.validateServer(candidate);
        if (!validation.valid && validation.reasonCode === "mcp-governance-unapproved-server") {
          validation = this.governance.validateUserConfig(candidate);
          requiresTrust = validation.valid && mcpTrustValue(await this.readUserServerTrust(candidate)) !== userServerFingerprint(candidate);
        }
        if (!validation.valid) {
          throw new Error(
            `[mcp-manager] ${t("be_mcpManager.governanceValidationFailed", { layer: String(validation.layer), reason: validation.reason })}`,
          );
        }
        const updated = [...existing];
        updated[idx] = candidate;
        const audit = { sessionId: permissionLogId("mcp-manager"), serverId: permissionLogId(id, "token") };
        try {
          await this.commitServerMutation(updated, new Map([[serverApiKeySecretId(id), trimmedKey]]));
        } catch (error) {
          logPermissionEvent("mcp_api_key_write_failed", audit, "warn");
          throw error;
        }
        this.retireOAuth(id);
        logPermissionEvent("mcp_api_key_set", audit);
        updatedConfig = candidate;
      });
    });

    if (!updatedConfig) throw new Error("MCP server is missing");
    this.forgetUnconfinedStart(id);
    try {
      if (updatedConfig.sandboxEnabled === false || requiresTrust) {
        await this.killSwitch(id);
        return { connected: false, warning: requiresTrust ? "mcp-trust-required" : "mcp-owner-required" };
      }
      await this.connectServer(updatedConfig, { force: true, requested: true });
      return { connected: true };
    } catch (err) {
      const rawMsg = errorMessage(err);
      const warning = scrubSecrets(rawMsg);
      log.warn(`Connection after API key set failed (${id}): %s`, warning);
      return { connected: false, warning };
    }
  }

  async clearApiKey(serverId: string): Promise<void> {
    await this.withConfigLock(async () => {
      await this.withConfigFileLock(async () => {
        const existing = await this.loadConfigForWrite();
        const config = existing.find((server) => server.id === serverId);
        if (config?.auth !== "api-key") throw new Error("mcp-api-key-not-configured: Server does not use API key authentication");
        logPermissionEvent("mcp_api_key_clear_requested", { serverId: permissionLogId(serverId, "token") });
        await this.commitServerMutation(existing, new Map([[serverApiKeySecretId(serverId), null]]));
      });
    });
    await this.killSwitch(serverId);
  }

  async clearBundledApiKey(packageRef: BundledPackageRef, serverName: string): Promise<void> {
    await this.withBundledCredentialLock(bundledConfigId(packageRef, serverName), async () => {
      this.assertConfigRecoverable();
      const source = this.bundledCredentialSources.get(packageRef.kind);
      const declarations = source?.list().filter((entry) => entry.packageName === packageRef.name && entry.serverName === serverName);
      const declaration = declarations?.[0];
      if (declarations?.length !== 1 || declaration?.auth !== "api-key") throw new Error("Bundled server has no API key declaration");
      if (!this.bundledSecrets) throw new Error("MCP credential changes require encrypted storage");
      const key = bundledCredentialKey(packageRef, serverName);
      const previous = await this.bundledSecrets.getSecret(key);
      logPermissionEvent("mcp_api_key_clear_requested", { serverId: permissionLogId(bundledConfigId(packageRef, serverName), "token") });
      this.admitConfigEffect();
      try { await this.bundledSecrets.deleteSecret(key); }
      catch (error) {
        if (error instanceof WindowsAveHomeDaclRefusedError) throw error;
        try {
          this.admitConfigEffect();
          if (previous === null) await this.bundledSecrets.deleteSecret(key);
          else await this.bundledSecrets.setSecret(key, previous, { requireEncrypted: true });
        } catch (recoveryError) {
          this.configRecoveryBlocked = true;
          throw new McpConfigRecoveryError(new AggregateError([error, recoveryError], "MCP credential recovery failed"));
        }
        throw error;
      }
    });
    const active = [...this.activeBundledServerIds].filter(id => this.isBundledCredentialServer(id, packageRef, serverName));
    await Promise.all([this.processes.stop(bundledConfigId(packageRef, serverName)), ...active.map(id => this.disconnectBundledServer(id))]);
  }

  /** Remove from the effective list, including legacy-backup entries, and write a new primary if needed. */
  /** Resolves to the removed server's isolation choice; Off only while its definition is the `recorded` one. */
  /** `ended`: the person ends this server, so it stays closed even when that cannot be saved. Without it a removal is a step of an update. */
  async removeConfig(serverId: string, recorded?: McpServerConfig, { ended = false } = {}): Promise<boolean | undefined> {
    this.assertConfigRecoverable();
    const previousRetirement = this.oauthRetirements.get(serverId) ?? 0;
    const retirement = previousRetirement + 1;
    // Retire pending publication immediately. A local process must exit before its definition disappears.
    this.oauthRetirements.set(serverId, retirement);
    let committed = false;
    let isolation: boolean | undefined;
    const predecessor = this.clients.get(serverId);
    const retiring = this.processes.stop(serverId);
    const assertNotReplaced = () => {
      this.processes.assertEmpty(serverId);
      const current = this.clients.get(serverId);
      if (current && current !== predecessor) {
        throw new Error("mcp-trust-stale: Server changed during removal");
      }
    };
    const commitRemoval = () => this.withConfigLock(async () => {
      assertNotReplaced();
      let removedKey: string | undefined;
      const remove = async () => {
        const existing = await this.loadConfigForWrite();
        const removedConfig = existing.find((config) => config.id === serverId);
        isolation = removedConfig && removedIsolationChoice(removedConfig, recorded);
        const removedTrust = removedConfig ? await this.readUserServerTrust(removedConfig) : null;
        // Resolve credentials before rewriting config; invalid OAuth endpoints have no stored key.
        removedKey = removedConfig?.transport === "http" && removedConfig.auth === "oauth"
          ? tryMcpOAuthCredentialKey(removedConfig) : undefined;
        const updated = existing.filter((s) => s.id !== serverId);
        if (updated.length === existing.length) {
          return;
        }
        const selection = usesWindowsMcpSelection(this.configPath) ? await readMcpSelection(this.configPath) : undefined;
        const committedSelection = await this.commitServerMutation(updated, new Map([
          [serverApiKeySecretId(serverId), null], [userServerTrustSecretId(serverId), null],
        ]), undefined, undefined, assertNotReplaced);
        if (removedConfig) {
          this.removedUserServer = { config: removedConfig, trust: removedTrust, packageRevision: selection?.packages[serverId] };
        }
        return committedSelection;
      };
      try {
        await this.withConfigFileLock(remove);
      } catch (error) {
        if (!usesWindowsMcpSelection(this.configPath) || !(error instanceof FileLockReleaseError)) throw error;
        const selection: McpSelection | undefined = error.result;
        if (!selection || Object.hasOwn(selection.packages, serverId)
          || Object.hasOwn(selection.credentials, serverApiKeySecretId(serverId))
          || Object.hasOwn(selection.credentials, userServerTrustSecretId(serverId))) throw error;
        log.warn({ err: error }, "MCP removal committed before its configuration lock could be released");
      }
      committed = true;
      this.forgetUnconfinedStart(serverId);
      this.retireOAuth(serverId);
      this.governance.unregisterRuntimeApproval(serverId);
      const session = this.oauthSessions.get(serverId)?.session;
      session?.dispose();
      this.oauthSessions.delete(serverId);
      const client = this.clients.get(serverId);
      if (client) {
        if (!client.isStdio) await client.disconnect();
        if (this.clients.get(serverId) === client) this.clients.delete(serverId);
      }
      this.toolRegistry.unregisterByMcp(serverId);
      this.onServerDisconnected?.(serverId);
      const retireCredentials = async () => {
        if (usesWindowsMcpSelection(this.configPath)) {
          if (session && session.credentialKey === removedKey) await session.clear();
          await this.queueOAuthIndexUpdate(serverId, undefined, removedKey);
          return;
        }
        if (session) await session.clear();
        else if (removedKey) {
          const key = removedKey;
          await runMcpAdmittedTurn(() => this.oauthPresentation?.secrets.deleteSecret(key), this.admitConfigEffect);
        }
        await this.queueOAuthIndexUpdate(serverId, undefined);
      };
      if (usesWindowsMcpSelection(this.configPath)) {
        await retireCredentials().catch((error: unknown) => log.warn({ err: error }, "MCP authorization retirement is pending"));
      } else await retireCredentials();
    });
    return retiring.then(commitRemoval).then(() => isolation).catch(async (error: unknown) => {
      // A remote connection closes even when its removal cannot be saved. Its sign-in stays, so it can be connected again.
      if (ended && !committed && predecessor && !predecessor.isStdio && this.clients.get(serverId) === predecessor) {
        this.clients.delete(serverId);
        this.toolRegistry.unregisterByMcp(serverId);
        this.onServerDisconnected?.(serverId);
        await predecessor.disconnect().catch((cause: unknown) => log.warn({ err: cause }, "MCP connection did not close cleanly"));
        error = new EndedNotSavedError(error, errorMessage(error));
      }
      // Left as it is for an ended server, it also turns away a connection that is still being made.
      if (!ended && !committed && this.oauthRetirements.get(serverId) === retirement) {
        if (previousRetirement === 0) this.oauthRetirements.delete(serverId);
        else this.oauthRetirements.set(serverId, previousRetirement);
      }
      throw error;
    });
  }

  private persistedConfigs(configs: McpServerConfig[]): Array<Omit<McpServerConfig, "apiKey">> {
    return configs.map(({ apiKey: _apiKey, ...config }) => {
      if (config.transport === "stdio" && process.platform === "win32") delete config.marketplacePayloadRoot;
      return config;
    });
  }

  private serializedConfigs(configs: McpServerConfig[]): string {
    return JSON.stringify({ servers: this.persistedConfigs(configs) }, null, 2);
  }

  /** Shared atomic writes provide exclusive staging, fsync and Windows transient-lock retries. */
  private saveConfigs(configs: McpServerConfig[], validate?: () => void): Promise<void> {
    return this.writeConfigDocument(this.serializedConfigs(configs), validate);
  }

  private writeConfigDocument(body: string, validate?: () => void): Promise<void> {
    // Selection validation runs after fsync, in the same synchronous turn as each rename attempt.
    return writeAuthorityFileAtomicAtPath(this.configPath, body, validate && { validate, publish() {} });
  }

  private toConfigDto(config: McpServerConfig): McpServerConfigDto {
    // Keep credentials, headers, args and environment write-only across IPC.
        // Filesystem authority paths are host-derived and never accepted from renderer input.
    const { apiKey: _apiKey, headers: _headers, env: _env, args: _args, ...rest } =
      config;
    const { sandboxRoot: _sandboxRoot, cwd: _cwd, pluginDataDir: _pluginDataDir, bundledPayloadRoot: _bundledPayloadRoot,
      marketplacePayloadRoot: _marketplacePayloadRoot, ...safe } =
      rest as Record<string, unknown>;
    return safe as McpServerConfigDto;
  }

  async callTool(serverId: string, toolName: string, args: Record<string, unknown>): Promise<McpToolCallOutput> {
    const client = this.clients.get(serverId);
    if (!client) {
      throw new Error(`[mcp-manager] ${t("be_mcpManager.serverDoesNotExist", { serverId })}`);
    }
    return this.withBundledLease(serverId, client, () => client.callTool(toolName, args));
  }

  /** Hold the exact bundled-generation lease across prompt reads. */
  async getPrompt(
    serverId: string,
    name: string,
    args: Record<string, string>,
  ): Promise<{
    description?: string;
    blocks: Array<{ role: string; type: string; text?: string }>;
    droppedBlocks: number;
  }> {
    const client = this.clients.get(serverId);
    if (!client) {
      throw new Error(`[mcp-manager] ${t("be_mcpManager.serverDoesNotExist", { serverId })}`);
    }
    return this.withBundledLease(serverId, client, () => client.getPrompt(name, args));
  }

  /** List connected resource catalogs; clients remain the sole authority for declared-URI reads. */
  listDeclaredResources(): Array<{ serverId: string; resources: readonly McpResourceSummary[] }> {
    return this.listServers()
      .filter((server) => server.status === "connected" && (server.resources?.length ?? 0) > 0)
      .map((server) => ({ serverId: server.id, resources: server.resources ?? [] }));
  }

  /** Templates have uriTemplate identities and remain separate from concrete resource catalogs. */
  listDeclaredResourceTemplates(): Array<{
    serverId: string;
    templates: readonly McpResourceTemplateSummary[];
  }> {
    return this.listServers()
      .filter((server) =>
        server.status === "connected" && (server.resourceTemplates?.length ?? 0) > 0)
      .map((server) => ({ serverId: server.id, templates: server.resourceTemplates ?? [] }));
  }

  /** Declared core-resource reads hold a generation lease and remain distinct from Apps ui reads. */
  async readDeclaredResource(serverId: string, uri: string): Promise<{
    blocks: Array<{ uri?: string; mimeType?: string; text?: string; omittedKind?: string }>;
    droppedBlocks: number;
    truncated: boolean;
  }> {
    const client = this.clients.get(serverId);
    if (!client) {
      throw new Error(`[mcp-manager] ${t("be_mcpManager.serverDoesNotExist", { serverId })}`);
    }
    return this.withBundledLease(serverId, client, () => client.readDeclaredResource(uri));
  }

  /** Match listed templates and expand values in the host; concrete-resource reads use a different gate. */
  async readDeclaredResourceTemplate(
    serverId: string,
    uriTemplate: string,
    values: ReadonlyMap<string, string>,
  ): Promise<{
    blocks: Array<{ uri?: string; mimeType?: string; text?: string; omittedKind?: string }>;
    droppedBlocks: number;
    truncated: boolean;
    uri: string;
  }> {
    const client = this.clients.get(serverId);
    if (!client) {
      throw new Error(`[mcp-manager] ${t("be_mcpManager.serverDoesNotExist", { serverId })}`);
    }
    return this.withBundledLease(
      serverId,
      client,
      () => client.readDeclaredResourceTemplate(uriTemplate, values),
    );
  }

  get connectedCount(): number {
    let count = 0;
    for (const client of this.clients.values()) {
      if (client.getState().status === "connected") count++;
    }
    return count;
  }

  private bindBundledTool(tool: Tool, owner: PluginMcpOwner, client: McpClient): Tool {
    const execute = tool.execute.bind(tool);
    const bound = Object.freeze({
      ...tool,
      ...(owner.localExecution ? { availableInWorkspace: owner.localExecution.isCurrent } : {
        pluginGeneration: Object.freeze({ pluginId: owner.pluginId, generationId: owner.activationId }),
      }),
      execute: (...args: Parameters<Tool["execute"]>) => this.withBundledOwnerLease(client, owner, () => execute(...args), args[1]?.cwd),
    });
    this.bundledBaseTools.set(bound, tool);
    return bound;
  }

  private withBundledLease<T>(serverId: string, client: McpClient, operation: () => Promise<T>): Promise<T> {
    const owner = this.bundledOwners.get(serverId);
    return owner ? this.withBundledOwnerLease(client, owner, operation) : operation();
  }

  private async withBundledOwnerLease<T>(client: McpClient, owner: PluginMcpOwner, operation: () => Promise<T>, workspace?: string): Promise<T> {
    if (owner.localExecution) await owner.localExecution.refreshPolicy();
    if (owner.localExecution && !owner.localExecution.isCurrent(workspace)) throw new Error("Local MCP source is unavailable in this workspace");
    // An in-place reconnect keeps the activation but replaces the client. Pin the exact
    // client before awaiting the activation lease so retirement covers that interval.
    let clientLease: { count: number; onDrain?: () => Promise<void> } | undefined;
    if (owner.localExecution || process.platform === "win32") {
      if (this.retiredBundledClients.has(client)) throw new Error("MCP connection retired");
      clientLease = this.bundledClientLeases.get(client) ?? { count: 0 };
      clientLease.count += 1;
      this.bundledClientLeases.set(client, clientLease);
    }
    let ownerLease: { switchedOff?: AbortSignal; release(): void } | undefined;
    try {
      ownerLease = await this.acquireOwnerLease(owner);
      if (owner.localExecution && !owner.localExecution.isCurrent(workspace)) throw new Error("Local MCP source is unavailable in this workspace");
      owner.localExecution?.assertStart();
      return await runSwitchableCall(ownerLease.switchedOff, operation);
    } finally {
      ownerLease?.release();
      if (clientLease && --clientLease.count === 0) {
        this.bundledClientLeases.delete(client);
        void clientLease.onDrain?.();
      }
    }
  }
}
