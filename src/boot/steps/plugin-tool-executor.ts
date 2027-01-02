import { requireExtensionGeneration } from "../../plugins/plugin-host-generation.js";
import { postNotice } from "../desktop-loopback.js";
import type { ApprovalPort } from "../../permissions/approval-gate.js";
import { configureWindowsExtensionDesktop } from "../../permissions/windows-extension-launch.js";
import { createHostSecretStore } from "../../lib/host-secret-store.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
import { admitToolInvocation, admitToolInvocationWhileOpen, appendToolInvocationAudit, toolInvocationsSealed } from "../../tools/invocation-ledger.js";
import { HostExitAbortError, isHostExitAbort } from "../../shared/host-exit-abort.js";
import { isExtensionSwitchedOffAbort } from "../../shared/extension-switched-off-abort.js";
import { surroundingSwitchOff } from "../../plugins/switched-off-call.js";
import { maskSensitiveData } from "../../shared/dlp.js";
import { abortSupersedesApprovalDecision } from "../../tools/pipeline/approval-outcome.js";
import { admitApprovalAnswer, approvalFailureKind, hostApprovalDenialReason, isHostApprovalCancelledDecision, type ApprovalRequestInput } from "../../permissions/approval-gate.js";
/** Route plugin calls through the executor; only trusted panel calls may use the app-only runtime bypass. */
import { randomUUID } from "node:crypto";
import { createHookRunner } from "../conversation.js";
import { wireHookSystem } from "./hook-system-wiring.js";
import { createHookCommandAuthorizer } from "../../hooks/hook-command-policy.js";
import { ToolExecutor } from "../../tools/executor.js";
import {
  createPluginSurfacePermissionScope,
  setActivePluginSurfacePermissionScope,
} from "../plugin-surface-permissions.js";
import { readPermissionSettings } from "../../permissions/permission-settings-store.js";
import { getWorkspaceRootLifecycle } from "../../permissions/workspace-root-lifecycle.js";
import { broadcastPermissionConfigChangedFromHost } from "../permission-config-broadcast.js";
// Read relaxation requires this exact worker’s active filesystem confinement, not sandbox intent.
import { isActiveSandboxFilesystemContainedForPluginEffects } from "../../permissions/sandbox-capability.js";
import type { PluginToolInvocationContext } from "../../plugins/runtime.js";
import {
  currentInvocationOrigin,
  runWithInvocationOrigin,
} from "../../plugins/runtime/origin-chain.js";
import {
  dispatchAppOnlyRuntimeInvocation,
  isAppOnlyRuntimeInvocation,
} from "../plugin-tool-invocation.js";
import { isOwnExtensionPageTool } from "../../tools/plugin-operation-governance.js";
import type { BootContext } from "../context.js";
import { resolvePluginOperationAccount } from "./plugin-operation-account.js";
import {
  PluginOperationExecutionLeaseAbortedError,
  PluginOperationGrantCoordinator,
} from "../../permissions/plugin-operation-grant.js";
import type { PluginOperationIdentityProvider } from "../../tools/invocation-services.js";
import { isPluginRuntimeDetachedOperationError } from "../../plugins/runtime/detached-operation.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import type { HostPluginAuthLifecycle } from "../../tools/executor-contract.js";
import { setExtensionStartAsker, type ExtensionStartAsker, type PendingExtensionStart } from "../../permissions/extension-start-consent.js";
import { createExtensionStartAsker } from "../../permissions/extension-start-asker.js";
import { t } from "../../i18n/index.js";

function toPluginToolInput(payload: unknown): Record<string, unknown> {
  if (payload === undefined || payload === null) return {};
  if (typeof payload === "object" && !Array.isArray(payload)) {
    return payload as Record<string, unknown>;
  }
  return { payload };
}

function pluginInvocationSessionId(context: PluginToolInvocationContext): string {
  const subject = context.callerPluginId ?? context.ownerPluginId ?? "host";
  return `plugin-${context.origin}-${subject}`;
}

const EXTENSION_START_CARD_KEYS = {
  "plugin-child": "extensionStart.cardPluginChild",
  "mcp-stdio": "extensionStart.cardMcpStdio",
  worker: "extensionStart.cardWorker",
  "plugin-hook": "extensionStart.cardPluginHook",
} as const;

const EXTENSION_START_NOTICE_KEYS = {
  "no-backend": { declined: "extensionStart.declinedNoBackend", unattended: "extensionStart.notStartedNoBackend" },
  "readiness-deadline": { declined: "extensionStart.declinedReadinessDeadline", unattended: "extensionStart.notStartedReadinessDeadline" },
  "home-privacy-unverified": { declined: "extensionStart.declinedHomePrivacy", unattended: "extensionStart.notStartedHomePrivacy" },
} as const satisfies Record<PendingExtensionStart["cause"], Record<"declined" | "unattended", string>>;

/** The card, the notice and the audit rows of an extension start that nothing confines. */
export function bootExtensionStartAsker(ctx: Pick<BootContext, "approvalGate" | "notificationService">): ExtensionStartAsker {
  const { approvalGate } = ctx;
  return createExtensionStartAsker({
    approvalGate,
    reason: (starts) => {
      const [only] = starts;
      // Several starts: each row of the card names its own cause, the expired container check among them.
      if (only === undefined || starts.length !== 1) return t("extensionStart.cardBatch", { count: starts.length, names: starts.map((start) => start.label).join(", ") });
      const question = t(EXTENSION_START_CARD_KEYS[only.kind], { name: only.label });
      return only.cause === "readiness-deadline" ? t("extensionStart.cardReadinessDeadline", { question }) : question;
    },
    notify: (start, why) => {
      const body = why === "plugin-unconfined" ? "extensionStart.notStartedPluginUnconfined" : EXTENSION_START_NOTICE_KEYS[start.cause][why];
      postNotice(ctx.notificationService, { kind: "system", title: t("extensionStart.notStartedTitle"), body: t(body, { name: start.label }), bypassFocusGate: true });
    },
    record: (outcome, start) => logPermissionEvent("extension_start_decision", { kind: start.kind, outcome }),
  });
}

export async function setupPluginToolExecutor(ctx: BootContext): Promise<void> {
  const { toolRegistry, permissionManager, bashAstValidator, approvalGate, pluginRuntime, lateBinding } = ctx;

  setExtensionStartAsker(bootExtensionStartAsker(ctx));
  if (process.platform === "win32" && ctx.host?.desktop) {
    configureWindowsExtensionDesktop({
      secrets: () => createHostSecretStore(ctx.host.encryption),
      surface: (sessionId) => ctx.host.desktop?.findSessionSurface(sessionId) ?? undefined,
    });
  }

  // External hooks use the single trust-quarantine path; the in-process runner is internal only.
  const hookRunner = createHookRunner();

  // New or changed hooks are quarantined at boot without a renderer prompt.
  const hookSystem = await wireHookSystem({ notificationService: ctx.notificationService,
    authorizeCommand: createHookCommandAuthorizer({ permissionManager, approvalGate }) });
  if (ctx.notificationService && permissionManager.getRulesLoadError()) {
    void postNotice(ctx.notificationService, { kind: "system", title: t("be_permissionRules.noticeTitle"), body: t("be_permissionRules.noticeBody"), sticky: true, bypassFocusGate: true });
  }
  const scriptHookManager = hookSystem.manager;
  scriptHookManager.setHttpHookRuntime({
    transport: ctx.singleHopNetworkFetch,
    allowedUrls: hookSystem.policy.allowedHttpHookUrls,
    allowedEnvVars: hookSystem.policy.httpHookAllowedEnvVars,
    auditTarget: (_entry) => logPermissionEvent("hook_http_target_checked", { sessionId: permissionLogId("hooks") }),
  });
  const pluginOperationGrants = new PluginOperationGrantCoordinator();
  const pluginOperationIdentityProvider: PluginOperationIdentityProvider = (
    tool,
    sessionId,
  ) => {
    const pluginId = tool.pluginId;
    const generationId = tool.pluginGeneration?.generationId;
    if (!pluginId || !generationId || tool.pluginGeneration?.pluginId !== pluginId) {
      return undefined;
    }
    const active = ctx.pluginBundleLifecycle?.getActive(pluginId);
    if (!active || active.generationId !== generationId) return undefined;
    const account = resolvePluginOperationAccount(
      pluginRuntime,
      active.manifest,
      pluginId,
      generationId,
    );
    if (!account) return undefined;
    return {
      ownerVersion: active.manifest.version,
      generationId,
      appSessionId:
        sessionId ?? `model-${pluginId}-${generationId}`,
      ...account,
      appGrantRequired: false,
    };
  };
  ctx.pluginOperationGrants = pluginOperationGrants;
  ctx.pluginOperationIdentityProvider = pluginOperationIdentityProvider;

  // Resolve workspace authority at approval time; calls before it exists fail closed.
  const pluginSurfaceExecutor = new ToolExecutor(
    toolRegistry,
    hookRunner,
    permissionManager,
    bashAstValidator,
    approvalGate,
    scriptHookManager,
    isActiveSandboxFilesystemContainedForPluginEffects,
    getWorkspaceRootLifecycle,
    pluginOperationGrants,
    () => ctx.pluginBundleLifecycle,
  );
  pluginSurfaceExecutor.setSkillAdmissionCheck((sessionId, toolName, input) =>
    ctx.skillOverlay?.checkAdmission(sessionId, toolName, input));
  const pluginSurfacePermissionScope = createPluginSurfacePermissionScope({
    readPersistedDirectories: () => readPermissionSettings().permissions.additionalDirectories,
    onSessionDirectoryAdded: () => {
      broadcastPermissionConfigChangedFromHost(ctx.host.desktop?.getAppWindows() ?? []);
    },
    onSessionDirectoriesRevoked: () => {
      broadcastPermissionConfigChangedFromHost(ctx.host.desktop?.getAppWindows() ?? []);
    },
  });
  // Expose the live permission scope so workspace removal revokes plugin session grants.
  setActivePluginSurfacePermissionScope(pluginSurfacePermissionScope);
  const revokeInvalidatedPluginAccount = (
    pluginId: string,
    invalidatedAccountHash: string,
    invalidatedAccountGenerationId: string | undefined,
  ): void => {
    if (!invalidatedAccountGenerationId) {
      throw new Error(
        `plugin auth invalidation is missing generation provenance: ${pluginId}`,
      );
    }
    pluginSurfaceExecutor.revokePluginOperationAccount(
      pluginId,
      invalidatedAccountGenerationId,
      invalidatedAccountHash,
    );
  };
  const observePluginAuthResult = (
    pluginId: string,
    generationId: string,
    toolName: string,
    result: unknown,
    invocationEpoch: number | undefined,
  ): void => {
    const observed = pluginRuntime.observePluginAuthResult(
      pluginId,
      generationId,
      toolName,
      result,
      invocationEpoch,
    );
    if (observed.invalidatedAccountHash !== undefined) {
      revokeInvalidatedPluginAccount(
        pluginId,
        observed.invalidatedAccountHash,
        observed.invalidatedAccountGenerationId,
      );
    }
  };
  const invalidateFailedPluginAuthInvocation = (
    pluginId: string,
    generationId: string,
    invocationEpoch: number,
  ): void => {
    const invalidated = pluginRuntime.invalidateFailedPluginAuthInvocation(
      pluginId,
      generationId,
      invocationEpoch,
    );
    if (invalidated.invalidatedAccountHash !== undefined) {
      revokeInvalidatedPluginAccount(
        pluginId,
        invalidated.invalidatedAccountHash,
        invalidated.invalidatedAccountGenerationId,
      );
    }
  };
  const invokePluginTool = async (
    toolName: string,
    payload: unknown,
    context: PluginToolInvocationContext,
  ): Promise<unknown> => {
    // Preserve ambient effective origin across nested dispatch; untrusted app roots can never become trusted UI.
    return runWithInvocationOrigin(context.origin, context.parentOrigin, async () => {
      const effectiveOrigin = currentInvocationOrigin() ?? context.origin;
      const ownerPluginId = context.ownerPluginId;
      const ownerGenerationId = context.ownerGenerationId;
      const invocationSessionId = pluginInvocationSessionId(context);
      const appSessionId =
        context.appInvocation?.sessionId ?? invocationSessionId;
      const activeGenerationForInvocation = ownerPluginId
        ? ctx.pluginBundleLifecycle?.getActive(ownerPluginId)
        : undefined;
      const activeManifestForInvocation =
        activeGenerationForInvocation &&
        activeGenerationForInvocation.generationId === ownerGenerationId
          ? activeGenerationForInvocation.manifest
          : undefined;
      const invocationManifestTool = activeManifestForInvocation?.tools.find(
        (candidate) => candidate.name === toolName,
      );
      const manifestAuthToolKind =
        activeManifestForInvocation?.auth?.statusTool === toolName
          ? "status" as const
          : activeManifestForInvocation?.auth?.loginTool === toolName
            ? "login" as const
            : activeManifestForInvocation?.auth?.logoutTool === toolName
              ? "logout" as const
              : undefined;
      if (manifestAuthToolKind && !context.authToolKind) {
        throw new Error(
          "manifest auth Tool requires host-pinned trusted-panel provenance",
        );
      }
      if (
        context.authToolKind &&
        (
          !ownerPluginId ||
          !ownerGenerationId ||
          effectiveOrigin !== "ui" ||
          context.authToolKind !== manifestAuthToolKind
        )
      ) {
        throw new Error(
          "host-pinned plugin auth provenance does not match the active manifest",
        );
      }
      // Claim auth publication order before awaiting so newer invocations supersede older completions.
      const authInvocation = context.authToolKind && ownerPluginId && ownerGenerationId
        ? pluginRuntime.beginPluginAuthInvocation(
            ownerPluginId,
            ownerGenerationId,
            toolName,
            appSessionId,
          )
        : undefined;
      if (context.authToolKind && !authInvocation) {
        throw new Error("plugin auth generation changed before transition admission");
      }
      if (
        ownerPluginId &&
        ownerGenerationId &&
        authInvocation?.invalidatedAccountHash !== undefined
      ) {
        revokeInvalidatedPluginAccount(
          ownerPluginId,
          authInvocation.invalidatedAccountHash,
          authInvocation.invalidatedAccountGenerationId,
        );
      }
      const appOnlyRuntimeInvocation = isAppOnlyRuntimeInvocation(
        pluginRuntime,
        toolName,
        context,
        effectiveOrigin,
      );
      const governedAuthInvocation =
        authInvocation !== undefined &&
        !appOnlyRuntimeInvocation &&
        invocationManifestTool?._meta?.["ai.agent-connector.ave/operationPolicy"] !== undefined;
      if (authInvocation && !appOnlyRuntimeInvocation && !governedAuthInvocation) {
        throw new Error(
          "plugin auth invocation reached executor without an operation policy",
        );
      }
      const authTransitionStartedAt = Date.now();
      const authAdmissionController = new AbortController();
      let authAdmissionTimer: ReturnType<typeof setTimeout> | undefined;
      let authTransitionLease:
        | Awaited<ReturnType<
          typeof pluginOperationGrants.acquireAccountTransitionLease
        >>
        | undefined;
      if (
        appOnlyRuntimeInvocation &&
        ownerPluginId &&
        ownerGenerationId &&
        authInvocation?.accountTransitionScopeHash
      ) {
        authAdmissionTimer = setTimeout(
          () => authAdmissionController.abort(),
          TOOL_TIMEOUT_POLICY.globalCeilingMs,
        );
        authAdmissionTimer.unref?.();
        try {
          authTransitionLease =
            await pluginOperationGrants.acquireAccountTransitionLease(
              {
                ownerPluginId,
                generationId: ownerGenerationId,
                appSessionId:
                  context.appInvocation?.sessionId ?? invocationSessionId,
                accountScopeHash:
                  authInvocation.accountTransitionScopeHash,
              },
              authAdmissionController.signal,
            );
        } catch (error) {
          if (authInvocation && ownerPluginId && ownerGenerationId) {
            invalidateFailedPluginAuthInvocation(
              ownerPluginId,
              ownerGenerationId,
              authInvocation.epoch,
            );
          }
          if (
            error instanceof PluginOperationExecutionLeaseAbortedError &&
            authAdmissionController.signal.aborted
          ) {
            throw new Error(
              `plugin auth transition exceeded global ceiling ` +
              `(${TOOL_TIMEOUT_POLICY.globalCeilingMs}ms): ${toolName}`,
            );
          }
          throw error;
        } finally {
          if (authAdmissionTimer) clearTimeout(authAdmissionTimer);
        }
      }
      const authHandlerCeilingMs = authTransitionLease
        ? Math.max(
            1,
            TOOL_TIMEOUT_POLICY.globalCeilingMs -
              (Date.now() - authTransitionStartedAt),
          )
        : undefined;
      const authInvocationEpoch = authInvocation?.epoch;
      if (appOnlyRuntimeInvocation) {
        let releaseAuthTransitionDeferred = false;
        let admission: ReturnType<typeof admitToolInvocation> | undefined;
        try {
          // Admission ends at handler entry: the bypass has no audit obligation for the join to wait on.
          if (toolInvocationsSealed()) throw new HostExitAbortError();
          const admitted = admitToolInvocation(toolName);
          admission = admitted;
          if (authInvocation && ownerPluginId && ownerGenerationId) {
            const exactGeneration =
              ctx.pluginBundleLifecycle?.getActive(ownerPluginId);
            if (exactGeneration?.generationId !== ownerGenerationId) {
              throw new Error(
                "plugin auth generation changed before handler entry",
              );
            }
          }
          // The runtime owns the bypass ceiling; this trusted-panel branch still enforces activation constraints.
          const result = await dispatchAppOnlyRuntimeInvocation(
            pluginRuntime,
            toolName,
            toPluginToolInput(payload),
            context,
            authHandlerCeilingMs,
            () => {
              admitted.signal.throwIfAborted();
              authTransitionLease?.assertAuthorized();
              admitted.settle();
            },
          );
          if (context.ownerPluginId && context.ownerGenerationId) {
            observePluginAuthResult(
              context.ownerPluginId,
              context.ownerGenerationId,
              toolName,
              result,
              authInvocationEpoch,
            );
          }
          return result;
        } catch (error) {
          if (authInvocation && ownerPluginId && ownerGenerationId) {
            invalidateFailedPluginAuthInvocation(
              ownerPluginId,
              ownerGenerationId,
              authInvocation.epoch,
            );
          }
          if (
            authTransitionLease &&
            isPluginRuntimeDetachedOperationError(error)
          ) {
            releaseAuthTransitionDeferred = true;
            void error.settlement.then(
              () => authTransitionLease.release(),
              () => authTransitionLease.release(),
            );
          }
          throw error;
        } finally {
          admission?.settle();
          if (!releaseAuthTransitionDeferred) {
            authTransitionLease?.release();
          }
        }
      }

      const appInvocation = context.appInvocation;
      const activeGeneration = activeGenerationForInvocation;
      const invocationGeneration = ownerPluginId && context.ownerGenerationId &&
        activeGeneration?.generationId === context.ownerGenerationId
        ? activeGeneration
        : undefined;
      const manifest = invocationGeneration?.manifest;
      const account = governedAuthInvocation
        ? authInvocation?.operationAccount
        : ownerPluginId && context.ownerGenerationId
          ? resolvePluginOperationAccount(
              pluginRuntime,
              manifest,
              ownerPluginId,
              context.ownerGenerationId,
            )
          : undefined;
      const appOrigin = effectiveOrigin === "ui" || effectiveOrigin === "mcp-app";
      const pluginOperation = ownerPluginId &&
        manifest &&
        invocationGeneration &&
        account &&
        (!appOrigin || appInvocation)
        ? {
            ownerVersion: manifest.version,
            generationId: invocationGeneration.generationId,
            appSessionId: appInvocation?.sessionId ?? invocationSessionId,
            ...account,
            appGrantRequired: appOrigin,
            ...(appInvocation?.operationGrantToken
              ? { grantToken: appInvocation.operationGrantToken }
              : {}),
          }
        : undefined;
      let governedAuthLifecycleSettled = false;
      let completeGovernedAuthFailure: ((reason: unknown) => void) | undefined;
      let pluginAuthLifecycle: HostPluginAuthLifecycle | undefined;
      if (governedAuthInvocation) {
        if (
          !authInvocation ||
          !ownerPluginId ||
          !ownerGenerationId ||
          !manifest ||
          !pluginOperation
        ) {
          if (authInvocation && ownerPluginId && ownerGenerationId) {
            invalidateFailedPluginAuthInvocation(
              ownerPluginId,
              ownerGenerationId,
              authInvocation.epoch,
            );
          }
          throw new Error(
            "governed plugin auth invocation lost its exact operation identity",
          );
        }
        const completeFailure = (_reason: unknown): void => {
          if (governedAuthLifecycleSettled) return;
          governedAuthLifecycleSettled = true;
          invalidateFailedPluginAuthInvocation(
            ownerPluginId,
            ownerGenerationId,
            authInvocation.epoch,
          );
        };
        const completeSuccess = (result: unknown): void => {
          if (governedAuthLifecycleSettled) return;
          try {
            observePluginAuthResult(
              ownerPluginId,
              ownerGenerationId,
              toolName,
              result,
              authInvocation.epoch,
            );
            governedAuthLifecycleSettled = true;
          } catch (error) {
            completeFailure(error);
            throw error;
          }
        };
        completeGovernedAuthFailure = completeFailure;
        pluginAuthLifecycle = {
          binding: {
            pluginId: ownerPluginId,
            generationId: ownerGenerationId,
            toolName,
            appSessionId,
            accountScopeHash: authInvocation.operationAccount.accountScopeHash,
          },
          beforeHandler: (principal, domainKey) => {
            if (
              !domainKey ||
              principal.ownerPluginId !== ownerPluginId ||
              principal.generationId !== ownerGenerationId ||
              principal.appSessionId !== appSessionId ||
              principal.accountScopeHash !== authInvocation.operationAccount.accountScopeHash ||
              principal.accountHash !== authInvocation.operationAccount.accountHash
            ) {
              throw new Error(
                "governed plugin auth lifecycle principal does not match its admission",
              );
            }
            if (
              ctx.pluginBundleLifecycle?.getActive(ownerPluginId)?.generationId !==
              ownerGenerationId
            ) {
              throw new Error(
                "plugin auth generation changed before handler entry",
              );
            }
          },
          completeSuccess,
          completeFailure,
        };
      }

      try {
        const [result] = await pluginSurfaceExecutor.executeAll(
          [{
            id: randomUUID(),
            name: toolName,
            input: toPluginToolInput(payload),
          }],
          {
            // Keep review and breaker scope independent of card attribution.
            sessionId: invocationSessionId,
            abortSignal: surroundingSwitchOff(),
            ...(pluginAuthLifecycle ? { pluginAuthLifecycle } : {}),
            permissionContext: pluginSurfacePermissionScope.createPermissionContext(context, {
              // Effective origin selects approval handling: foreground may prompt; headless directory access fails closed.
              // Untrusted app cards may prompt through governed execution but never receive the panel bypass.
              // Bare plugin origin remains a fail-closed headless default for nested producers.
              headless: effectiveOrigin === "plugin",
              ...(effectiveOrigin === "plugin" ? {} : { unattributedApproval: true as const }),
              trustOrigin: "plugin-emitted",
              ...(context.ownPage && invocationGeneration && ownerPluginId
                ? { extensionPage: { pluginId: ownerPluginId, generationId: invocationGeneration.generationId } }
                : {}),
              ...(pluginOperation ? { pluginOperation } : {}),
              ...(context.expectedMcpServerId
                ? { expectedMcpServerId: context.expectedMcpServerId }
                : {}),
            }),
          },
        );
        if (!result) {
          throw new Error(`Plugin tool '${toolName}' produced no executor result`);
        }
        if (result.is_error) {
          throw new Error(result.content);
        }
        if (governedAuthInvocation && !governedAuthLifecycleSettled) {
          throw new Error(
            "governed plugin auth executor omitted terminal lifecycle settlement",
          );
        }
        if (Object.prototype.hasOwnProperty.call(result, "rawResult")) {
          if (!governedAuthInvocation && ownerPluginId && context.ownerGenerationId) {
            observePluginAuthResult(
              ownerPluginId,
              context.ownerGenerationId,
              toolName,
              result.rawResult,
              authInvocationEpoch,
            );
          }
          return result.rawResult;
        }
        if (!governedAuthInvocation && ownerPluginId && context.ownerGenerationId) {
          observePluginAuthResult(
            ownerPluginId,
            context.ownerGenerationId,
            toolName,
            result.content,
            authInvocationEpoch,
          );
        }
        return result.content;
      } catch (error) {
        completeGovernedAuthFailure?.(error);
        throw error;
      }
    });
  };
  lateBinding.pluginToolInvokerRef.fn = invokePluginTool;
  pluginRuntime.setToolInvocationDelegate(invokePluginTool);

  ctx.requestPluginOperationGrant = async ({
    pluginId,
    toolName,
    input,
    appSessionId,
    origin = "ui",
    expectedGenerationId,
    pagePluginId,
  }) => {
    // A closed audit has no row left for the denial; refuse instead of admitting.
    const admission = admitToolInvocationWhileOpen(toolName);
    if (!admission) throw new HostExitAbortError();
    try {
      const lifecycle = ctx.pluginBundleLifecycle;
      if (!lifecycle) {
        throw new Error("[plugin-operation-policy] active plugin generation is missing");
      }
      const generationLease = expectedGenerationId
        ? requireExtensionGeneration(await lifecycle.acquireExact(pluginId, expectedGenerationId))
        : await lifecycle.acquire(pluginId);
      try {
        return await lifecycle.runWithLease(generationLease, async () => {
          const activeGeneration = generationLease.generation;
          const manifest = activeGeneration.state.runtime.manifest;
          const authOperationAccount = pluginRuntime.getPluginAuthOperationAccount(
            pluginId,
            activeGeneration.generationId,
            toolName,
            appSessionId,
          );
          if (authOperationAccount && origin === "mcp-app") {
            throw new Error(
              "[plugin-operation-policy] manifest auth tools are reserved for the trusted panel",
            );
          }
          const account = authOperationAccount ?? resolvePluginOperationAccount(
            pluginRuntime,
            manifest,
            pluginId,
            activeGeneration.generationId,
          );
          if (!account) {
            throw new Error("[plugin-operation-policy] fresh authenticated account status is required");
          }
          const principal = {
            ownerPluginId: pluginId,
            ownerVersion: manifest.version,
            generationId: activeGeneration.generationId,
            appSessionId,
            ...account,
          };
          const inspected = pluginSurfaceExecutor.inspectPluginOperationGrant({
            toolName,
            input,
            principal,
            origin,
          });
          const governedTool = toolRegistry.findByName(toolName);
          if (!governedTool) {
            throw new Error(`[plugin-operation-policy] governed plugin tool '${toolName}' disappeared`);
          }
          const ownPageCall = origin === "mcp-app" && expectedGenerationId !== undefined && pagePluginId !== undefined
            && isOwnExtensionPageTool(governedTool, { pluginId: pagePluginId, generationId: activeGeneration.generationId });
          const cardSignal = generationLease.switchedOff
            ? AbortSignal.any([admission.signal, generationLease.switchedOff])
            : admission.signal;
          const askPerson = async (): Promise<{ denialReason?: string; answer: ReturnType<typeof admitApprovalAnswer> }> => {
            const card = {
              id: randomUUID(),
              category: "tool",
              kind: "tool",
              allowedChoices: ["allow-once", "deny-once"],
              durableApprovalRecordAllowed: false,
              toolName,
              toolCategory: "write",
              args: inspected.approvalArgs,
              reason: `Plugin '${pluginId}' requests one execution of '${inspected.operation}'`,
              // Display data only: the card words this code in the person's language; the English text above is for the audit rows.
              reasonCode: "plugin-operation",
              source: "plugin",
              sourcePluginId: pluginId,
              approvalScope: `operation:${inspected.operation}`,
              trustOrigin: "user-keyboard",
              createdAt: Date.now(),
              forceExplicit: true,
              abortSignal: cardSignal,
            } satisfies ApprovalRequestInput;
            const approvalPort: Pick<ApprovalPort, "requestAndWait"> = approvalGate;
            const decision = await approvalPort.requestAndWait(card);
            let answer: ReturnType<typeof admitApprovalAnswer>;
            let denialReason: string | undefined;
            try {
              answer = admitApprovalAnswer(decision, { requestId: card.id, toolName: card.toolName, toolUseId: undefined });
              if (approvalFailureKind(decision) === "denied") {
                denialReason = "plugin operation grant denied by user";
              } else if (isHostExitAbort(admission.signal.reason) && abortSupersedesApprovalDecision(admission.signal, decision)) {
                denialReason = "host-shutdown";
              } else if (answer?.choice !== "allow-once") {
                denialReason = isHostApprovalCancelledDecision(decision) && decision.rememberPattern !== undefined
                  ? maskSensitiveData(decision.rememberPattern).masked : hostApprovalDenialReason(decision) ?? "approval rejected by host";
              }
            } catch {
              denialReason = "approval rejected by host";
            }
            return { answer, ...(denialReason === undefined ? {} : { denialReason }) };
          };
          // The owner's rule for an extension page's own tools asks nothing here; the grant itself is still bound and spent once.
          const { answer, denialReason } = ownPageCall ? { answer: undefined, denialReason: undefined } : await askPerson();
          if (denialReason !== undefined || !ownPageCall && answer?.choice !== "allow-once") {
            const reason = denialReason ?? "approval rejected by host";
            await appendToolInvocationAudit({
              decision: "deny",
              ts: new Date().toISOString(),
              auditId: randomUUID(),
              tool: toolName,
              source: "plugin",
              category: governedTool.category,
              denyReasons: [{ reason, source: "plugin-operation-grant" }],
              trustOrigin: answer?.decision === "deny" ? answer.trustOrigin : "unknown",
              pluginOperation: {
                pluginId,
                operation: inspected.operation,
                outcome: "denied",
              },
            });
            throw new Error(`[plugin-operation-policy] operation grant denied (${reason})`);
          }
          const recheckedAccount = authOperationAccount
            ? pluginRuntime.getPluginAuthOperationAccount(
                pluginId,
                activeGeneration.generationId,
                toolName,
                appSessionId,
              )
            : resolvePluginOperationAccount(
                pluginRuntime,
                manifest,
                pluginId,
                activeGeneration.generationId,
              );
          if (
            !recheckedAccount ||
            recheckedAccount.accountScopeHash !== account.accountScopeHash ||
            recheckedAccount.accountHash !== account.accountHash
          ) {
            throw new Error(
              "[plugin-operation-policy] operation identity changed before grant issuance",
            );
          }
          const ttlMs = 60_000;
          const issued = pluginSurfaceExecutor.issueInspectedPluginOperationGrant({
            toolName,
            principal,
            inspected,
            ttlMs,
          });
          try {
            await appendToolInvocationAudit({
              decision: "allow",
              ts: new Date().toISOString(),
              auditId: randomUUID(),
              tool: toolName,
              source: "plugin",
              category: governedTool.category,
              trustOrigin: answer?.trustOrigin ?? "plugin-emitted",
              pluginOperation: {
                pluginId,
                operation: inspected.operation,
                outcome: "issued",
                grantId: issued.grantId,
              },
            });
          } catch (error) {
            pluginSurfaceExecutor.revokePluginOperationSession(appSessionId);
            throw error;
          }
          if (cardSignal.aborted) {
            const switchedOff = isExtensionSwitchedOffAbort(cardSignal.reason);
            pluginSurfaceExecutor.revokePluginOperationSession(appSessionId);
            await appendToolInvocationAudit({
              decision: "deny",
              ts: new Date().toISOString(),
              auditId: randomUUID(),
              tool: toolName,
              source: "plugin",
              category: governedTool.category,
              denyReasons: [{ reason: switchedOff ? "extension switched off" : "host-shutdown", source: "plugin-operation-grant" }],
              trustOrigin: "unknown",
              pluginOperation: {
                pluginId,
                operation: inspected.operation,
                outcome: "denied",
                grantId: issued.grantId,
              },
            });
            throw new Error(`[plugin-operation-policy] operation grant cancelled by ${switchedOff ? "the extension's switch-off" : "host shutdown"}`);
          }
          return {
            operationGrantToken: issued.token,
            grantId: issued.grantId,
            expiresAt: Date.now() + ttlMs,
          };
        });
      } finally {
        generationLease.release();
      }
    } finally {
      admission.settle();
    }
  };
  ctx.revokePluginOperationGeneration = (pluginId, generationId) => {
    pluginSurfaceExecutor.revokePluginOperationGeneration(pluginId, generationId);
  };
  ctx.revokePluginOperationSession = (appSessionId) => {
    pluginSurfaceExecutor.revokePluginOperationSession(appSessionId);
  };

  ctx.hookRunner = hookRunner;
  ctx.scriptHookManager = scriptHookManager;
}
