import { MODEL_CALL_FUNCTION_IDS } from "../../../engine/telemetry/model-call-ids.js";
import { logPermissionEvent, permissionLogId } from "../../../lib/permission-log.js";
import { serverRedirectHeadersAllowed } from "../../../permissions/reviewer/risk-classifier.js";
import { PluginDeviceAuth } from "../../../main/plugin-device-auth.js";
import { requireDesktopHost, type BootHost } from "../../host-runtime.js";
/** Resolve runtime bindings lazily; effect-wrapper order and the single HTTP-verb read are security invariants. */
import { registerWorkerOutputFlow, workerOutputFlowOf } from "../../../permissions/worker-flow.js";

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { normalizeAllowedHosts, urlHostMatchesAllowList } from "../../../main/host-allow-list.js";
import type { AuthRedirectCatchers } from "../../../main/auth-redirect-catcher.js";
import { resolveMappedDriveRoot } from "../../../main/host-api/mapped-drive-root.js";
import type {
  AlertInput,
  AlertResult,
  AttachFloatingPanelRequest,
  AudioCaptureRequest,
  PluginWorkerExitInfo,
} from "../../../plugins/public-contract.js";
import { FloatingDockError } from "../../../main/floating-dock.js";
import { onLocaleChange } from "../../../i18n/index.js";
import { CREDENTIAL_HEADERS, evaluateHostFetch, runHostFetchHops, type HostFetchDenyReason, type HostFetchTransport } from "../../../main/host-fetch-guard.js";
import type { PluginRuntime } from "../../../plugins/runtime.js";
import { instrumentEffectsByPath } from "../../../permissions/hostapi-effect-recorder.js";
import { enforceMutatingEffects, gateMutatingEffect, snapshotEffectArguments, assertSnapshotableRequestBody, currentEffectGateContext } from "../../../permissions/effect-enforcement.js";
import { isRemoteControllerBoundToSession, refreshRemoteControllerBoundToSession } from "../../../shared/chat-origin.js";
import { recordEffect } from "../../../permissions/effect-ledger.js";
import { methodEffect } from "../../../permissions/effect-kind.js";
import type { PluginRegistryTrust } from "../../../plugins/types.js";
import type { PluginHostApiIncarnation } from "../../../plugins/runtime/index.js";
import {
  createPluginStorage,
  createPluginStorageAuditSink,
  type PluginStorageAuditLog,
} from "../../../plugins/storage.js";
import { resolvePluginStoragePath } from "../../../plugins/plugin-storage-containment.js";
import { publishWorkerOutput } from "../../../plugins/worker-output.js";
import { resolvePluginHostStorageDir } from "../../../plugins/plugin-storage-layout.js";
import {
  isPluginInstallLockHeld,
  withPluginInstallLock,
} from "../../../plugins/install-lifecycle.js";
import { probePrivateHost } from "../../../plugins/private-host-probe.js";
import { shouldBlockPluginSecretRead } from "../../../plugins/secret-shape.js";
import { isLocalExtensionPrincipal } from "../../../shared/local-extension-principal.js";
import {
  CAPABILITY_EXTERNAL_AUTH_CONSUMER,
  CAPABILITY_RAW_API_KEY,
} from "../../../plugins/capabilities.js";
import { appVersionSatisfiesMin } from "../../../shared/semver-compare.js";
import { manifestDocumentSha256 } from "../../../plugins/runtime/manifest-validation.js";
import {
  backgroundEffectSubject,
  declaredBackgroundEffects,
  withinBackgroundScope,
  type PluginBackgroundEffectApprovals,
} from "../../../plugins/plugin-background-effects.js";
import { canonicalJSON } from "../../../plugins/secret-access/canonical-json.js";
import { effectivePluginConfig } from "../../../plugins/effective-config.js";
import { shouldRestartAfterPluginConfigWrite } from "../../../plugins/config-restart-policy.js";
import { KeyedMutex } from "../../../marketplace/app/keyed-mutex.js";
import {
  emitPluginConfigChange,
  subscribePluginConfigChange,
} from "../../../plugins/config-change-bus.js";
import type {
  AuthPartitionCookie,
  ConversationTriggerSpec,
  OpenAuthWindowBaseOptions,
  HostFetchInit,
  PluginHostApi,
  PluginManifest,
} from "../../../plugins/types.js";
import type { SettingsService } from "../../../data/settings-store.js";
import type { RoutinesStore } from "../../../main/routines-store.js";
import { t } from "../../../i18n/index.js";
import { createLogger } from "../../../lib/logger.js";
import type { HostSecretGrantEvidence } from "../../../plugins/secret-access/grants.js";
import { runSecretGate } from "../../../plugins/secret-access/secret-gate.js";
import { CredentialLeaseRegistry, CredentialLeaseError, type CredentialScheme } from "../../../plugins/secret-access/credential-lease-registry.js";
import { LeaseDenialAudit } from "../../../plugins/secret-access/lease-denial-audit.js";
import { HostApiBoundaryError, validateWireAuth } from "../../../plugins/isolation/host-api-wire.js";
import type { GrantEvidenceReader } from "./grant-evidence.js";
import {
  resolveApiKey as resolveApiKeyImpl,
  apiKeyIdentities,
  normalizeVendor,
  type CredentialIssuanceStage,
  type ResolveApiKeyPurpose,
  type ResolveApiKeyVendor,
} from "../../../main/host-api/resolve-api-key.js";
import { spawnWorker, withWorkerCommand, WorkerNotLaunchableError } from "../../../permissions/worker-spawn.js";
import { extensionStartIdentity, pluginStartLabel, refuseWorkerOfUnconfinedPlugin, runExtensionStart, turnExtensionStartSession, workerStartKey } from "../../../permissions/extension-start-consent.js";
import { probeExtensionStart } from "../../../permissions/os-sandbox.js";
import { liveMxcPluginChildHolder } from "../../../permissions/mxc-holder-lifetime.js";
import { isMxcExtensionBackendSelected } from "../../../sandbox/wrap-bundled-command.js";
import { declaredHostDirectoryFloorPierces } from "../../../plugins/sandbox-authority.js";
import { routeExternalUrl } from "./external-url.js";
import {
  deriveOverlaySummaryForDisplay,
  evaluateTriggerSpec,
  formatPluginPendingPrompt,
  triggerConversationDedupe,
  triggerConversationRateLimiter,
  triggerDenyAuditThrottle,
} from "./trigger-gate.js";
import {
  getDeclaredSuggestionSources,
} from "../../../plugins/runtime/manifest-validation.js";
import { suggestionLedger } from "../../../alerts/suggestion-ledger.js";
import { SUGGESTIONS_SESSION_ID } from "../../../shared/suggestions-session.js";
import type { AlertsService } from "../../../alerts/service.js";
import type { LateBindingRefs } from "../plugin-runtime.js";
import { errorMessage } from "../../../shared/error-message.js";
import { raceWithAbort } from "../../../shared/abortable-deadline.js";
import { resolvePluginDisplayName } from "../../../shared/plugin-provenance.js";
import { getActivePluginSurfacePermissionScope } from "../../plugin-surface-permissions.js";

const log = createLogger("ave");
const triggerDelivery = new KeyedMutex();

function assertActiveHostApi(
  pluginId: string,
  incarnation: PluginHostApiIncarnation,
  memberPath: string,
): void {
  if (incarnation.isActive()) return;
  throw new Error(
    `[plugin:${pluginId}] ${memberPath}: plugin instance is no longer active`,
  );
}

type ConfigPersistenceApi = Omit<PluginHostApi, "config"> & {
  config: Omit<PluginHostApi["config"], "set"> & {
    set<T>(key: string, value: T): Promise<boolean>;
  };
};

/** Revoke every callable surface of an obsolete HostApi incarnation. */
function enforceActiveHostApi(
  pluginId: string,
  incarnation: PluginHostApiIncarnation,
  hostApi: ConfigPersistenceApi,
  afterConfigWrite: (key: string, nestedLifecycleMutation: boolean) => Promise<void>,
): PluginHostApi {
  const proxies = new WeakMap<object, object>();
  const wrap = (target: object, path: string): object => {
    const existing = proxies.get(target);
    if (existing) return existing;
    const proxy = new Proxy(target, {
      get(currentTarget, property, receiver) {
        const value = Reflect.get(currentTarget, property, receiver) as unknown;
        const memberPath = `${path}.${String(property)}`;
        if (typeof value === "function") {
          return (...args: unknown[]) => {
            if (memberPath === "hostApi.config.set") {
              // Track permission and persistence together. The reload may itself drain this incarnation.
              const persist = () => {
                assertActiveHostApi(pluginId, incarnation, memberPath);
                return Reflect.apply(value, currentTarget, args) as Promise<boolean>;
              };
              const write = incarnation.runConfigWrite?.(persist) ?? incarnation.trackOperation(persist());
              const operation = write.then((nested) => afterConfigWrite(args[0] as string, nested));
              // Leave unhandled reentrant failures visible to their lifecycle lock owner.
              void Promise.prototype.then.call(operation, undefined, () => undefined);
              return operation;
            }
            assertActiveHostApi(pluginId, incarnation, memberPath);
            const result = Reflect.apply(value, currentTarget, args) as unknown;
            if (
              result !== null
              && typeof result === "object"
              && typeof (result as PromiseLike<unknown>).then === "function"
            ) {
              return incarnation.trackOperation(Promise.resolve(result));
            }
            return result;
          };
        }
        if (value !== null && typeof value === "object") {
          return wrap(value, memberPath);
        }
        return value;
      },
    });
    proxies.set(target, proxy);
    return proxy;
  };
  return wrap(hostApi, "hostApi") as PluginHostApi;
}

export interface CreateHostApiFactoryDeps {
  host: BootHost;
  /** Getter for the mutable `pluginRuntime` binding (assigned after this factory is built). */
  getPluginRuntime: () => PluginRuntime;
  lateBinding: LateBindingRefs;
  getRegistryEntry: (
    pluginId: string,
  ) => PluginRegistryTrust | undefined;
  /** Re-read the registry into `getRegistryEntry` when the file changed since the last read. */
  refreshRegistryEntryCacheIfChanged: () => Promise<void>;
  settingsService: SettingsService;
  leaseDenialAudit?: LeaseDenialAudit;
  _onCredentialIssuanceStageForTest?: (stage: CredentialIssuanceStage) => Promise<void> | void;
  /** Reuse runtime audit transport so host and webview storage refusals share one record shape. */
  pluginRuntimeAuditLog: PluginStorageAuditLog;
  networkFetch: HostFetchTransport;
  /** Share redirect catchers across plugins within one runtime; isolate registries between hosts. */
  authRedirectCatchers: AuthRedirectCatchers;
  approvalGate: import("../../../permissions/approval-gate.js").ApprovalGate;
  permissionManager?: import("../../../permissions/permission-manager.js").PermissionManager;
  routinesStore: RoutinesStore;
  /** Resolve Work Board storage late; absence at plugin start is a boot-order error. */
  /** Minimal hosts may omit alerts; raiseAlert then fails loudly. */
  getAlertsService: () => AlertsService | undefined;
  /** Create and promote the Suggestions conversation before staging its card. */
  stageInSuggestionsSession: () => Promise<void>;
  /** Host-secret evidence contract: marketplace design, host-secret grant conditions. */
  grantEvidence: GrantEvidenceReader;
  /** Absent approvals deny every standalone effect. */
  backgroundEffectApprovals?: Pick<PluginBackgroundEffectApprovals, "allows" | "bindSubject" | "followInstall">;
}

/** Invoked once per plugin during startAll. */
export function createHostApiFactory(
  deps: CreateHostApiFactoryDeps,
): (
  pluginId: string,
  manifest: PluginManifest,
  pluginDataDir: string,
  incarnation: PluginHostApiIncarnation,
  installPluginId: string | null,
  candidateRegistryEntry?: Readonly<
    PluginRegistryTrust
  >,
) => PluginHostApi {
  const {
    getPluginRuntime,
    lateBinding,
    getRegistryEntry,
    refreshRegistryEntryCacheIfChanged,
    settingsService,
    pluginRuntimeAuditLog,
    networkFetch,
    authRedirectCatchers,
    approvalGate,
    permissionManager,
    routinesStore,
    getAlertsService,
    stageInSuggestionsSession,
    grantEvidence,
  } = deps;
  const credentialRegistry = new CredentialLeaseRegistry(
    settingsService,
    (pluginId) => permissionManager?.getPluginRevokeEpoch(pluginId) ?? 0,
  );
  const leaseDenialAudit = deps.leaseDenialAudit ?? new LeaseDenialAudit();

  return (
    pluginId: string,
    manifest: PluginManifest,
    pluginDataDir: string,
    incarnation: PluginHostApiIncarnation,
    installPluginId: string | null,
    candidateRegistryEntry?: Readonly<
      PluginRegistryTrust
    >,
  ): PluginHostApi => {
    // Resolve the runtime once per plugin incarnation, after assignment.
    const pluginRuntime = getPluginRuntime();
    const local = isLocalExtensionPrincipal(pluginId);
    if (installPluginId === undefined) {
      throw new Error(`HostApi install provenance missing: ${pluginId}`);
    }
    // Refresh registry evidence; candidates may use only the same install’s origin, never another source’s.
    const readRegistryEvidence = async (): Promise<{ entry: PluginRegistryTrust | undefined; committed: boolean }> => {
      if (installPluginId === null) return { entry: candidateRegistryEntry, committed: false };
      await refreshRegistryEntryCacheIfChanged();
      const committed = getRegistryEntry(installPluginId);
      if (!candidateRegistryEntry || (committed && recordsCandidate(committed, candidateRegistryEntry))) {
        return { entry: committed, committed: committed !== undefined };
      }
      return { entry: candidateRegistryEntry, committed: false };
    };
    const readRegistryEntry = async (): Promise<PluginRegistryTrust | undefined> => (await readRegistryEvidence()).entry;
    // Verify legacy receipts once per incarnation; updates create a new incarnation.
    let legacyReceiptSha256: string | null | undefined;
    const hostSecretGrantEvidence: HostSecretGrantEvidence = {
      officialPins: (plugin, version) => grantEvidence.officialPins(plugin, version),
      receiptArtifactSha256: async () => {
        if (installPluginId === null) return null;
        if (legacyReceiptSha256 === undefined) legacyReceiptSha256 = await grantEvidence.receiptArtifactSha256(installPluginId);
        return legacyReceiptSha256;
      },
    };
    const hostIncarnation = incarnation;
    // The container check can pass after this plugin was started without a container; its workers then have none to run in.
    const startedPastDeadline = process.platform === "win32" && probeExtensionStart("worker") === "readiness-deadline";
    // Admit host notifications only while this incarnation is live and runtime shutdown has not begun.
    const acceptsHostNotification = (): boolean =>
      hostIncarnation.isActive() && !pluginRuntime.isShuttingDown();
    hostIncarnation.registerDisposer(() => credentialRegistry.endIncarnation(hostIncarnation));
    const hostEffects = hostIncarnation.generationScope;
    const presentationLifetime = new AbortController();
    const pluginWindows = () => requireDesktopHost(deps.host).pluginWindows;
    const sendWindow = async <T,>(
      send: (signal: AbortSignal, admit: () => Promise<void>) => Promise<T>,
      permissionSignal = permissionManager?.getPluginRevokeSignal(pluginId),
      prepare?: () => Promise<void>,
    ): Promise<T> => {
      const context = currentEffectGateContext();
      const controller = context?.permissionContext?.remoteControllerAuthority;
      const signal = AbortSignal.any([
        presentationLifetime.signal,
        ...(context?.abortSignal ? [context.abortSignal] : []),
        ...(permissionSignal ? [permissionSignal] : []),
      ]);
      const admit = async () => {
        if (controller && !await refreshRemoteControllerBoundToSession(controller, context?.sessionId)) {
          throw new Error("remote-controller-revoked");
        }
        signal.throwIfAborted();
        assertActiveHostApi(pluginId, hostIncarnation, "hostApi.presentation");
      };
      await admit();
      signal.throwIfAborted();
      if (!isRemoteControllerBoundToSession(controller, context?.sessionId)) throw new Error("remote-controller-revoked");
      if (prepare) {
        await prepare();
        // Session creation may outlive the grant or plugin generation.
        await admit();
        signal.throwIfAborted();
        if (!isRemoteControllerBoundToSession(controller, context?.sessionId)) throw new Error("remote-controller-revoked");
      }
      return send(signal, admit);
    };
    const registerOwnedDisposer = (dispose: () => void): (() => void) => {
      let disposed = false;
      const disposeOnce = () => {
        if (disposed) return;
        disposed = true;
        dispose();
      };
      hostIncarnation.registerDisposer(disposeOnce);
      hostEffects?.registerDisposer(disposeOnce);
      return disposeOnce;
    };
    registerOwnedDisposer(() => presentationLifetime.abort());
    // Candidate grants activate with their generation; failed candidates cannot mutate incumbent alerts or settings.
    const alertRegistration = getAlertsService()?.prepareRegistration(pluginId, manifest, () => hostIncarnation.isActive());
    if (alertRegistration) {
      const publish = () => {
        void alertRegistration.publish().catch((err: unknown) => {
          log.warn(`[plugin:${pluginId}] alert kind registration failed: ${errorMessage(err)}`);
        });
      };
      registerOwnedDisposer(alertRegistration.unpublish);
      if (hostEffects) {
        hostEffects.stagePublish(publish);
        hostEffects.onSupersede(alertRegistration.unpublish);
      } else if (hostIncarnation.isActive()) {
        publish();
      }
    }
    const requireAlertsService = (member: string): AlertsService => {
      const service = getAlertsService();
      if (!service) throw new Error(`[plugin:${pluginId}] hostApi.${member}: alerts service is not constructed`);
      return service;
    };
    const assertIssuedCapabilityActive = (memberPath: string): void => {
      if (!hostIncarnation.isActive()) {
        throw new Error(
          `[plugin:${pluginId}] ${memberPath}: plugin instance is no longer active`,
        );
      }
    };
    const bindApiKeyResult = (
      result: Awaited<ReturnType<NonNullable<PluginHostApi["resolveApiKey"]>>>,
    ): Awaited<ReturnType<NonNullable<PluginHostApi["resolveApiKey"]>>> => {
      if (!result.ok) return result;
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        await result.release();
      };
      hostIncarnation.registerDisposer(() => { void release(); });
      const bound = {
        ...result,
        release,
      };
      if (result.exposure === "raw") {
        const metadata = result as typeof result & {
          handleId: string;
          onClosed: (listener: (reason: "revoked" | "peer-gone") => void) => () => void;
        };
        Object.defineProperties(bound, {
          handleId: { value: metadata.handleId },
          onClosed: { value: metadata.onClosed },
        });
      }
      return bound;
    };
    const bindWorkerHandle = (
      worker: Awaited<ReturnType<NonNullable<PluginHostApi["spawnWorker"]>>>,
    ): Awaited<ReturnType<NonNullable<PluginHostApi["spawnWorker"]>>> => {
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        worker.stop();
      };
      hostIncarnation.registerDisposer(stop);
      const base = {
        pid: worker.pid,
        stop,
        onStderr: (listener: (chunk: string) => void) => {
          assertIssuedCapabilityActive("hostApi.spawnWorker().onStderr");
          worker.onStderr((chunk) => {
            if (hostIncarnation.isActive()) listener(chunk);
          });
        },
        onExit: (listener: (info: PluginWorkerExitInfo) => void) => {
          assertIssuedCapabilityActive("hostApi.spawnWorker().onExit");
          worker.onExit((info) => {
            if (hostIncarnation.isActive()) listener(info);
          });
        },
      };
      const bound = <T extends object>(handle: T): T => {
        // The relay toward a child paces the worker it actually holds: the wrapper forwards to the host handle's flow.
        const flow = workerOutputFlowOf(worker);
        if (flow) registerWorkerOutputFlow(handle, flow);
        return handle;
      };
      if (worker.control === "output-only-v1") {
        return bound({
          ...base,
          control: worker.control,
          onStdout: (listener) => {
            assertIssuedCapabilityActive("hostApi.spawnWorker().onStdout");
            worker.onStdout((chunk) => {
              if (hostIncarnation.isActive()) listener(chunk);
            });
          },
        });
      }
      if ((worker as { control: unknown }).control !== "stdio-control-v1") {
        throw new Error(`[host-api-factory] spawnWorker returned a handle with control '${String((worker as { control: unknown }).control)}'`);
      }
      // Control traffic is the worker's own channel, admitted with the spawn; an inactive incarnation can neither send nor receive.
      return bound({
        ...base,
        control: worker.control,
        request: (method, params, options) => {
          assertIssuedCapabilityActive("hostApi.spawnWorker().request");
          return worker.request(method, params, options);
        },
        notify: (method, params) => {
          assertIssuedCapabilityActive("hostApi.spawnWorker().notify");
          return worker.notify(method, params);
        },
        onRequest: (handler) => {
          assertIssuedCapabilityActive("hostApi.spawnWorker().onRequest");
          worker.onRequest((method, params, signal) => {
            if (!hostIncarnation.isActive()) {
              throw new Error("the plugin instance that owns this worker is no longer active");
            }
            return handler(method, params, signal);
          });
        },
        onNotification: (listener) => {
          assertIssuedCapabilityActive("hostApi.spawnWorker().onNotification");
          worker.onNotification((method, params) => {
            if (hostIncarnation.isActive()) listener(method, params);
          });
        },
      });
    };
      const pluginStorage = createPluginStorage(
        pluginId,
        resolvePluginHostStorageDir(pluginDataDir),
        deps.host.encryption,
        createPluginStorageAuditSink(pluginId, pluginRuntimeAuditLog),
      );
      // Compare the parsed manifest document digest to the install pin; projections and unparsed manifests cannot match.
      const manifestSha256 = manifestDocumentSha256(manifest);
      const backgroundEffects = declaredBackgroundEffects(manifest);
      // The settings review reads this same subject, so an approval given, replaced or revoked while the plugin runs applies at once.
      const backgroundSubject = async () => {
        const { entry, committed } = await readRegistryEvidence();
        return backgroundEffectSubject(manifest, entry, committed);
      };
      const backgroundApprovals = deps.backgroundEffectApprovals;
      const unbindBackgroundSubject = backgroundApprovals?.bindSubject(pluginId, backgroundSubject);
      if (unbindBackgroundSubject) {
        hostIncarnation.registerDisposer(unbindBackgroundSubject);
        // An update binds before its install commits, so its approval follows the committed stamp once this generation publishes.
        hostEffects?.stagePublish(() => backgroundApprovals?.followInstall(pluginId));
      }
      const standaloneScope = async (methodPath: string, target: string | undefined): Promise<boolean> => {
        if (!withinBackgroundScope(backgroundEffects, methodPath, target)) return false;
        return deps.backgroundEffectApprovals?.allows(await backgroundSubject(), methodPath, target) === true;
      };
      let boundApi: PluginHostApi;
      const credentialPayloadInits = new WeakSet<HostFetchInit>();
      const deviceAuthFetch = (credentialPayload: boolean): typeof fetch => (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.text();
        const hostFetch = boundApi.hostFetch;
        if (!hostFetch) throw new Error("Device authorization requires the host network service");
        const transportInit: HostFetchInit = Object.freeze({
          method: request.method, headers: request.headers, body, signal: request.signal, redirect: "error",
        });
        // Only this host closure can brand the exact immutable request carrying private grant material.
        if (credentialPayload) credentialPayloadInits.add(transportInit);
        return hostFetch(request.url, transportInit);
      }) as typeof fetch;
      const deviceAuth = new PluginDeviceAuth(pluginId, {
        enabled: () => manifest.networkAccess?.deviceCodeAuth === true &&
          manifest.capabilities?.includes(CAPABILITY_EXTERNAL_AUTH_CONSUMER) === true,
        headless: () => currentEffectGateContext()?.headless === true || deps.host.desktop === undefined,
        presentation: deps.host.desktop?.deviceCodePresentation,
        fetch: deviceAuthFetch(false),
        fetchAuthorization: deviceAuthFetch(true),
        canStoreEncrypted: () => settingsService.isSecretStorageEncrypted(),
        getSecret: key => settingsService.getEncryptedSecret(key),
        setSecret: (key, value) => settingsService.setSecret(key, value, { requireEncrypted: true }),
        deleteSecret: key => settingsService.deleteSecret(key),
      });
      registerOwnedDisposer(() => deviceAuth.dispose());
      // Record every HostApi effect from the shared path classification; storage instrumentation is idempotent.
      // Enforce outside the recorder so denied mutations are not recorded as observed; hostFetch gates its own verb.
      const gatedApi = enforceMutatingEffects(
        instrumentEffectsByPath<ConfigPersistenceApi>({
      storage: pluginStorage,
      // Read merged config live so changes from other surfaces are immediately visible.
      // Secret-format keys must use encrypted secret storage, never cleartext pluginConfigs.
      // Config listeners are scoped to the bound plugin id; cross-plugin observation is rejected.
      config: {
        get: <T = unknown>(key: string): T | undefined => {
          // Config precedence is schema defaults, manifest defaults, wildcard metadata, then saved plugin overrides.
          const merged = effectivePluginConfig(manifest,
            local ? {} : pluginRuntime.getWildcardConfigOverride?.() ?? {},
            settingsService.getPluginConfig(pluginId) ?? {},
          );
          return merged[key] as T | undefined;
        },
        set: <T = unknown>(key: string, value: T): Promise<boolean> => {
          const schemaProp = manifest.configSchema?.properties?.[key];
          if (schemaProp?.type === "string" && schemaProp.format === "secret") {
            return Promise.reject(new Error(
              `[plugin:${pluginId}] config.set('${key}'): secret fields must be saved via hostApi.setSecret(), not config.set().`,
            ));
          }
          const holdsInstallLock = isPluginInstallLockHeld(pluginId);
          const nestedLifecycleMutation = holdsInstallLock || hostIncarnation.isLifecycleHookActive();
          // Only a restart nested inside a caller-owned install lock suspends config lock waits.
          const lockWaitSignal = holdsInstallLock ? undefined : pluginRuntime.getPluginConfigLockWaitSignal?.(pluginId);
          if (lockWaitSignal?.aborted) {
            return Promise.reject(lockWaitSignal.reason);
          }
          let acquired = false;
          const persistence = withPluginInstallLock(pluginId, async () => {
            // A cancelled waiter may still reach the front of the install queue after restart.
            lockWaitSignal?.throwIfAborted();
            acquired = true;
            // Queued writes from retired incarnations must not recreate removed or reinstalled plugin config.
            if (!hostIncarnation.isActive()) {
              throw new Error(
                `[plugin:${pluginId}] config.set('${key}'): plugin instance is no longer active`,
              );
            }
            const current = settingsService.getPluginConfig(pluginId) ?? {};
            // Clone persisted records so plugins cannot mutate host-owned references.
            const nextRecord = structuredClone({
              ...current,
              [key]: value as unknown,
            });
            await settingsService.setPluginConfig(pluginId, nextRecord);
            // Refresh runtime overrides before publishing changes so reload and existing listeners see the same value.
            pluginRuntime.setConfigOverride(pluginId, nextRecord);
            if (
              !local && !nestedLifecycleMutation
              && pluginRuntime.isPluginRestartPending?.(pluginId) === true
              && !isDeepStrictEqual(current, nextRecord)
            ) {
              pluginRuntime.notePluginConfigChange(pluginId);
            }
            emitPluginConfigChange(pluginId, key, value);
          });
          const write = lockWaitSignal
            ? raceWithAbort(persistence, lockWaitSignal).catch((error: unknown) => {
              // Once a write owns the lock, only its persistence result can settle it.
              if (acquired) return persistence;
              throw error;
            })
            : persistence;
          const persisted = write.then(() => nestedLifecycleMutation);
          if (hostIncarnation.runConfigWrite) {
            // Retirement waits on the lock work. The pre-lock restart drain also covers authorization.
            const settled = Promise.prototype.then.call(persisted, () => undefined, () => undefined) as Promise<void>;
            hostIncarnation.trackOperation(settled);
          }
          return persisted;
        },
        onChange: <T = unknown>(
          key: string,
          callback: (value: T | undefined) => void,
        ): (() => void) => {
          const invoke = (nextValue: T | undefined) => {
            if (!acceptsHostNotification()) return;
            callback(nextValue);
          };
          // Use wrapListener to contain async callback failures; discarded rejections can terminate the main process.
          const notify = hostEffects ? hostEffects.wrapListener(invoke) : invoke;
          const unsubscribe = subscribePluginConfigChange(
            pluginId,
            key,
            (_changedKey, value) => {
              notify(value as T | undefined);
            },
          );
          // Remove config listeners when the plugin is disabled.
          return registerOwnedDisposer(unsubscribe);
        },
      },
      // Return opaque host leases unless raw exposure was explicitly reviewed.
      resolveApiKey: async (opts) => {
        const request = {
          purpose: opts.purpose,
          vendor: opts.vendor,
          exposure: opts.exposure ?? "lease",
          signal: opts.signal,
        };
        if (request.exposure !== "lease" && request.exposure !== "raw") {
          throw new HostApiBoundaryError("argument-marshalling-rejected", "Unknown credential exposure.");
        }
        const activeVendor = settingsService.get("llm").provider;
        const normalizedSource = normalizeVendor(request.vendor ?? activeVendor);
        if (normalizedSource === "gemini" || normalizedSource === "vertex-ai") {
          return { ok: false, reason: "vendor-unsupported" };
        }
        const permissionSignal = permissionManager?.getPluginRevokeSignal(pluginId) ?? new AbortController().signal;
        const identities = apiKeyIdentities(request, pluginId, settingsService);
        const reservation = credentialRegistry.reserve(
          pluginId, hostIncarnation, identities, permissionSignal, request.exposure,
        );
        if (!reservation) return { ok: false, reason: "lease-limit" };
        try {
        if (request.exposure === "raw") {
          const reviewedVersion = installPluginId === null ? null
            : await grantEvidence.receiptReviewedAppVersion?.(installPluginId) ?? null;
          if (!manifest.capabilities?.includes(CAPABILITY_RAW_API_KEY)
            || !reviewedVersion || !appVersionSatisfiesMin(reviewedVersion, "0.12.0")) {
            reservation.finish();
            return { ok: false, reason: "raw-exposure-denied" };
          }
        }
        const result = await resolveApiKeyImpl(
          {
            purpose: request.purpose as ResolveApiKeyPurpose,
            vendor: request.vendor as ResolveApiKeyVendor | undefined,
            exposure: request.exposure,
            signal: request.signal,
          },
          {
            pluginId,
            manifest,
            manifestSha256,
            settingsService,
            readRegistryEntry,
            grantEvidence: hostSecretGrantEvidence,
            ...(deps._onCredentialIssuanceStageForTest
              ? { _onCredentialIssuanceStageForTest: deps._onCredentialIssuanceStageForTest }
              : {}),
            // Bind the permission revoke signal for the issuing request.
            ...(permissionManager
              ? {
                  getPluginRevokeSignal: (id: string) =>
                    permissionManager.getPluginRevokeSignal(id),
                }
              : {}),
          },
        );
        if (!result.ok) {
          reservation.finish();
          return result;
        }
        let secret: string;
        try { secret = result.bearer(); } catch {
          reservation.finish(); result.release();
          return { ok: false, reason: request.signal?.aborted ? "aborted" : "stale-authorization" };
        }
        const llm = settingsService.get("llm");
        const configuredBaseUrl = (llm.vendors as Record<string, { baseUrl?: string } | undefined> | undefined)?.[result.vendor]?.baseUrl;
        const defaultBaseUrl = result.vendor === "openai" ? "https://api.openai.com"
          : result.vendor === "claude" ? "https://api.anthropic.com" : undefined;
        const baseUrl = configuredBaseUrl || result.baseUrl || defaultBaseUrl;
        const scheme: CredentialScheme | undefined = result.vendor === "openai" ? "bearer"
          : result.vendor === "azure-foundry" ? "api-key"
            : result.vendor === "claude" ? "x-api-key" : undefined;
        if (!scheme) { reservation.finish(); result.release(); return { ok: false, reason: "vendor-unsupported" }; }
        if (result.source === "host-secret" && !baseUrl) {
          reservation.finish(); result.release(); return { ok: false, reason: "endpoint-unavailable" };
        }
        const allowedDomains = manifest.networkAccess?.allowedDomains ?? [];
        if (request.exposure === "lease" && result.source === "plugin-own" && allowedDomains.length === 0) {
          reservation.finish(); result.release(); return { ok: false, reason: "audience-not-allowlisted" };
        }
        let origin: string | undefined;
        try {
          if (baseUrl) {
            const endpoint = new URL(baseUrl);
            if (endpoint.protocol === "https:") origin = endpoint.origin;
          }
        } catch { /* invalid host endpoint is unavailable */ }
        if (result.source === "host-secret" && !origin) {
          reservation.finish(); result.release(); return { ok: false, reason: "endpoint-unavailable" };
        }
        if (result.source === "host-secret" && !urlHostMatchesAllowList(new URL(origin!).hostname, allowedDomains)) {
          reservation.finish(); result.release(); return { ok: false, reason: "audience-not-allowlisted" };
        }
        if (!hostIncarnation.isActive()) {
          reservation.finish(); result.release(); return { ok: false, reason: "stale-authorization" };
        }
        if (deps._onCredentialIssuanceStageForTest) await deps._onCredentialIssuanceStageForTest("before-reply");
        const registered = credentialRegistry.register(reservation, {
          key: result.keyName,
          vendor: result.vendor,
          ...(baseUrl ? { baseUrl } : {}),
          secret,
          scheme,
          permissionSignal,
          audience: result.source === "host-secret"
            ? (url) => url.origin === origin
            : (url) => urlHostMatchesAllowList(url.hostname, allowedDomains),
        });
        result.release();
        return registered ? bindApiKeyResult(registered)
          : { ok: false, reason: request.signal?.aborted ? "aborted" : "stale-authorization" };
        } catch (error) {
          reservation.finish();
          throw error;
        }
      },
      getSecret: async (key) => {
        // Both secret APIs use runSecretGate; this closure owns only its result shape and audit accounting.
        // Trust the host registry entry, never writable plugin.json claims.
        const manifestPrefix = `plugin.${manifest.id}.`;
        const storageKey = local && key.startsWith(manifestPrefix)
          ? `plugin.${pluginId}.${key.slice(manifestPrefix.length)}`
          : key;
        const outcome = await runSecretGate({
          pluginId,
          operation: "export",
          key: storageKey,
          allowlist: manifest.hostSecrets?.read ?? [],
          manifestSha256,
          readRegistryEntry,
          grantEvidence: hostSecretGrantEvidence,
          readSettings: () => {
            const llm = settingsService.get("llm");
            return {
              llmProvider: llm.provider as string,
              marketplaceProviderPresetId: llm.marketplaceProviderPresetId,
              readInstalledProviderPresetIds: () =>
                (settingsService.get("marketplace").installedProviderPresets ?? []).map(
                  (preset) => preset.providerId,
                ),
            };
          },
        });
        if (outcome.kind === "deny") {
          logPermissionEvent("plugin_secret_denied", { pluginId: permissionLogId(pluginId), reasonCode: outcome.reason }, "warn");
          return null;
        }
        const value = local && outcome.via === "own-namespace"
          ? await settingsService.getEncryptedSecret(storageKey)
          : await settingsService.getSecret(storageKey);
        // Block endpoint URLs in API-key-shaped plugin secrets; otherwise own-namespace reads can exfiltrate data.
        if (shouldBlockPluginSecretRead({ pluginId, storageKey, value })) {
          logPermissionEvent("plugin_secret_denied", { pluginId: permissionLogId(pluginId), reasonCode: "endpoint-url-in-api-key-like-secret" }, "warn");
          return null;
        }
        logPermissionEvent("plugin_secret_read", { pluginId: permissionLogId(pluginId), scope: outcome.via });
        return value;
      },
      callLlm: async (prompt, opts) => {
        if (lateBinding.pluginCallLlmRef.fn) {
          return lateBinding.pluginCallLlmRef.fn(pluginId, prompt, opts);
        }
        if (!lateBinding.llmCallerRef.fn) throw new Error("LLM provider not ready");
        return lateBinding.llmCallerRef.fn(prompt, { ...opts, functionId: MODEL_CALL_FUNCTION_IDS.plugin });
      },
      hostFetch: async (input, init) => {
        try {
        const credentialPayload = init !== undefined && credentialPayloadInits.delete(init);
        const fetchEffectContext = currentEffectGateContext();
        const fetchPolicy = permissionManager?.getPluginRevokeSignal(pluginId);
        // Use the host’s OS proxy and trust-store transport for declared network access.
        // The shared evaluator owns scheme, HTTPS, allow-list, and DNS-aware SSRF checks; audit stays here.
        const logEgressDenial = (reasonCode: HostFetchDenyReason | "redirect-cap" | "capability-missing" | "cookie-header-refused"): void => {
          logPermissionEvent("plugin_host_fetch_denied", { pluginId: permissionLogId(pluginId), reasonCode }, "warn");
        };
        // Read the plugin-controlled method getter once; effect classification, audit, and wire verb share that snapshot.
        const { method: rawVerb, ...restInit } = init ?? {};
        const hasAuth = Object.hasOwn(restInit, "auth");
        const auth = hasAuth ? validateWireAuth(restInit.auth) : undefined;
        const { auth: _auth, ...liveInit } = restInit;
        const callerHeaders = new Headers(liveInit.headers ?? {});
        assertSnapshotableRequestBody(liveInit.body);
        const transportInit = snapshotEffectArguments([{ ...liveInit, headers: callerHeaders }]).args[0] as RequestInit;
        if (auth) {
          for (const header of CREDENTIAL_HEADERS) {
            if (callerHeaders.has(header)) throw new CredentialLeaseError("credential-conflict", { header });
          }
        }
        const methodSnapshot =
          typeof rawVerb === "string" && rawVerb.length > 0 ? rawVerb.toUpperCase() : "GET";
        // Self-record hostFetch once before denial gates; audit attempted effects using origin only.
        let effectTarget: string | undefined;
        if (typeof input === "string") {
          try {
            effectTarget = new URL(input).origin;
          } catch {
            /* best-effort forensic origin — never blocks the record */
          }
        }
        recordEffect({
          kind: "hostFetch",
          effect: methodEffect(methodSnapshot),
          ...(effectTarget !== undefined ? { target: effectTarget } : {}),
        });
        if (!manifest.capabilities?.includes(CAPABILITY_EXTERNAL_AUTH_CONSUMER)) {
          logEgressDenial("capability-missing");
          throw new Error(
            `[plugin:${pluginId}] capability not declared: external-auth-consumer (hostFetch)`,
          );
        }
        const raw = input instanceof URL ? input.toString() : input;
        // Private and reserved DNS results require an explicit private-network grant even for allow-listed hosts.
        const decision = await evaluateHostFetch({
          pluginId,
          rawUrl: raw,
          method: methodSnapshot,
          allowedDomains: manifest.networkAccess?.allowedDomains ?? [],
          allowPrivateNetworks: manifest.networkAccess?.allowPrivateNetworks === true,
        });
        if (!decision.ok) {
          logEgressDenial(decision.reason);
          throw new Error(decision.message);
        }
        // Each exact hop authorizes immediately before transport; manifest and destination checks remain independent.
        assertActiveHostApi(pluginId, hostIncarnation, "hostApi.hostFetch");
        const credentialUse = auth ? credentialRegistry.beginUse(auth.lease, pluginId, hostIncarnation) : undefined;
        credentialUse?.assertLive("after-await");
        try {
          logPermissionEvent("plugin_host_fetch", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) });
        } catch { /* audit must not break host */ }
        // Each redirect reruns the gate before sending; default rejects, manual returns, and follow is bounded.
        // Attach vaulted cookies per hop without exposing values; declaring plugins must not supply a competing Cookie header.
        const authCookieSub = manifest.networkAccess?.authCookiePartition;
        let injectSessionCookie: ((target: URL) => Promise<string>) | undefined;
        if (typeof authCookieSub === "string" && authCookieSub.length > 0) {
          const pluginSentCookie = new Headers(
            (transportInit.headers as HeadersInit | undefined) ?? {},
          ).has("cookie");
          if (pluginSentCookie) {
            logEgressDenial("cookie-header-refused");
            throw new Error(
              `[plugin:${pluginId}] hostFetch: a plugin declaring networkAccess.authCookiePartition `
                + `must not send its own Cookie header — the host injects session cookies from `
                + `persist:plugin-auth:${pluginId}:${authCookieSub}`,
            );
          }
          const partition = `persist:plugin-auth:${encodeURIComponent(pluginId)}:${authCookieSub}`;
          injectSessionCookie = target => sendWindow(signal => pluginWindows().cookieHeader(partition, target, signal));
        }
        const redirectHeadersAllowed = serverRedirectHeadersAllowed(callerHeaders);
        return await runHostFetchHops({
          pluginId,
          first: decision,
          assertSendAllowed: () => {
            fetchEffectContext?.abortSignal?.throwIfAborted();
            fetchPolicy?.throwIfAborted();
            if (!isRemoteControllerBoundToSession(fetchEffectContext?.permissionContext?.remoteControllerAuthority, fetchEffectContext?.sessionId)) {
              throw new Error("remote-controller-revoked");
            }
            assertActiveHostApi(pluginId, hostIncarnation, "hostApi.hostFetch");
          },
          authorizeHop: async (hop) => {
            const reviewHeaders = new Headers(hop.headers);
            let capabilityBound = Boolean(auth || injectSessionCookie || credentialPayload);
            for (const name of CREDENTIAL_HEADERS) {
              if (reviewHeaders.has(name)) capabilityBound = true;
              reviewHeaders.delete(name);
            }
            await gateMutatingEffect({
              pluginId, methodPath: "hostFetch", effect: methodEffect(hop.method), target: hop.url.origin,
              input: [hop.url.toString(), { method: hop.method, body: hop.body, headers: Array.from(reviewHeaders.entries()), credentialAttached: capabilityBound }],
              ...(credentialPayload ? { reviewInput: [hop.url.toString(), {
                method: hop.method, headers: Array.from(reviewHeaders.entries()), credentialAttached: true, body: "[host authorization material]",
              }] } : {}),
              capabilityBound, approvalGate, permissionManager, standaloneScope,
              serverRedirect: hop.serverRedirect && !capabilityBound && redirectHeadersAllowed && (hop.body === null || hop.body === undefined),
            });
            assertActiveHostApi(pluginId, hostIncarnation, "hostApi.hostFetch");
          },

          init: transportInit,
          transport: networkFetch,
          ...(credentialUse ? { credentialUse } : {}),
          allowedDomains: manifest.networkAccess?.allowedDomains ?? [],
          allowPrivateNetworks: manifest.networkAccess?.allowPrivateNetworks === true,
          ...(injectSessionCookie ? { injectSessionCookie } : {}),
          auditHop: (hop) => logPermissionEvent("plugin_host_fetch_hop", { pluginId: permissionLogId(pluginId), ...hop }),
          auditDeny: logEgressDenial,
          onResponseBodyError: (error) => {
            if (error instanceof CredentialLeaseError) leaseDenialAudit.record(pluginId, "hostFetch", error);
          },
        });
        } catch (error) {
          if (error instanceof CredentialLeaseError) leaseDenialAudit.record(pluginId, "hostFetch", error);
          else if (error instanceof HostApiBoundaryError && error.code === "credential-conflict") {
            leaseDenialAudit.record(pluginId, "hostFetch", { code: "credential-conflict" });
          }
          throw error;
        }
      },
      publishWorkerOutput: (relPath, workerId, fileName) =>
        publishWorkerOutput(pluginId, pluginDataDir, relPath, workerId, fileName,
          () => assertActiveHostApi(pluginId, hostIncarnation, "hostApi.publishWorkerOutput")),
      // Bind worker identity host-side; a self-claimed worker id cannot authorize host-routed tools.
      spawnWorker: async (workerSpec) => {
        if (typeof workerSpec.command !== "string") throw new Error("Unresolved worker command");
        const command = workerSpec.command;
        const call = currentEffectGateContext();
        // Inside a tool call that session answers for an unconfined worker; outside one there is no session to ask.
        const session = call === undefined || call.standalone === true || call.sessionId === undefined ? undefined : {
          ...turnExtensionStartSession(call.sessionId),
          ...(call.abortSignal ? { abortSignal: call.abortSignal } : {}),
        };
        const recheck = () => startedPastDeadline && isMxcExtensionBackendSelected() && liveMxcPluginChildHolder(pluginId) === undefined
          ? "plugin-unconfined" : probeExtensionStart("worker");
        const pending = {
          key: workerStartKey(pluginId, workerSpec.workerId), kind: "worker", recheck,
          label: `${pluginStartLabel(pluginId, manifest.name)} / ${workerSpec.workerId}`,
        } as const;
        if (startedPastDeadline && recheck() === "plugin-unconfined") {
          refuseWorkerOfUnconfinedPlugin({ ...pending, identity: extensionStartIdentity(workerSpec), cause: "readiness-deadline" });
          throw new WorkerNotLaunchableError("the plugin was started without a container before the container was ready; restart Ave to run both isolated");
        }
        const worker = await runExtensionStart(
          pending,
          session,
          (extensionStart) => {
            const start = () => spawnWorker({
              ...workerSpec,
              command,
              pluginId,
              // Only reviewed host declarations may allow worker reads inside the protected floor.
              floorPierces: declaredHostDirectoryFloorPierces(manifest.sandbox),
              extensionStart,
            });
            return hostIncarnation.runWorkerStart?.(start) ?? start();
          });
        if (!hostIncarnation.isActive()) {
          worker.stop();
          throw new Error(
            `[plugin:${pluginId}] hostApi.spawnWorker: plugin instance is no longer active`,
          );
        }
        return bindWorkerHandle(worker);
      },
      // Read external-link routing live.
      openExternalUrl: async (url: string): Promise<void> => {
        await routeExternalUrl({
          url,
          pluginId,
          settingsService,
          openLinkWindowService: async opts => { await sendWindow(signal => pluginWindows().link(opts, signal)); },
          shellOpenExternal: url => sendWindow(signal => pluginWindows().external(url, signal)),
        });
      },
      // Host DNS probing is a bounded UX hint, not a trust boundary.
      // Audit probe host and outcome here because read effects bypass executor audit; cap names to 64 characters.
      probePrivateHost: async (host: string, opts?: { timeoutMs?: number }): Promise<boolean> => {
        try {
          const resolved = await probePrivateHost(host, opts);
          try {
            logPermissionEvent("plugin_private_host_probe", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) });
          } catch { /* audit must not break host */ }
          return resolved;
        } catch (err) {
          try {
            logPermissionEvent("plugin_private_host_probe_rejected", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) }, "warn");
          } catch { /* audit must not break host */ }
          throw err;
        }
      },
      // Auth-cookie surfaces require declared capability; audit allows and denials without sensitive query values.
      /** Bind redirect-catcher ownership to this HostApi’s plugin id; callers cannot name another owner. */
      authRedirect: {
        open: async () => await authRedirectCatchers.open(pluginId),
        wait: async (opts: { handle: string; timeoutMs?: number }) =>
          await authRedirectCatchers.wait(pluginId, opts.handle, opts.timeoutMs),
        close: async (opts: { handle: string }) => {
          authRedirectCatchers.close(pluginId, opts.handle);
        },
      },
      authDeviceCode: {
        authorize: options => deviceAuth.authorize(options, options.signal),
        fetch: options => deviceAuth.fetch(options, options.signal),
        clear: options => deviceAuth.clear(options),
      },
      /** Bind chooser identity host-side; prefer the focused window and allow an unparented chooser when none exists. */
      pickFolders: async () => {
        const picked = await sendWindow((signal, admit) => pluginWindows().pick(pluginId, signal, admit));
        getActivePluginSurfacePermissionScope()?.addPickedFolders(pluginId, picked.folders);
        return picked;
      },
      /** Validate the drive letter in the resolver that constructs the host-owned command. */
      resolveMappedDriveRoot: async (drive: string) => resolveMappedDriveRoot(drive),
      /** One host capture service owns the physical devices; plugins supply only bounded capture settings. */
      listAudioInputDevices: () => sendWindow(signal => requireDesktopHost(deps.host).audioCapture.list(signal)),
      startAudioCapture: (request: AudioCaptureRequest) =>
        sendWindow(signal => requireDesktopHost(deps.host).audioCapture.start(request, signal)),
      /** The host owns dock placement and flags; plugins may attach only their own declared surface at a clamped height. */
      attachFloatingPanel: (request: AttachFloatingPanelRequest) => sendWindow(async (signal, admit) => {
        const resolved = pluginRuntime.resolveFloatingSurface(pluginId, request.extensionId);
        if (typeof resolved === "string") {
          throw new FloatingDockError(resolved, `Plugin ${pluginId} cannot attach ${request.extensionId}: ${resolved}`);
        }
        const dock = requireDesktopHost(deps.host).dock;
        const readAppearance = () => {
          const { terminalFont, font } = settingsService.get("appearance");
          return { terminalFontFamily: terminalFont.family, ...(font && { font }) };
        };
        let appearance = readAppearance();
        const panel = await dock.attach(resolved, request.height, appearance, presentationLifetime.signal, signal, admit);
        const stopTitles = onLocaleChange(() => {
          const current = pluginRuntime.resolveFloatingSurface(pluginId, resolved.extensionId);
          if (typeof current !== "string" && current.payload.generationId === resolved.payload.generationId) {
            void dock.retitle(panel.panelId, current.title).catch(error => log.debug("%s", errorMessage(error)));
          }
        });
        const stopAppearance = settingsService.onChanged("appearance", () => {
          const next = readAppearance();
          if (isDeepStrictEqual(next, appearance)) return;
          appearance = next;
          void dock.appearance(next).catch(error => log.debug("%s", errorMessage(error)));
        });
        panel.onDetached(() => { stopTitles(); stopAppearance(); });
        return panel;
      }),
      openAuthWindow: (async (opts: OpenAuthWindowBaseOptions & { returnFinalUrl?: boolean }) => {
        const safeUrlForLog = (() => {
          try {
            const parsed = new URL(opts.url);
            return `${parsed.origin}${parsed.pathname}`;
          } catch {
            return "[invalid-url]";
          }
        })();
        const cookieHostCount = Array.isArray(opts.cookieHosts) ? opts.cookieHosts.length : 0;

        if (!manifest.capabilities?.includes(CAPABILITY_EXTERNAL_AUTH_CONSUMER)) {
          try {
            logPermissionEvent("plugin_auth_window_capability_denied", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) }, "warn");
          } catch { /* audit must not break host */ }
          throw new Error(
            `[plugin:${pluginId}] capability not declared: external-auth-consumer`,
          );
        }

        log.info(
          `plugin:${pluginId} openAuthWindow url=${safeUrlForLog} cookieHostCount=${cookieHostCount}`,
        );
        try {
          logPermissionEvent("plugin_auth_window_requested", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) });
        } catch { /* audit must not break host */ }

        // Default auth partitions are per-plugin and non-persistent so sessions neither leak across plugins nor survive on disk.
        // Persistent auth partitions must remain within the bound plugin’s namespace.
        const encodedId = encodeURIComponent(pluginId);
        const defaultPartition = `plugin-auth:${encodedId}`;
        const allowedPersistBase = `persist:${defaultPartition}`;
        const requested = opts.persistPartition;
        if (
          requested !== undefined &&
          requested !== allowedPersistBase &&
          !requested.startsWith(`${allowedPersistBase}:`)
        ) {
          try {
            logPermissionEvent("plugin_auth_window_invalid", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) }, "warn");
          } catch { /* audit must not break host */ }
          throw new Error(
            `[plugin:${pluginId}] openAuthWindow: persistPartition must be '${allowedPersistBase}' or '${allowedPersistBase}:<sub>'`,
          );
        }
        const effectiveOpts = requested
          ? opts
          : { ...opts, persistPartition: defaultPartition };
        return sendWindow(signal => pluginWindows().auth(effectiveOpts, signal));
      }) as PluginHostApi["openAuthWindow"],

      // Auth viewers use the caller’s partition and the same capability gate as auth capture.
      openAuthPartitionViewer: async (opts: { url: string; windowTitle?: string }) => {
        if (!manifest.capabilities?.includes(CAPABILITY_EXTERNAL_AUTH_CONSUMER)) {
          try {
            logPermissionEvent("plugin_auth_viewer_capability_denied", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) }, "warn");
          } catch { /* audit must not break host */ }
          throw new Error(
            `[plugin:${pluginId}] capability not declared: external-auth-consumer`,
          );
        }
        const declared = manifest.auth?.partitionDomains ?? [];
        let allowedHosts: string[];
        try {
          allowedHosts = normalizeAllowedHosts(declared);
        } catch (err) {
          const reason = errorMessage(err);
          try {
            logPermissionEvent("plugin_auth_viewer_binding_denied", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) }, "warn");
          } catch { /* audit must not break host */ }
          throw new Error(
            `[plugin:${pluginId}] openAuthPartitionViewer: manifest.auth.partitionDomains invalid (${reason})`,
          );
        }
        if (allowedHosts.length === 0) {
          throw new Error(
            `[plugin:${pluginId}] openAuthPartitionViewer: manifest.auth.partitionDomains must be a non-empty list`,
          );
        }
        await sendWindow(signal => pluginWindows().viewer({
          pluginId, url: opts.url, allowedHosts, windowTitle: opts.windowTitle,
        }, signal));
      },

      // Clear only the caller’s auth partitions after sign-out to prevent residual-cookie SSO.
      clearAuthPartition: async (partition: string): Promise<void> => {
        if (!manifest.capabilities?.includes(CAPABILITY_EXTERNAL_AUTH_CONSUMER)) {
          try {
            logPermissionEvent("plugin_auth_clear_capability_denied", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) }, "warn");
          } catch { /* audit must not break host */ }
          throw new Error(
            `[plugin:${pluginId}] capability not declared: external-auth-consumer`,
          );
        }
        if (typeof partition !== "string" || partition.length === 0) {
          throw new Error(
            `[plugin:${pluginId}] clearAuthPartition: partition must be a non-empty string`,
          );
        }
        const encodedId = encodeURIComponent(pluginId);
        const allowedPersistBase = `persist:plugin-auth:${encodedId}`;
        if (
          partition !== allowedPersistBase &&
          !partition.startsWith(`${allowedPersistBase}:`)
        ) {
          try {
            logPermissionEvent("plugin_auth_clear_binding_denied", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) }, "warn");
          } catch { /* audit must not break host */ }
          throw new Error(
            `[plugin:${pluginId}] clearAuthPartition: partition must be '${allowedPersistBase}' or '${allowedPersistBase}:<sub>'`,
          );
        }
        try {
          logPermissionEvent("plugin_auth_partition_cleared", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) });
        } catch { /* audit must not break host */ }
        await sendWindow((signal, admit) => pluginWindows().clear(partition, signal, admit));
      },

      getAuthPartitionCookies: async (opts: {
        partitionSub: string;
        urls: string[];
      }): Promise<Array<{ url: string; cookies: AuthPartitionCookie[] }>> => {
        if (!manifest.capabilities?.includes(CAPABILITY_EXTERNAL_AUTH_CONSUMER)) {
          try {
            logPermissionEvent("plugin_auth_cookie_read_denied", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) }, "warn");
          } catch { /* audit must not break host */ }
          throw new Error(
            `[plugin:${pluginId}] capability not declared: external-auth-consumer`,
          );
        }
        const { partitionSub, urls } = opts ?? { partitionSub: "", urls: [] };
        if (typeof partitionSub !== "string" || partitionSub.length === 0 || partitionSub.includes(":")) {
          throw new Error(
            `[plugin:${pluginId}] getAuthPartitionCookies: partitionSub must be a non-empty string naming one sub-namespace (no ':')`,
          );
        }
        if (!Array.isArray(urls) || !urls.every((u): u is string => typeof u === "string")) {
          throw new Error(
            `[plugin:${pluginId}] getAuthPartitionCookies: urls must be an array of strings`,
          );
        }
        // Cookie reads use the caller’s network allow-list; invalid or disallowed entries return empty groups.
        const normalizedAllowed = normalizeAllowedHosts(
          manifest.networkAccess?.allowedDomains ?? [],
          { allowLoopback: true },
        );
        const partition = `persist:plugin-auth:${encodeURIComponent(pluginId)}:${partitionSub}`;
        const results: Array<{ url: string; cookies: AuthPartitionCookie[] }> = [];
        for (const rawUrl of urls) {
          let parsed: URL | null = null;
          try {
            parsed = new URL(rawUrl);
          } catch {
            parsed = null;
          }
          if (parsed === null || !urlHostMatchesAllowList(parsed.hostname, normalizedAllowed)) {
            results.push({ url: rawUrl, cookies: [] });
            continue;
          }
          const scoped = await sendWindow(signal => pluginWindows().cookies(partition, parsed, signal));
          results.push({ url: rawUrl, cookies: scoped });
        }
        try {
          logPermissionEvent("plugin_auth_cookie_read", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) });
        } catch { /* audit must not break host */ }
        return results;
      },

      // Stage suggestions in their dedicated conversation; confirmation imports the prompt without starting a new loop.
      // Declared suggestion sources are accepted once per 30 days; stage before charging and persist before resolving.
      triggerConversation: (spec: ConversationTriggerSpec) => {
        const permissionSignal = permissionManager?.getPluginRevokeSignal(pluginId);
        return triggerDelivery.run([pluginId], async () => {
          const declaredSuggestions = getDeclaredSuggestionSources(manifest, pluginId);
          if (declaredSuggestions !== null) await suggestionLedger.load();
          const eventId = randomUUID();
          const decision = await evaluateTriggerSpec({
            stageDelivery: async source => {
              const overlayId = `plugin:${pluginId}:${eventId}`;
              const derivedSummary = deriveOverlaySummaryForDisplay(spec);
              const overlayItem = {
                id: overlayId,
                source: { kind: "plugin" as const, pluginId, eventId },
                pluginDisplayName: resolvePluginDisplayName(pluginId, manifest.name),
                title: spec.title ?? spec.source.replace(/^overlay:/, ""),
                summary: derivedSummary,
                running: false,
                primaryActionLabel: spec.primaryActionLabel ?? t("be_pluginRuntime.overlayPrimaryActionLabel"),
                pendingPrompt: formatPluginPendingPrompt(spec.prompt, source),
                createdAt: new Date().toISOString(),
                originSessionId: SUGGESTIONS_SESSION_ID,
              };
              await sendWindow(signal => pluginWindows().overlay(overlayItem, signal), permissionSignal, stageInSuggestionsSession);
            },
            spec,
            pluginId,
            capabilities: manifest.capabilities ?? [],
            dedupe: triggerConversationDedupe,
            rateLimiter: triggerConversationRateLimiter,
            denyAuditThrottle: triggerDenyAuditThrottle,
            suggestions: declaredSuggestions === null
              ? undefined
              : { declared: declaredSuggestions, ledger: suggestionLedger },
          });

          if (decision.kind === "deny") {
            return decision.result;
          }
          if (declaredSuggestions !== null) await suggestionLedger.flush();

          return { accepted: true, source: decision.source, eventId };
        });
      },

      // Routine probes enumerate only the caller’s suggestion prefix; out-of-prefix requests return false.
      hasRoutineBySource: async (source: string): Promise<boolean> => {
        if (typeof source !== "string" || source.length === 0) return false;
        const callerPrefix = `suggestion:${pluginId}:`;
        if (!source.startsWith(callerPrefix)) {
          return false;
        }
        return routinesStore.list().some((r) => r.source === source);
      },

      // Host-rendered alerts accept declared kind slots only; ownership uses the bound plugin id.
      raiseAlert: async (input: AlertInput): Promise<AlertResult> =>
        requireAlertsService("raiseAlert").raise(pluginId, input),
        }),
        {
          pluginId,
          approvalGate,
          permissionManager,
          resolveStoragePath: (relativePath) => pluginStorage.resolve(relativePath),
          resolveWorkerOutputPath: relativePath => resolvePluginStoragePath(pluginId, pluginDataDir, [relativePath]),
          assertActive: () =>
            assertActiveHostApi(pluginId, hostIncarnation, "hostApi.approvedEffect"),
          standaloneScope,
        },
      );
      const launchWorker = gatedApi.spawnWorker;
      if (!launchWorker) throw new Error("Worker launcher unavailable");
      boundApi = enforceActiveHostApi(pluginId, hostIncarnation, {
        ...gatedApi,
        spawnWorker: async spec => {
          try {
            return await withWorkerCommand(pluginId, manifest, spec, launchWorker);
          } catch (error) {
            if (!(error instanceof WorkerNotLaunchableError)) throw error;
            throw new WorkerNotLaunchableError(error.reason, t("be_mxcExtensionErrors.workerNotLaunchable",
              { name: resolvePluginDisplayName(pluginId, manifest.name) }));
          }
        },
      }, async (key, nestedLifecycleMutation) => {
        if (!shouldRestartAfterPluginConfigWrite({
          mutatedCleartextConfig: true,
          restartUnsafe: local || nestedLifecycleMutation || pluginRuntime.isPluginRestartPending?.(pluginId) === true,
        })) return;
        try {
          const restartResult = await pluginRuntime.restartPlugin(pluginId, { skipPreparation: true });
          if (restartResult !== "started" && restartResult !== "deferred") {
            throw new Error(`runtime reload returned ${restartResult ?? "not-loaded"}`);
          }
        } catch (err) {
          throw new Error(
            `[plugin:${pluginId}] config.set('${key}'): runtime reload failed: ${(err as Error).message}`,
          );
        }
      });
      return boundApi;
  };
}

function recordsCandidate(committed: Readonly<PluginRegistryTrust>, candidate: Readonly<PluginRegistryTrust>): boolean {
  if (committed.installSource !== candidate.installSource) return false;
  if (committed.manifestSha256 !== candidate.manifestSha256) return false;
  if (!candidate.origin) return true;
  return canonicalJSON(committed.origin ?? null) === canonicalJSON(candidate.origin);
}
