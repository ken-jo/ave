import { getPolicyHome } from "../../shared/policy-home.js";
import { placesBeyondLinuxLimit } from "../../permissions/linux-saved-file-denies.js";
import { placesBeyondWindowsLimit } from "../../permissions/windows-closed-files.js";
import { seatbeltHoldsFileDeny } from "../../permissions/seatbelt-profile.js";
import { posixPolicyLookups } from "../../permissions/mxc-posix.js";
import { isolatedFileDenies, savedFileDenies } from "../../permissions/rules/scoped-rule-matcher.js";
import { desktopCalls, desktopProxy, wireObject } from "../../boot/desktop-loopback.js";
import { createCoreChannels, createCoreCommands, GESTURE_REFUSED } from "../core-command.js";
import { announcePermissionChange } from "../permission-changes.js";
import { connectionOf, isRemoteSurface, type SurfaceRef } from "../../permissions/approval-surface-registry.js";
import { conversationShellRouteStatus } from "../../permissions/conversation-shell-route-status.js";
import { surfaceForContents } from "../../main/approval-surfaces.js";
import { isWindowsPathKindHelperUnavailable, RESTART } from "../../shared/windows-paths/path-kind-errors.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
import { attestNativeInput, securitySettingsGestures, type SecuritySettingsDecision } from "../security-settings-gesture.js";
import { isSecuritySettingsPatch } from "../../shared/security-settings.js";
import { broadcastSettingsSnapshot, rendererSettingsSnapshot } from "./settings.js";
/** Permissions domain IPC handlers. Covers: ave:permission:*, ave:approval:*, ave:policy:* */
import { isBrowserSiteChoice, isExtensionStartChoices } from "../../shared/permissions-events.js";
import { ipcMain, session, type IpcMainInvokeEvent } from "electron";
import { formatRuleSpecifier, isRuleSpecifier, parseRuleSpecifier } from "../../permissions/rules/rule-specifier.js";
import { validatePermissionRule } from "../../permissions/rules/rule-files.js";
import { createCardAnswerRecorder, payloadRecord } from "../../permissions/approval-record.js";
import { loadPolicy, savePolicy, validatePolicyPatch, PolicyWriteError } from "../../permissions/policy-store.js";
import { isPolicyUserEditable } from "../../shared/policy-editability.js";
import { admitApprovalAnswer, type AnsweredRecord, type ApprovalDecision } from "../../permissions/approval-gate.js";
import { PERMISSIONS } from "../../shared/ipc-channels.js";
import {
  UPSTREAM_PROXY_CREDENTIALS_SECRET,
  type ProxyCheckResult,
  UPSTREAM_PROXY_MODES,
  type UpstreamProxySettings,
  type UpstreamProxyView,
} from "../../shared/upstream-proxy.js";

/** The destination the Settings diagnostic line resolves. */
const UPSTREAM_PROXY_DIAGNOSTIC_URL = "https://example.com/";

// The name and password a save leaves in place: `undefined` keeps what is stored, `null` removes it. The page never holds the stored password, so a new name alone keeps it.
function enteredCredentials(
  body: { username?: unknown; password?: unknown }, stored: { username: string; password: string; origin: string } | null, origin: string,
): { username: string; password: string } | null | undefined | "invalid" {
  const { username, password } = body;
  if (username === undefined && password === undefined) return undefined;
  if (typeof username !== "string" || username.length > 1024) return "invalid";
  if (password !== undefined && (typeof password !== "string" || password.length > 1024)) return "invalid";
  if (username === "") return password ? "invalid" : null;
  const current = stored?.origin === origin ? stored : undefined;
  // An unchanged name on a new address: the caller drops what belonged to the earlier proxy and says so.
  if (password === undefined && stored?.username === username) return undefined;
  // A user name without a password is a valid sign-in for some proxies.
  return { username, password: password ?? current?.password ?? "" };
}
import { errorMessage } from "../../shared/error-message.js";
import { getAveHomePrivacyDiagnostic } from "../../shared/ave-home.js";
import { approveAveHomeTrustItems, AveHomeTrustReviewError, getAveHomeTrustReview, removeAveHomeTrustItem, repairAveHomeTrustItemAccess, setAveHomeTrustReviewChangeListener, type AveHomeTrustReviewView } from "../../shared/ave-home-trust.js";
import { approveHomeTrustAndRefreshAgents } from "../../main/seed-ave-home-docs.js";
import { AveHomeConfigurationNotOwnerError } from "../../shared/ave-home-configuration-access.js";
import { isDamagedAveHomeInput } from "../../plugins/registry.js";
import { isDamagedRulesFile } from "../../permissions/rules/rule-files.js";
import { envForcedValueForSettingsPath, resolveEnvBackedBoolean } from "../../shared/env-backed-settings.js";
import {
  isUserOwnedSurfaceChoice,
  type PermissionReviewSuggestionPayload,
  type PermissionReviewSuggestionReason,
  type ScopedPermissionRule,
} from "../../shared/permissions-events.js";
import {
  validateHostRendererSender,
  UNAUTHORIZED_FRAME,
  auditUnauthorized,
} from "../gated.js";
import { buildApprovalScopeOptions } from "../../permissions/approval-scope-options.js";
import type { ApprovalRequestFacts } from "../../permissions/reviewer/approval-sentence-selector.js";
import { sendToWebContents } from "../safe-send.js";
import { findSessionMainWindowContents } from "../../main/app-state.js";
import type { ConversationShellRouteResult } from "../../shared/conversation-shell-route.js";
import { isValidSessionId } from "../../shared/session-id.js";
import { getWorkspaceRootLifecycle } from "../../permissions/workspace-root-lifecycle.js";
import { createLogger } from "../../lib/logger.js";
import type { IpcDeps } from "../types.js";
import type {
  PermissionDirCommand,
  PermissionReviewerCommand,
} from "../../permissions/permission-slash.js";
import {
  revokeApprovalByKey,
  listApprovals,
  listSessionApprovals,
} from "../../permissions/user-approval-store.js";
import { isEgressGrantNetwork } from "../../shared/egress-grant-scopes.js";
import type {
  SandboxRuntimeCapabilityInfo,
  ShellSandboxStatusInfo,
} from "../../shared/sandbox-capability-info.js";
import {
  detectPluginWorkerSandboxCapability,
  detectShellSandboxCapability,
  getHostShellExecutionPlan,
  getSandboxBootOutcome,
  getContainerHolderInfo,
  getExtensionHolderReadiness,
  getContainerShellInfo,
  getWindowsSandboxSubstrate,
  getSandboxHomesUnavailable,
  isShellSandboxRequestedAtBoot,
  isPluginWorkerConfinementRequestedAtBoot,
  setSandboxStatusChangeListener,
  type SandboxCapability,
} from "../../permissions/sandbox-capability.js";
import {
  handleGetMode,
  handleSetPermissionMode,
} from "../handlers/permissions.js";

import { getHostShellExecutionPlanAuditProjection } from "../../permissions/host-shell-execution-plan.js";

const log = createLogger("ave");

function validateRulePatternInput(pattern: unknown, action: "allow" | "ask" | "deny" = "deny"): { ok: true; pattern: string } | { ok: false; error: string; message: string } {
  if (typeof pattern !== "string") {
    return { ok: false, error: "invalid-pattern", message: "pattern must be a string" };
  }
  const normalized = pattern.trim();
  if (normalized.length === 0) {
    return { ok: false, error: "invalid-pattern", message: "pattern must be non-empty" };
  }
  if (isRuleSpecifier(normalized)) {
    try {
      const spec = parseRuleSpecifier(normalized);
      // A path as Windows shows it, with backslashes, is stored as rules are written.
      if (spec.kind === "read" || spec.kind === "edit") return { ok: true, pattern: formatRuleSpecifier(spec) };
      validatePermissionRule({ pattern: normalized, action: spec.kind === "bash" && spec.gitBash !== undefined ? action : "deny" });
    } catch {
      return { ok: false, error: "invalid-pattern", message: "Invalid command rule" };
    }
    return { ok: true, pattern: normalized };
  }
  if (normalized.length > 128) {
    return { ok: false, error: "invalid-pattern", message: "pattern must not exceed 128 characters" };
  }
  if (/\s/.test(normalized)) {
    return { ok: false, error: "invalid-pattern", message: "pattern must not contain whitespace" };
  }
  return { ok: true, pattern: normalized };
}

/** Run one review action; its known refusals reach the card as their own message, and every success is audited. */
async function homeTrustAction<T extends { ok: true; detail: Record<string, unknown> }>(
  action: string,
  run: () => T | Promise<T>,
): Promise<Omit<T, "detail"> | { ok: false; error: string; message: string }> {
  let result: T;
  try {
    result = await run();
  } catch (error) {
    if (isWindowsPathKindHelperUnavailable(error)) return { ok: false, error: "helper-unavailable", message: RESTART };
    if (error instanceof AveHomeTrustReviewError) return { ok: false, error: error.code, message: error.message };
    if (error instanceof AveHomeConfigurationNotOwnerError) return { ok: false, error: "not-owner", message: error.message };
    throw error;
  }
  const { detail, ...reply } = result;
  logPermissionEvent("home_trust_action", { action: permissionLogId(action) });
  return reply;
}

function isParseError<T>(value: T | { ok: false; error: string }): value is { ok: false; error: string } {
  return "ok" in (value as Record<string, unknown>) && (value as { ok?: unknown }).ok === false;
}

function runtimeKindFromCapability(
  capability: SandboxCapability,
): SandboxRuntimeCapabilityInfo["kind"] {
  if (capability.kind === "none") return "none";
  if (
    capability.confines?.filesystem &&
    capability.confines.process &&
    capability.confines.network
  ) {
    return "full";
  }
  return "partial";
}

function runtimeInfoFromCapability(
  capability: SandboxCapability,
): SandboxRuntimeCapabilityInfo {
  const kind = runtimeKindFromCapability(capability);
  return {
    available: kind !== "none",
    kind,
    reason: capability.reason,
  };
}

/** Extension isolation as the app shows it. On Windows the boot's substrate is the answer: the scope-level capability stays
 * `none` there because reviewer decisions need evidence per process. Display only. */
function reportedExtensionIsolation(): SandboxRuntimeCapabilityInfo {
  return getWindowsSandboxSubstrate()?.extensions === "mxc"
    ? { available: true, kind: "full", reason: "Extensions run in individual containers" }
    : runtimeInfoFromCapability(detectPluginWorkerSandboxCapability());
}

const REVIEW_SUGGESTION_WINDOW_MS = 5 * 60 * 1000;
const REVIEW_SUGGESTION_REPEAT_THRESHOLD = 3;
const REVIEW_SUGGESTION_COOLDOWN_MS = 30 * 60 * 1000;

interface ApprovalAllowSample {
  at: number;
  choice: ApprovalDecision["choice"];
}

function createPermissionReviewSuggestionTracker() {
  let samples: ApprovalAllowSample[] = [];
  let lastSuggestedAt = 0;

  return {
    record(
      deps: IpcDeps,
      answer: AnsweredRecord,
    ): void {
      if (answer.decision !== "allow" || answer.toolName === "/permission mode") return;

      const pm = deps.conversationLoop.permissionManager;
      if (!pm) return;
      // Default (strict) is the only mode that still asks for ordinary work; it absorbed Allow writes (owner decision 2026-12-11).
      if (pm.getMode() !== "strict") return;

      const now = Date.now();
      samples = samples
        .filter((sample) => now - sample.at <= REVIEW_SUGGESTION_WINDOW_MS)
        .concat({ at: now, choice: answer.choice });

      if (now - lastSuggestedAt < REVIEW_SUGGESTION_COOLDOWN_MS) return;

      const allowAlwaysCount = samples.filter((sample) => sample.choice === "allow-always").length;
      const reason: PermissionReviewSuggestionReason | null =
        answer.choice === "allow-always" || allowAlwaysCount > 0
          ? "allow-always"
          : samples.length >= REVIEW_SUGGESTION_REPEAT_THRESHOLD
            ? "repeat-allow"
            : null;
      if (reason === null) return;

      lastSuggestedAt = now;
      logPermissionEvent("permission_review_suggestion", {  });
      const suggestion: PermissionReviewSuggestionPayload = {
        reason,
        allowCount: samples.length,
        allowAlwaysCount,
        threshold: REVIEW_SUGGESTION_REPEAT_THRESHOLD,
        windowMs: REVIEW_SUGGESTION_WINDOW_MS,
      };
      announcePermissionChange(deps, { change: "review-suggestion", suggestion: wireObject(suggestion) });
    },
  };
}

export function registerPermissionsHandlers(deps: IpcDeps): void {
  const { conversationLoop, approvalGate } = deps;
  // The status snapshot can change after the first renderer read (the Windows MXC start probe settles seconds after boot); push a hint on every change.
  setSandboxStatusChangeListener(() => announcePermissionChange(deps, { change: "sandbox" }));
  // A whole-home scan that finishes after boot can add a row; an open review re-reads it.
  setAveHomeTrustReviewChangeListener(() => announcePermissionChange(deps, { change: "home-trust" }));
  const reviewSuggestionTracker = createPermissionReviewSuggestionTracker();
  const isNativeApprovalFrame = (event: IpcMainInvokeEvent): boolean => {
    if (!event.sender || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame) return false;
    const windows = deps.getAppWindows?.() ?? [deps.getMainWindow()];
    return windows.some((window) => window && !window.isDestroyed() && window.webContents === event.sender);
  };

  const admitAppWindow = (event: IpcMainInvokeEvent, channel: string): boolean => {
    if (validateHostRendererSender(event) && isNativeApprovalFrame(event)) return true;
    auditUnauthorized(channel);
    return false;
  };
  const coreCommands = createCoreCommands();
  const { command } = coreCommands;
  const { handleRead, handleChange, handleAnswer, handleCommandLine } = createCoreChannels(coreCommands);
  // Windows re-read what they show: folders, rules and saved approvals can change from another window.
  const configChanged = () => announcePermissionChange(deps, { change: "config" });
  const recordCardAnswer = createCardAnswerRecorder({ approvalGate, conversationLoop, configChanged });

  /** The window may read and set only the route of the conversation it shows. */
  function admitConversationRouteRequest(event: IpcMainInvokeEvent, channel: string, sessionId: unknown) {
    if (!admitAppWindow(event, channel)) return { ok: false, error: UNAUTHORIZED_FRAME.error } as const;
    if (!isValidSessionId(sessionId) || findSessionMainWindowContents(sessionId) !== event.sender) {
      return { ok: false, error: "session-changed" } as const;
    }
    return { ok: true, sessionId } as const;
  }

  const readRoute = command(PERMISSIONS.getConversationShellRoute, ({ sessionId, surface }: { sessionId: string; surface: SurfaceRef | null }): ConversationShellRouteResult => {
    const manager = conversationLoop.permissionManager;
    if (!manager) return { ok: false, error: "conversation-shell-route-unavailable" };
    return { ok: true, status: conversationShellRouteStatus(manager, sessionId, connectionOf(surface)) };
  });
  ipcMain.handle(PERMISSIONS.getConversationShellRoute, (event, sessionId: unknown) => {
    const admitted = admitConversationRouteRequest(event, PERMISSIONS.getConversationShellRoute, sessionId);
    return admitted.ok ? readRoute({ sessionId: admitted.sessionId, surface: surfaceForContents(event.sender) }) : admitted;
  });

  const setRoute = command(PERMISSIONS.setConversationShellRoute, (
    { sessionId, route, decision }: { sessionId: string; route: "host" | "contained"; decision?: SecuritySettingsDecision },
  ): ConversationShellRouteResult => {
    const manager = conversationLoop.permissionManager;
    if (!manager) return { ok: false, error: "conversation-shell-route-unavailable" };
    const { availability } = conversationShellRouteStatus(manager, sessionId);
    if (availability !== "available") {
      return { ok: false, error: availability === "hidden" ? "conversation-shell-route-unavailable" : availability };
    }
    const surface = securitySettingsGestures.redeemSurface(decision, { channel: PERMISSIONS.setConversationShellRoute, payload: [sessionId, route] });
    if (surface instanceof Error) return { ok: false, error: "user-keyboard-required" };
    manager.setConversationShellRoute(sessionId, route, connectionOf(surface));
    return { ok: true, status: conversationShellRouteStatus(manager, sessionId, connectionOf(surface)) };
  });
  ipcMain.handle(PERMISSIONS.setConversationShellRoute, async (event, payload: unknown): Promise<ConversationShellRouteResult> => {
    const { sessionId, route, intent } = payloadRecord(payload);
    const channel = PERMISSIONS.setConversationShellRoute;
    const admitted = admitConversationRouteRequest(event, channel, sessionId);
    if (!admitted.ok) return admitted;
    if (route !== "host" && route !== "contained") return { ok: false, error: "invalid-conversation-shell-route" };
    const decision = attestNativeInput(event.sender, intent, { channel, payload: [admitted.sessionId, route] });
    const result = await setRoute({ sessionId: admitted.sessionId, route, decision });
    if (result.ok) sendToWebContents(event.sender, PERMISSIONS.conversationShellRouteChanged, result.status);
    return result;
  });

  handleRead(PERMISSIONS.getMode, () => handleGetMode(deps));

  // read-only; honest OS sandbox capability for the current platform. `available`/`kind` report the PLATFORM's potential (macOS/Linux can fully confine, Windows can partially confine filesystem + network, others cannot), NOT whether a runner
  // is currently registered; registration is verified at boot, so reporting the platform potential lets the toggle show "not available on this platform" rather than reading as unavailable merely because it's off. `enabled` separately reflects the current setting.
  handleRead(PERMISSIONS.sandboxCapability, async () => {
    const { sandboxConfinementForPlatform, describeShellSandboxStatus, sandboxBootOutcomeView } = await import(
      "../../shared/sandbox-capability-info.js"
    );
    const platform = process.platform;
    const storedShellSetting = deps.settingsService.get("features")?.osToolSandbox ?? false;
    // Must answer the same question boot answered (`shellRequested` in sandbox-init.ts), so it resolves through the registry rather than re-stating which variable forces it on.
    const enabled = resolveEnvBackedBoolean(
      "features.osToolSandbox",
      storedShellSetting,
      process.env,
      false,
    );
    const kind = platform === "darwin" || platform === "linux" || platform === "win32" ? "full" : "none";
    const available = kind !== "none";
    const potentialReason = available
      ? "Shell commands and extensions use individual containers when their routes are proven"
      : "OS sandbox is unavailable on this platform";
    // Per scope: the sandbox runtime is one runtime, but each scope is confined only when it was requested at boot, so a worker-only boot must not show shells as sandboxed (and the reverse).
    const workerRuntime = reportedExtensionIsolation();
    const boot = getSandboxBootOutcome();
    // The route a default host shell takes right now; the same plan the bash and powershell tools run under,
    // so "on" means shells are contained, not merely that the sandbox runtime is running (Windows Plan B runs shells plain).
    const shellPlan = getHostShellExecutionPlan();
    const containerShell = getContainerShellInfo();
    const containerHolder = getContainerHolderInfo();
    const extensionHolderReadiness = getExtensionHolderReadiness();
    const runtime = runtimeInfoFromCapability(platform === "darwin" || platform === "linux" || containerShell !== undefined
      ? shellPlan.capability : detectShellSandboxCapability());
    const envForced = envForcedValueForSettingsPath("features.osToolSandbox") === true;
    let shell: ShellSandboxStatusInfo;
    try {
      shell = describeShellSandboxStatus({
        platformSupported: kind !== "none",
        setting: storedShellSetting,
        envForced,
        requestedAtBoot: isShellSandboxRequestedAtBoot(),
        boot,
        shellPlanMode: shellPlan.mode,
        shellPlanFallback: shellPlan.fallbackReason,
      });
    } catch (error) {
      // The boot seal and the shell plan contradict each other; a host bug, not a user state. It is reported loudly here and on the one row
      // that depends on it; the rest of this snapshot (and every Settings section loaded beside it) still describes what the host does observe.
      const message = errorMessage(error);
      log.error("sandboxCapability: shell sandbox status contract violated: %s", message);
      logPermissionEvent("sandbox_status_contract_violation", {  }, "warn");
      shell = { state: "error", setting: storedShellSetting, envForced, causes: [] };
    }
    const privacyFailure = getAveHomePrivacyDiagnostic();
    return {
      platform,
      enabled,
      available,
      kind,
      reason: potentialReason,
      potentialReason,
      runtime,
      workerRuntime,
      workerRestartPending: boot !== null && resolveEnvBackedBoolean(
        "features.pluginWorkerConfinement",
        deps.settingsService.get("features")?.pluginWorkerConfinement ?? false,
        process.env,
        false,
      ) !== isPluginWorkerConfinementRequestedAtBoot(),
      ...(privacyFailure ? { homePrivacyError: {
        path: privacyFailure.failedPath ?? privacyFailure.home,
        category: privacyFailure.category,
        extraPrincipals: privacyFailure.extraPrincipals,
      } } : {}),
      // What the gate decided THIS boot. The runtime snapshot cannot stand in for it: a degraded gate never publishes a capability, so `runtime` reports the same "no OS
      // sandbox configured" it reports when the user never turned the sandbox on. Raw dependency messages stay main-side (boot log); the renderer gets the classified causes.
      boot: boot === null ? null : sandboxBootOutcomeView(boot),
      shell,
      // Windows: which substrate carries shells and extensions this boot and how strongly their egress is attributed (proxy-egress PR 9).
      windowsSubstrate: platform === "win32" ? getWindowsSandboxSubstrate() : null,
      ...(containerShell === undefined ? {} : { containerShell }),
      ...(containerHolder === undefined ? {} : { containerHolder }),
      ...(extensionHolderReadiness === undefined ? {} : { extensionHolderReadiness }),
      ...(platform === "win32" && getSandboxHomesUnavailable() ? { sandboxHomesUnavailable: true } : {}),
      shellExecutionPlan: getHostShellExecutionPlanAuditProjection(shellPlan),
      confines: sandboxConfinementForPlatform(platform, kind),
    };
  });

  handleChange(PERMISSIONS.windowsExtensionTrustRevoke, async () => {
    if (process.platform !== "win32") return { ok: false, error: "windows-extension-trust-unavailable" };
    try {
      const { revokeWindowsExtensionTrust } = await import("../../permissions/windows-extension-launch.js");
      await revokeWindowsExtensionTrust();
      return { ok: true };
    } catch {
      return { ok: false, error: "windows-extension-trust-unavailable" };
    }
  });

  // read-only, sender-frame-guarded; the shell egress grants that outlive a call (conversation, terminal tab, workspace, always), for Settings → Permissions → Network.
  handleRead(PERMISSIONS.egressGrantsList, async () => {
    const { listEgressGrants } = await import("../../permissions/egress-runtime.js");
    try {
      return { ok: true as const, grants: await listEgressGrants() };
    } catch (error) {
      return { ok: false as const, error: "egress-grant-store-unreadable", message: errorMessage(error) };
    }
  });

  // MUTATING (sender-frame-guarded + user-keyboard intent): revoke one shell egress grant. The payload names it exactly; anything else is refused.
  handleChange(PERMISSIONS.egressGrantRevoke, async (body) => {
    const { scope, origin, host, port, projectRoot, sessionId, network } = body;
    if (network !== undefined && !isEgressGrantNetwork(network)) {
      return { ok: false, error: "invalid-egress-grant-destination", message: "revoke: invalid network class" };
    }
    if (scope !== "session" && scope !== "project" && scope !== "always") {
      return { ok: false, error: "invalid-egress-grant-scope", message: "revoke: scope must be session, project or always" };
    }
    if (typeof host !== "string" || host.length === 0 || typeof port !== "number" || !Number.isInteger(port)) {
      return { ok: false, error: "invalid-egress-grant-destination", message: "revoke: host and port are required" };
    }
    if (scope === "project" ? typeof projectRoot !== "string" : projectRoot !== undefined) {
      return { ok: false, error: "invalid-egress-grant-project", message: "revoke: a project grant names its projectRoot, no other grant does" };
    }
    if (scope === "session" ? typeof sessionId !== "string" || sessionId.length === 0 : sessionId !== undefined) {
      return { ok: false, error: "invalid-egress-grant-session", message: "revoke: a session grant names its sessionId, no other grant does" };
    }
    if (body.tabId !== undefined) {
      return { ok: false, error: "invalid-egress-grant-tab", message: "revoke: tabId is not supported for network grants" };
    }
    const persistent = scope === "project" || scope === "always";
    if (persistent
      ? (scope === "project" ? origin !== "shell" : origin !== "shell" && origin !== "terminal")
      : origin !== undefined) {
      return { ok: false, error: "invalid-egress-grant-origin", message: "revoke: a project or always grant names its origin (shell, or terminal for always), no other grant does" };
    }
    const destination = { host, port, ...(network === undefined ? {} : { network }) };
    const { revokeEgressGrant } = await import("../../permissions/egress-runtime.js");
    try {
      const { removed, closed, durabilitySyncFailed } = await revokeEgressGrant(
        scope === "session" ? { scope, sessionId: sessionId as string, ...destination }
        : scope === "project" ? { scope, origin: "shell", projectRoot: projectRoot as string, ...destination }
        : { scope, origin: origin as "shell" | "terminal", ...destination },
      );
      logPermissionEvent("egress_grant_revoked", { scope, removed, closed, durabilitySyncFailed });
      // A removal that landed is a completed revoke; the failed sync is reported beside it, not as a failure.
      if (!removed) return { ok: false, error: "not-found", message: "revoke: no such grant" };
      return durabilitySyncFailed ? { ok: true, durabilitySyncFailed } : { ok: true };
    } catch (error) {
      return { ok: false, error: "egress-grant-store-unreadable", message: errorMessage(error) };
    }
  });

  // Upstream proxy (owner decision 2026-10-20). Main-owned setting: these two handlers are its only reader
  // and writer for the renderer, and neither ever returns a credential value (only whether one is stored).
  const upstreamProxyView = async (): Promise<UpstreamProxyView> => {
    const { describeUpstreamProxy, parseProxyUrl, proxyCredentialsRejected, readProxyCredentials, upstreamProxyDeps } = await import("../../permissions/upstream-proxy.js");
    const routerDeps = upstreamProxyDeps(deps.settingsService, desktopProxy((url) => session.defaultSession.resolveProxy(url)));
    const settings = deps.settingsService.get("upstreamProxy");
    const address = parseProxyUrl(settings.manualUrl);
    const stored = await readProxyCredentials(deps.settingsService);
    return {
      settings,
      // Only credentials that would be sent count: bound to the manual proxy as it is now.
      hasCredentials: stored !== null && stored.origin === settings.manualUrl,
      ...(stored?.origin === settings.manualUrl ? { username: stored.username } : {}),
      ...(address.ok && stored?.origin === settings.manualUrl && proxyCredentialsRejected(address.host, address.port, stored) ? { passwordHeldBack: true as const } : {}),
      diagnostic: await describeUpstreamProxy(routerDeps, UPSTREAM_PROXY_DIAGNOSTIC_URL),
    };
  };

  handleRead(PERMISSIONS.watchedQuarantineList, async () => {
    const { listWatchedQuarantine } = await import("../../permissions/windows-watched-rows.js");
    try { return { ok: true as const, entries: listWatchedQuarantine() }; }
    catch (error) { return { ok: false as const, error: "watched-quarantine-unreadable", message: errorMessage(error) }; }
  });

  handleChange(PERMISSIONS.watchedQuarantineRestore, async (body) => {
    const { slot, index } = body;
    if (typeof slot !== "string" || typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      return { ok: false, error: "invalid-watched-quarantine-entry", message: "restore: slot and index are required" };
    }
    const { restoreWatchedQuarantine } = await import("../../permissions/windows-watched-rows.js");
    try {
      const { restored } = await restoreWatchedQuarantine(slot, index);
      logPermissionEvent("watched_quarantine_restored", { slot: permissionLogId(slot, "quarantine-slot"), index });
      return { ok: true as const, restored };
    } catch (error) {
      return { ok: false as const, error: "watched-quarantine-restore-failed", message: errorMessage(error) };
    }
  });

  handleRead(PERMISSIONS.upstreamProxyGet, async () => {
    return upstreamProxyView();
  });

  // This setter redirects all of Ave's traffic, so it also requires the main frame of one of Ave's own windows (the approvalRespond rule).
  handleChange(PERMISSIONS.upstreamProxySet, async (body) => {
    const { basicAuthorization, clearRejectedProxyCredentials, markProxyCredentialsRejected, parseProxyUrl, proxyOrigin, readProxyCredentials } = await import("../../permissions/upstream-proxy.js");
    const { normalizeUpstreamProxy } = await import("../../data/settings-normalization.js");
    const next = deps.settingsService.get("upstreamProxy");
    if (body.mode !== undefined) {
      if (typeof body.mode !== "string" || !(UPSTREAM_PROXY_MODES as readonly string[]).includes(body.mode)) {
        return { ok: false, error: "invalid-upstream-proxy-mode", message: "upstream proxy: mode must be system or manual" };
      }
      next.mode = body.mode as UpstreamProxySettings["mode"];
    }
    if (body.resolvesNames !== undefined) {
      if (typeof body.resolvesNames !== "boolean") {
        return { ok: false, error: "invalid-upstream-proxy-resolves-names", message: "upstream proxy: resolvesNames must be a boolean" };
      }
      next.resolvesNames = body.resolvesNames;
    }
    if (body.bypass !== undefined) {
      if (typeof body.bypass !== "string" || body.bypass.length > 8192) {
        return { ok: false, error: "invalid-upstream-proxy-bypass", message: "upstream proxy: the bypass list must be text of at most 8192 characters" };
      }
      next.bypass = body.bypass;
    }
    let credentials: { username: string; password: string } | undefined;
    if (body.manualUrl !== undefined) {
      if (typeof body.manualUrl !== "string" || body.manualUrl.length > 2048) {
        return { ok: false, error: "invalid-upstream-proxy-url", message: "upstream proxy: the URL must be text of at most 2048 characters" };
      }
      if (body.manualUrl.trim() === "") {
        next.manualUrl = "";
      } else {
        const parsed = parseProxyUrl(body.manualUrl);
        if (!parsed.ok) {
          return parsed.reason === "socks"
            ? { ok: false, error: "upstream-proxy-socks-unsupported", message: "upstream proxy: SOCKS proxies are not supported" }
            : { ok: false, error: "invalid-upstream-proxy-url", message: "upstream proxy: enter http://host:port or https://host:port" };
        }
        next.manualUrl = proxyOrigin(parsed);
        credentials = parsed.auth;
      }
    }
    if (next.mode === "manual" && next.manualUrl === "") {
      return { ok: false, error: "upstream-proxy-url-required", message: "upstream proxy: manual mode needs a proxy URL" };
    }
    const entered = enteredCredentials(body, await readProxyCredentials(deps.settingsService), next.manualUrl);
    if (entered === "invalid") {
      return { ok: false, error: "invalid-proxy-credentials", message: "upstream proxy: a password needs a user name; both are text of at most 1024 characters" };
    }
    credentials ??= entered ?? undefined;
    const proxyAddress = parseProxyUrl(next.manualUrl);
    let check: ProxyCheckResult | undefined;
    const stored = await readProxyCredentials(deps.settingsService);
    const auth = credentials ?? (entered === null || body.clearCredentials === true || stored?.origin !== next.manualUrl ? undefined : stored);
    // A save tests the password it would use, a stored one too: a mistyped one is sent once and not by every request.
    const saves = next.mode === "manual" && (body.mode !== undefined || body.manualUrl !== undefined);
    if (proxyAddress.ok && (body.checkOnly === true || (saves && auth !== undefined))) {
      const { checkProxy, proxyCheckTarget } = await import("../../main/proxy-check.js");
      check = await checkProxy(proxyAddress, auth, proxyCheckTarget(deps.settingsService.get("llm")));
      if (auth && check === "ok") clearRejectedProxyCredentials({ ...proxyAddress, auth });
      if (auth && auth === stored && check === "password-rejected") markProxyCredentialsRejected(proxyAddress.host, proxyAddress.port, basicAuthorization(auth));
      if (body.checkOnly !== true && check === "password-rejected") {
        return { ok: false, error: "proxy-password-rejected", message: "upstream proxy: the proxy did not accept the user name or password" };
      }
    }
    if (body.checkOnly === true) {
      return check === undefined
        ? { ok: false, error: "upstream-proxy-url-required", message: "upstream proxy: a check needs a proxy URL" }
        : { ok: true as const, check, view: await upstreamProxyView() };
    }
    if (body.acknowledgeWidened === true) next.widenedFrom = null;
    // Stored credentials are bound to the manual proxy's origin: entered with a URL, they are saved for that URL's origin; a URL
    // change to another host, port or scheme removes them (and says so), so the old proxy's password is never sent to the new one.
    let credentialsChange: "replaced" | "cleared" | "removed" | "unchanged" = "unchanged";
    if (credentials !== undefined) {
      await deps.settingsService.setSecret(UPSTREAM_PROXY_CREDENTIALS_SECRET, JSON.stringify({ ...credentials, origin: next.manualUrl }));
      credentialsChange = "replaced";
    } else if (body.clearCredentials === true || entered === null) {
      await deps.settingsService.deleteSecret(UPSTREAM_PROXY_CREDENTIALS_SECRET);
      credentialsChange = "cleared";
    } else {
      const storedSecret = await deps.settingsService.getSecret(UPSTREAM_PROXY_CREDENTIALS_SECRET).catch(() => null);
      if (storedSecret !== null && (stored === null || stored.origin !== next.manualUrl)) {
        await deps.settingsService.deleteSecret(UPSTREAM_PROXY_CREDENTIALS_SECRET);
        credentialsChange = "removed";
      }
    }
    // `set` notifies the boot router, which drops its cached routes.
    const saved = normalizeUpstreamProxy(next);
    if (proxyAddress.ok && credentials !== undefined) clearRejectedProxyCredentials({ ...proxyAddress, auth: credentials });
    await deps.settingsService.set("upstreamProxy", saved);
    logPermissionEvent("upstream_proxy_changed", { mode: permissionLogId(saved.mode) });
    return {
      ok: true as const,
      view: await upstreamProxyView(),
      ...(credentialsChange === "removed" ? { credentialsRemoved: true as const } : {}),
      ...(check === undefined ? {} : { check }),
    };
  }, admitAppWindow);

  handleRead(PERMISSIONS.homeTrustReview, async () => {
    const review = getAveHomeTrustReview((key, bytes) => isDamagedAveHomeInput(key, bytes) || isDamagedRulesFile(key, bytes));
    if (review === undefined) return null;
    // Report the available isolation independently of what a later extension start is allowed to do.
    return { ...review, extensionsConfined: reportedExtensionIsolation().available } satisfies AveHomeTrustReviewView;
  });

  handleChange(PERMISSIONS.homeTrustApprove, async (body) => {
    const keys = body.keys;
    if (typeof body.snapshotId !== "string"
      || (keys !== undefined && (!Array.isArray(keys) || keys.length === 0 || !keys.every((key) => typeof key === "string")))) {
      return { ok: false, error: "invalid-payload", message: "snapshotId and an optional non-empty keys list are required" };
    }
    return homeTrustAction("home_content_approved", async () => {
      const approved = await approveHomeTrustAndRefreshAgents((refresh) =>
        approveAveHomeTrustItems(body.snapshotId as string, keys as string[] | undefined, refresh));
      return { ok: true as const, approved, detail: { keys: keys ?? "all", approved } };
    });
  });

  handleChange(PERMISSIONS.homeTrustRemove, async (body) => {
    if (typeof body.snapshotId !== "string" || typeof body.key !== "string") {
      return { ok: false, error: "invalid-payload", message: "snapshotId and key are required" };
    }
    return homeTrustAction("home_content_removed", async () => {
      await removeAveHomeTrustItem(body.snapshotId as string, body.key as string);
      return { ok: true as const, detail: { key: body.key } };
    });
  });

  handleChange(PERMISSIONS.homeTrustRepairAccess, async (body) => {
    if (typeof body.snapshotId !== "string" || typeof body.key !== "string") {
      return { ok: false, error: "invalid-payload", message: "snapshotId and key are required" };
    }
    try {
      await repairAveHomeTrustItemAccess(body.snapshotId, body.key);
    } catch (error) {
      return homeTrustAction("home_content_access_repaired", () => { throw error; });
    }
    return homeTrustAction("home_content_access_repaired", () => ({ ok: true as const, detail: { key: body.key } }));
  });

  let securitySettingsWrite: Promise<unknown> = Promise.resolve();
  const saveSecuritySettings = command(PERMISSIONS.updateSecuritySettings, async (body: { patch: unknown; decision?: SecuritySettingsDecision }) => {
    // Spent on arrival: a write waiting in the queue below must not outlive the input that allowed it.
    const surface = securitySettingsGestures.redeemSurface(body.decision, { channel: PERMISSIONS.updateSecuritySettings, payload: body.patch });
    if (surface instanceof Error) {
      logPermissionEvent("security_settings_refused", { reasonCode: "user-keyboard-required" });
      return { ok: false, error: "user-keyboard-required" };
    }
    if (!isSecuritySettingsPatch(body.patch)) return { ok: false, error: "invalid-security-settings" };
    const patch = body.patch;
    const fields = { ...patch.features, ...patch.system, ...(isRemoteSurface(surface) && { from: "own-computer" }) };
    const write = securitySettingsWrite.then(async () => {
      logPermissionEvent("security_settings_changed", { phase: "requested", ...fields });
      const updated = await deps.settingsService.patch(patch.system === undefined
        ? { features: patch.features }
        : { features: patch.features, system: {
          closeBehavior: deps.settingsService.getAll().system.closeBehavior,
          ...patch.system,
        } });
      logPermissionEvent("security_settings_changed", { phase: "committed", ...fields });
      await deps.refreshSandboxNetworkConfig?.();
      await broadcastSettingsSnapshot(deps);
      return rendererSettingsSnapshot(deps.settingsService, updated, deps.isSubscriptionConnected);
    });
    // Keep later writes runnable while returning this operation's own failure to its caller.
    securitySettingsWrite = write.catch(() => undefined);
    return write;
  });
  ipcMain.handle(PERMISSIONS.updateSecuritySettings, async (event, payload: unknown) => {
    const channel = PERMISSIONS.updateSecuritySettings;
    if (!admitAppWindow(event, channel)) return UNAUTHORIZED_FRAME;
    const { patch, intent } = payloadRecord(payload);
    return saveSecuritySettings({ patch, decision: attestNativeInput(event.sender, intent, { channel, payload: patch }) });
  });

  handleChange(PERMISSIONS.setMode, async (body) => {
    return handleSetPermissionMode(deps, body.mode, {
      source: "settings-ui",
      trustOrigin: "user-keyboard",
      explicitUserAction: true,
    });
  });

  handleRead(PERMISSIONS.listRules, async () => {
    const pm = conversationLoop.permissionManager;
    if (!pm) return [];
    return pm.listPersistedRules();
  });

  handleRead(PERMISSIONS.listScopedRules, async () => {
    const pm = conversationLoop.permissionManager;
    return pm ? pm.listScopedRules() : { rules: [], errors: [] };
  });

  handleChange(PERMISSIONS.removeScopedRule, async (body) => {
    const pm = conversationLoop.permissionManager;
    if (!pm) return { ok: false, error: "no-permission-manager" };
    try {
      // Only a row enumerated by this host can name a stored project identity.
      const listed = await pm.listScopedRules();
      const row = listed.rules.find((rule) => rule.pattern === body.pattern && rule.action === body.action &&
        rule.scope === body.scope && rule.projectCwd === body.projectCwd && rule.source === body.source &&
        rule.storedFile === body.storedFile);
      if (!row) return { ok: false, error: "invalid-rule" };
      await pm.removeRulePersist(row, row.scope === "project"
        ? { kind: "project", projectCwd: row.projectCwd!, storedFile: row.storedFile! } : { kind: "user" });
      deps.toolRegistry.setDenyRules(pm.getVisibilityDenyRules());
      return { ok: true };
    } catch (error) {
      return { ok: false, error: "remove-failed", message: errorMessage(error) };
    }
  });

  handleChange(PERMISSIONS.addRule, async (body) => {
    const action = body.action;
    if (action !== "allow" && action !== "deny" && action !== "ask") {
      return { ok: false, error: "invalid-action", message: `invalid action: '${action}' (allowed: allow, deny, ask)` };
    }
    const validated = validateRulePatternInput(body.pattern, action);
    if (!validated.ok) return validated;
    const parsed: Pick<ScopedPermissionRule, "pattern" | "action"> = { pattern: validated.pattern, action };
    const pm = conversationLoop.permissionManager;
    if (!pm) return { ok: false, error: "no-permission-manager", message: "permission manager not initialized" };
    if ((await pm.listPersistedRules()).some((rule) => rule.pattern === parsed.pattern && rule.action === parsed.action)) {
      return { ok: false, error: "duplicate-rule", message: "This rule already exists" };
    }
    if (isRuleSpecifier(parsed.pattern)) {
      // The store's own check: refused prefixes, irreversible argv and wildcards outside the allowlist.
      try { validatePermissionRule({ pattern: parsed.pattern, action: parsed.action }); } catch (error) {
        return { ok: false, error: "invalid-rule", message: errorMessage(error) };
      }
      if (process.platform === "darwin" && parsed.action === "deny" && /^(?:Read|Edit)\(/u.test(parsed.pattern)
        && !isolatedFileDenies(savedFileDenies(conversationLoop.getSessionExecutionCwd(), [parsed])).every(seatbeltHoldsFileDeny)) {
        return { ok: false, error: "invalid-rule", message: "the path is too long for the isolation to hold" };
      }
    }
    try {
      if (isRuleSpecifier(parsed.pattern)) {
        await pm.addRulePersist({ pattern: parsed.pattern, action: parsed.action }, { kind: "user" });
      } else if (parsed.action === "allow") {
        await pm.addAlwaysAllowedPersist(parsed.pattern);
      } else if (parsed.action === "ask") {
        await pm.addAlwaysAskedPersist(parsed.pattern);
      } else {
        await pm.addAlwaysDeniedPersist(parsed.pattern);
      }
      deps.toolRegistry.setDenyRules(pm.getVisibilityDenyRules());
      // No explicit broadcast; PermissionManager.addAlwaysAllowed/DeniedPersist fire broadcastConfigChanged via the boot-wired setter.
      let places: number | undefined;
      if ((process.platform === "linux" || process.platform === "win32") && parsed.action === "deny" && /^(?:Read|Edit)\(.*[*?]/u.test(parsed.pattern)) {
        const project = conversationLoop.getSessionExecutionCwd();
        const denies = isolatedFileDenies(savedFileDenies(project, [parsed]));
        places = process.platform === "win32" ? await placesBeyondWindowsLimit(denies, project)
          : await placesBeyondLinuxLimit(denies, project, posixPolicyLookups(getPolicyHome(), false));
      }
      return { ok: true, rule: { pattern: parsed.pattern, action: parsed.action }, ...(places === undefined ? {} : { placesBeyondLimit: places }) };
    } catch (err) {
      return { ok: false, error: "add-failed", message: (err as Error).message };
    }
  });

  handleChange(PERMISSIONS.removeRule, async (body) => {
    const action = body.action;
    if (action !== "allow" && action !== "deny" && action !== "ask") {
      return { ok: false, error: "invalid-action", message: `invalid action: '${action}' (allowed: allow, deny, ask)` };
    }
    const validated = validateRulePatternInput(body.pattern, action);
    if (!validated.ok) return validated;
    const pm = conversationLoop.permissionManager;
    if (!pm) return { ok: false, error: "no-permission-manager", message: "permission manager not initialized" };
    try {
      await pm.removeRule(validated.pattern, action);
      deps.toolRegistry.setDenyRules(pm.getVisibilityDenyRules());
      // No explicit broadcast; PermissionManager.removeRule fires broadcastConfigChanged via the boot-wired setter.
      return { ok: true };
    } catch (err) {
      return { ok: false, error: "remove-failed", message: (err as Error).message };
    }
  });

  const answerApproval = desktopCalls.request("main", "approval/answer", async ({ decision: wireDecision, answerer }, signal) => {
    const decision = wireDecision as unknown as ApprovalDecision;
    const { requestId } = decision;
    const { surface } = answerer;
    const snapshot = approvalGate?.getRequestSnapshot?.(requestId);
    const honoredDecision = await approvalGate?.resolveWithFreshIdentity(decision.requestId, decision, { surface, frame: "main" }, signal);
    if (honoredDecision && snapshot) {
      try {
        const answer = admitApprovalAnswer(honoredDecision, { requestId: decision.requestId, toolName: snapshot.toolName, toolUseId: snapshot.toolUseId });
        if (answer) reviewSuggestionTracker.record(deps, answer);
      } catch {
        // Unbound answers cannot supply review feedback.
      }
    }
    return !!honoredDecision || !approvalGate?.hasRecentRequestedOutputResolution(requestId);
  });

  // ave:approval:request direction is main→renderer (webContents.send); no ipcMain.handle needed
  ipcMain.handle(PERMISSIONS.approvalRespond, async (e, payload: unknown) => {
    if (!admitAppWindow(e, PERMISSIONS.approvalRespond)) return UNAUTHORIZED_FRAME;
    const body = payloadRecord(payload);
    if (typeof body.requestId !== "string" ||
      body.browserSite !== undefined || body.userOwnedSurface !== undefined || body.userOwnedSurfaceReviewFallback !== undefined ||
      // The desktop card answers every start at once; a single-row answer is the remote surface's form.
      body.extensionStartRow !== undefined ||
      (body.choice !== "allow-once" && body.choice !== "allow-session" && body.choice !== "allow-always" && body.choice !== "deny-once" && body.choice !== "deny-always") ||
      (body.browserSiteChoice !== undefined && !isBrowserSiteChoice(body.browserSiteChoice)) ||
      (body.scheduleFilesOn !== undefined && typeof body.scheduleFilesOn !== "boolean") ||
      (body.extensionStartChoices !== undefined && !isExtensionStartChoices(body.extensionStartChoices)) ||
      (body.userOwnedSurfaceChoice !== undefined && !isUserOwnedSurfaceChoice(body.userOwnedSurfaceChoice))) {
      return { ok: false, error: "invalid-payload", message: "Invalid approval response" };
    }
    const decision = body as unknown as ApprovalDecision;
    const surface = surfaceForContents(e.sender);
    if (!surface) { auditUnauthorized(PERMISSIONS.approvalRespond); return UNAUTHORIZED_FRAME; }
    const accepted = await answerApproval({
      deadlineMs: Number.MAX_SAFE_INTEGER,
      decision: wireObject(decision), answerer: { surface },
    });
    return accepted ? { ok: true } : { ok: false, error: "approval-already-resolved" };
  });

  // Reloads and conversation moves recover only the live owner's signed cards.
  const pendingApprovals = command(PERMISSIONS.approvalPending, ({ surface }: { surface: SurfaceRef }) => approvalGate?.listPendingRendererRequests(surface) ?? []);
  ipcMain.handle(PERMISSIONS.approvalPending, (e) => {
    if (!admitAppWindow(e, PERMISSIONS.approvalPending)) return UNAUTHORIZED_FRAME;
    const surface = surfaceForContents(e.sender);
    return surface ? pendingApprovals({ surface }) : [];
  });

  /** Approval-sentence results are proposals only; require the user to confirm an existing pending choice and never resolve the gate here.
   * Read identity and paths from the host pending entry, not renderer claims. */
  // Only a keyboard-origin submission speaks for the user. Agent output, tool results and remote-controller text all reach the composer.
  handleChange(PERMISSIONS.approvalSentenceSelect, async (body, surface) => {
    const rawInput = typeof body.input === "string" ? body.input : "";
    const requestId = typeof body.requestId === "string" ? body.requestId : "";
    const { dispatchPermissionSlash } = await import("../../permissions/permission-slash.js");
    const outcome = dispatchPermissionSlash(rawInput, "user-keyboard");
    if (outcome.kind !== "allow") {
      return {
        ok: false,
        error: "allow-parse-error",
        message: outcome.kind === "parse-error" ? outcome.error : "input is not an /allow command",
      };
    }

    const state = approvalGate?.getApprovalSentenceState(requestId) ?? null;
    if (!state) {
      return {
        ok: false,
        error: "allow-no-pending-request",
        message: "no pending directory approval matches this request id",
      };
    }
    if (!approvalGate!.canAccessRendererRequest(requestId, surface, "desk")) return UNAUTHORIZED_FRAME;
    const options = buildApprovalScopeOptions({
      candidatePath: state.candidatePath,
      suggestedParent: state.suggestedParent,
      ...(state.allowedChoices ? { allowedChoices: state.allowedChoices } : {}),
    });
    const selector = deps.getApprovalSentenceSelector?.();
    if (!selector) {
      return {
        ok: false,
        error: "allow-selector-unavailable",
        message: "approval sentence selector is not wired",
      };
    }
    // The reasoning-blind boundary. `ApprovalRequestFacts` is a CLOSED record, so this literal is where a future disclosure would have to be typed out deliberately; adding a field to the gate snapshot cannot leak through here, because an extra key is
    // a compile error rather than a passenger. The selector re-derives the wire envelope field by field for the same reason; this is the caller half of that boundary, not a second copy of it. Nothing agent-authored is in scope: no `reason`, no `args`.
    const facts: ApprovalRequestFacts = {
      toolName: state.toolName,
      category: state.toolCategory ?? "unknown",
      source: state.source,
      candidatePath: state.candidatePath,
    };
    const selection = await selector.select({
      sentence: outcome.cmd.sentence,
      request: facts,
      options,
    });
    switch (selection.outcome) {
      case "selected":
        // Only the choice crosses back. The host-resolved path stays here; the card derives the
        // same scope list from the same authority, so it already knows which path this choice means.
        return { ok: true, requestId, choice: selection.option.choice };
      case "declined":
        return {
          ok: false,
          error: "allow-no-match",
          message: "the sentence did not clearly name one of the offered scopes",
        };
      case "unavailable":
        return {
          ok: false,
          error: "allow-selector-unavailable",
          message: "no reviewer provider is configured",
        };
      case "error":
      case "malformed":
        return {
          ok: false,
          error: "allow-selection-failed",
          message: "the approval sentence could not be resolved",
        };
    }
  }, admitAppWindow);

  handleRead(PERMISSIONS.policyGet, async () => {
    const policy = await loadPolicy();
    // `editable` is host-derived, never re-derived in the renderer: it is the same predicate that decides whether `savePolicy` will accept a write.
    return { ...policy, editable: isPolicyUserEditable(policy) };
  });

  handleCommandLine(
    PERMISSIONS.dirDispatch,
    async (rawArgs, mayChange) => {
      const { parsePermissionDirCommand, dispatchPermissionDirCommand } =
        await import("../../permissions/permission-slash.js");
      const parsed = parsePermissionDirCommand(rawArgs);
      if (isParseError<PermissionDirCommand>(parsed)) return { ok: false, error: parsed.error };
      if (parsed.verb !== "list" && !mayChange) return GESTURE_REFUSED;
      const lifecycle = getWorkspaceRootLifecycle();
      const requiresPersistentLifecycle =
        parsed.verb === "deny" || (parsed.verb === "allow" && !parsed.session);
      if (requiresPersistentLifecycle && !lifecycle) {
        // Fail closed: a Settings mutation must never fall back to the slash dispatcher's settings-only persistence path.
        return { ok: false, error: "workspace lifecycle unavailable" };
      }
      const result = await dispatchPermissionDirCommand(parsed, undefined, lifecycle);
      if (result.ok && result.verb === "allow" && result.sessionOnly && result.sessionDirectory) {
        conversationLoop.addSessionAdditionalDirectory(result.sessionDirectory);
      }
      // Notify all renderer windows whenever the directory config mutates (any successful allow/deny that touches persisted
      // or session additions). The `verb === "list"` short-circuit avoids spurious broadcasts from read-only list queries.
      if (result.ok && result.verb !== "list") {
        configChanged();
      }
      return result;
    },
  );

  handleCommandLine(
    PERMISSIONS.reviewerDispatch,
    async (rawArgs, mayChange) => {
      const { parsePermissionReviewerCommand, dispatchPermissionReviewerCommandWithRewire } =
        await import("../../permissions/permission-slash.js");
      const parsed = parsePermissionReviewerCommand(rawArgs);
      if (isParseError<PermissionReviewerCommand>(parsed)) return { ok: false, error: parsed.error };
      if (parsed.verb !== "show" && !mayChange) return GESTURE_REFUSED;
      const result = await dispatchPermissionReviewerCommandWithRewire(
        parsed,
        deps.rewireReviewerAgent,
        undefined,
        conversationLoop.permissionManager,
      );
      // Surface the runtime degrade flag (persisted mode="llm" but wiring fell back to rule because no provider/key is configured). This is a
      // runtime condition computed at boot wiring, not a persisted setting, so it is read from the live PermissionManager rather than the settings file.
      if (result.ok) {
        const pm = conversationLoop.permissionManager;
        return {
          ...result,
          reviewerDegradedToRule: pm?.isReviewerDegradedToRule() ?? false,
        };
      }
      return result;
    },
  );

  // Denial history is host-only display data; reruns require a fresh user gesture and executor admission.
  handleRead(PERMISSIONS.recentlyDeniedList, async () => {
    const entries = await conversationLoop.permissionManager?.getRecentlyDenied()?.list() ?? [];
    return { ok: true, entries };
  });

  handleChange(PERMISSIONS.recentlyDeniedRerun, async (body) => {
    const id = body.id;
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) {
      return { ok: false, error: "invalid-id" };
    }
    const history = conversationLoop.permissionManager?.getRecentlyDenied();
    if (!history) return { ok: false, error: "rerun-unavailable" };
    const result = await history.rerun(id);
    const matched = result.ok || result.error === "rerun-in-progress" || result.error === "rerun-failed";
    logPermissionEvent("recently_denied_rerun", { requestId: permissionLogId(id, matched ? "uuid" : "token") });
    return result;
  }, admitAppWindow);

  handleRead(PERMISSIONS.hookTrustList, async () => {
    const state = deps.scriptHookManager
      ? (await import("../../hooks/hook-source-controller.js")).listRuntimeHookTrustState(deps.scriptHookManager,
        conversationLoop.getSessionProjectRoot?.() ?? undefined)
      : (await import("../../hooks/hook-trust-commands.js")).listHookTrustState({ showText: true });
    return {
      ok: true,
      active: state.active,
      disabled: state.disabled,
      totalDisabled: state.disabled.length,
    };
  });

  handleChange(PERMISSIONS.hookTrustReview, async (body) => {
    if (typeof body.sourceId !== "string" || body.sourceId.length === 0 || body.sourceId.length > 512
      || typeof body.fileName !== "string" || body.fileName.length === 0 || body.fileName.length > 255
      || typeof body.expectedSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedSha256)
      || (body.action !== "accept" && body.action !== "disable" && body.action !== "trust-project" && body.action !== "set-aside")) {
      return { ok: false, error: "invalid-hook-review" };
    }
    if (!deps.scriptHookManager) return { ok: false, error: "hook-review-unavailable" };
    const { reviewRuntimeHookTrust } = await import("../../hooks/hook-source-controller.js");
    try {
      const result = await reviewRuntimeHookTrust(deps.scriptHookManager, {
        sourceId: body.sourceId, fileName: body.fileName,
        expectedSha256: body.expectedSha256, action: body.action,
      }, conversationLoop.getSessionProjectRoot?.() ?? undefined);
      if (!result.ok) {
        const error = result.error;
        return { ok: false, error: error === "hook-review-stale" || error === "managed-hook-policy"
          ? error : "hook-review-failed" };
      }
      logPermissionEvent("hook_trust_reviewed", { action: body.action });
      return { ok: true };
    } catch {
      return { ok: false, error: "hook-review-failed" };
    }
  }, admitAppWindow);



  handleChange(PERMISSIONS.policySet, async (body) => {
    try {
      const patch = validatePolicyPatch(body.patch);
      const updated = await savePolicy(patch);
      if (approvalGate) {
        approvalGate.setPolicy(updated);
      }
      return { ok: true, policy: updated };
    } catch (err) {
      return { ok: false, error: err instanceof PolicyWriteError ? err.code : "policy-save-failed" };
    }
  });

  // ── User-Approval Store handlers ──────────────────────────

  handleAnswer(PERMISSIONS.userApprovalRecord, (body, surface) => recordCardAnswer(body, surface), admitAppWindow);

  handleChange(PERMISSIONS.userApprovalRevoke, async (body) => {
    const key = body.key;
    if (typeof key !== "string" || key.trim().length === 0) {
      return { ok: false, error: "invalid-key", message: "revoke: key must be a non-empty string" };
    }
    try {
      await revokeApprovalByKey(key.trim());
      // Destructive; emit broadcast so the Active Approvals table refreshes in any concurrently open PermissionsTab.
      configChanged();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: "managed", message: (err as Error).message };
    }
  });

  handleRead(PERMISSIONS.userApprovalList, async ({ scope }) => scope === "session" ? listSessionApprovals() : listApprovals());
}
