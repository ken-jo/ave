import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";




import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { basename, join } from "node:path";

import { configureWindowsNoRecordPolicy, getMxcReleaseGateState, getWindowsNoRecordPolicy, registerMxcReleaseGateEvidence, registerMxcReleaseGateRefusal } from "../../permissions/windows-extension-release-gate.js";
import { createLogger } from "../../lib/logger.js";
import { prepareWindowsBashAtBoot } from "../../lib/shell-resolver.js";
import type { BootContext } from "../context.js";
import type { SessionRepository } from "../../memory/session-repository.js";
import type { MxcRuntimeHost } from "../../permissions/mxc-runtime-root.js";
import type { SandboxGateAction, SandboxGateReason } from "./sandbox-gate.js";
import {
  canRetryWindowsAsProxyOnly,
  mxcShellCapability,
  planWindowsSandbox,
  windowsExtensionBootWarning,
  windowsProxyOnlyCapability,
  windowsProxyOnlyLabel,
  windowsSubstrateFor,
  windowsSubstrateWithoutAsrt,
  type WindowsSandboxPlanInputs,
} from "./windows-sandbox-plan.js";
import type { checkAsrtDependencies as checkSandboxDependencies } from "../../permissions/asrt-sandbox.js";
import type { MxcSupport } from "../../permissions/mxc-windows.js";
import type { EgressProtocolCoverage, SandboxStartFailureCause, SandboxWindowsSubstrateInfo } from "../../shared/sandbox-capability-info.js";
import type { WindowsMxcShellEgressMeasurement } from "../../permissions/sandbox-capability.js";
import { classifySandboxDependencyErrors } from "../../permissions/sandbox-start-failure.js";
import { denyUnenforceableKind, isObligationRefusal, setWindowsDenyUnenforceableAtBoot } from "../../permissions/admitted-obligation.js";
import { errorMessage } from "../../shared/error-message.js";
import { isContainerHolderRouteEnabled, isContainerShellRouteEnabled } from "../../shared/container-platform.js";
import { checkSandboxSweepRoot } from "../../shared/ave-home-test-guard.js";
import { removeOwnedPluginTree } from "../../plugins/installed-entry-fs.js";
import { AVE_HOME_BOUNDARY_UNVERIFIED_ERROR_CODE, aveHomeBoundaryFailure, getAveHomePrivacyFailure, isAveHomePrivacyApprovable, setAveHomePrivacyAtBoot, setAveHomePrivacyRefusalReporter } from "../../shared/ave-home.js";
import { isAveHomeTrustPendingAtBoot } from "../../shared/ave-home-trust.js";
import type { ProcessRunStateProbe } from "../../permissions/windows-process-start-time.js";
import type { AsrtSandboxInitialization } from "../../permissions/asrt-sandbox.js";
import { isWindowsBackgroundFeatureReleaseEnabled } from "../../permissions/windows-background-features.js";
import { isWindowsAccountBackendAbsent } from "../../permissions/windows-confinement-evidence.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

const log = createLogger("ave");

// This start could not prove the container runtime root private: no container, and no sandbox HOME, until a restart.
let runtimeRootFailure: string | undefined;
let unregisterBootReleaseGate: (() => void) | undefined;

/** Registers this install's release-gate record, before anything reads it; an already registered record is kept. */
async function registerPackagedMxcReleaseGate(): Promise<void> {
  if (getMxcReleaseGateState() !== undefined) return;
  const { loadPackagedMxcReleaseGateRecord } = await import("../../permissions/mxc-release-gate-record.js");
  const record = await loadPackagedMxcReleaseGateRecord();
  if (!record.ok) {
    const fields = { mxcReleaseGateState: "unavailable", mxcReleaseGateReason: record.reason };
    if (record.reason === "missing" || record.reason === "not-packaged" || record.reason === "ineligible-runtime") log.info(fields, "boot: no release-gate record (%s)", record.reason);
    else {
      unregisterBootReleaseGate = registerMxcReleaseGateRefusal();
      log.warn(fields, "boot: release-gate record refused (%s); extension containers stay unavailable", record.reason);
    }
    return;
  }
  unregisterBootReleaseGate = registerMxcReleaseGateEvidence(record.evidence);
  log.info({ mxcReleaseGateState: getMxcReleaseGateState()?.state }, "boot: release-gate record registered");
}

export function __resetBootMxcReleaseGateForTest(): void {
  unregisterBootReleaseGate?.();
  unregisterBootReleaseGate = undefined;
}

export async function recoverBackgroundShellTranscripts(
  sessions: readonly SessionRepository[], host?: MxcRuntimeHost, options?: { onlyVerifiedExits?: boolean },
): Promise<void> {
  const { sweepMxcBackgroundShells } = await import("../../permissions/mxc-background-shell-marker.js");
  try {
    await sweepMxcBackgroundShells(host, async (handle, recovery) => {
      for (const repository of sessions) await repository.recoverBackgroundShell(handle, recovery);
    }, options);
  } catch (error) {
    log.warn({ err: error }, "Background shell recovery could not be completed");
  }
}

export async function initSandboxGate(ctx: BootContext, startupSignal?: AbortSignal): Promise<void> {
  startupSignal?.throwIfAborted();
  const { settingsService, buildWorkerEgressAllowlists } = ctx;
  // Sandbox HOMEs are made whether or not the gate activates, so their parent is established here, on every Windows start,
  // before anything can ask for a HOME; a root that cannot be proved private leaves every HOME refused.
  // The sweep is not awaited: the in-use set and live owner markers keep this process's HOMEs, and a slow probe must not hold boot.
  if (process.platform === "win32") {
    configureWindowsNoRecordPolicy(ctx.host.isPackaged);
    if (getWindowsNoRecordPolicy() === "developer-unconfined") {
      log.warn("boot: Windows developer override active; extensions and local inference may run without OS isolation");
    }
    const { establishMxcSandboxHomesParent } = await import("../../permissions/mxc-runtime-root.js");
    try {
      establishMxcSandboxHomesParent();
      runtimeRootFailure = undefined;
      log.info({ mxcRuntimeRootState: "available" }, "boot: MXC runtime root proved");
    } catch (error) {
      runtimeRootFailure = errorMessage(error);
      log.warn(
        { mxcRuntimeRootState: "unavailable", mxcRuntimeRootReason: "runtime-root-unproved" },
        "boot: Windows sandbox HOME root unavailable: %s", runtimeRootFailure,
      );
      const { markSandboxHomesUnavailable } = await import("../../permissions/sandbox-capability.js");
      markSandboxHomesUnavailable();
    }
    void sweepWindowsSandboxHomes();
    await registerPackagedMxcReleaseGate();
  }
  setAveHomePrivacyRefusalReporter((message) => {
    log.warn(message);
    logPermissionEvent("ave_home_privacy_refused", { sessionId: permissionLogId("extensions") }, "warn");
  });

  if (process.platform === "darwin" || process.platform === "linux") {
    const monitor = ctx.host.desktop?.powerMonitor;
    if (monitor) {
      const { backgroundShellManager } = await import("../../tools/shell-tools.js");
      monitor.on("resume", backgroundShellManager.reconcileContainedShells);
    }
  }

  // On macOS/Linux, failed explicit activation aborts; failed settings activation warns and continues without isolation.
  // Windows failures always warn and continue; its runtime provides filesystem and network confinement without process isolation.
  {
    const {
      initializeAsrtSandbox,
      subscribeAsrtViolations,
      appOwnedSandboxHomeRoot,
      ensureSandboxPrivateRoot,
      useAppOwnedSandboxTempRoot,
      checkAsrtDependencies,
      isAsrtLinuxRuntimeProbeError,
      isAsrtMacRuntimeProbeError,
      closeAllEgressConnections,
    } = await import("../../permissions/asrt-sandbox.js");
    const {
      setActiveSandboxCapability,
      setShellSandboxRequestedAtBoot,
      setPluginWorkerConfinementRequestedAtBoot,
      setSandboxBootOutcome,
      detectSandboxCapability,
      setWindowsSandboxSubstrate,
      getWindowsSandboxSubstrate,
    } = await import("../../permissions/sandbox-capability.js");
    const { sandboxConfinementForPlatform } = await import(
      "../../shared/sandbox-capability-info.js"
    );
    const { decideSandboxGate, shouldWarnHostClassifyInterlock } = await import(
      "./sandbox-gate.js"
    );

    // Shell and worker signals control independent scopes; either may initialize the shared runtime.
    // Explicit environment activation and settings activation use different failure policies.
    const features = settingsService.get("features");
    const shellExplicitEnv = process.env["AVE_SANDBOX_ENABLED"] === "1";
    const workerExplicitEnv = process.env["AVE_PLUGIN_WORKER_CONFINEMENT"] === "1";
    // While any Ave folder input is pending review, both scopes are requested whatever the settings say; the verdict is the
    // boot's own, never a settings value. Like a settings request, a missing backend degrades visibly instead of aborting.
    const homeTrustPending = isAveHomeTrustPendingAtBoot();
    const shellRequested = (features?.osToolSandbox ?? false) || shellExplicitEnv || homeTrustPending;
    const workerRequested = (features?.pluginWorkerConfinement ?? false) || workerExplicitEnv || homeTrustPending;
    const explicitEnv = shellExplicitEnv || workerExplicitEnv;
    const settingOn = (features?.osToolSandbox ?? false) || (features?.pluginWorkerConfinement ?? false) || homeTrustPending;
    const sandboxOptIn = shellRequested || workerRequested;
    // Freeze activation intent per scope at boot; mutable UI settings must not alter worker confinement or hide requested-but-degraded shell plans.
    setShellSandboxRequestedAtBoot(shellRequested);
    setPluginWorkerConfinementRequestedAtBoot(workerRequested);
    const explicitEnvNames = [
      ...(shellExplicitEnv ? ["AVE_SANDBOX_ENABLED"] : []),
      ...(workerExplicitEnv ? ["AVE_PLUGIN_WORKER_CONFINEMENT"] : []),
    ];
    const explicitEnvLabel = explicitEnvNames.map((name) => `${name}=1`).join(" and ");
    // The shell environment override no longer activates worker confinement; warn launchers that assume otherwise.
    if (shellExplicitEnv && !workerRequested) {
      log.warn(
        "boot: AVE_SANDBOX_ENABLED=1 now confines host shells only — plugin workers, plugin children, " +
          "plugin hooks and MCP stdio servers run WITHOUT OS confinement this session. " +
          "Set AVE_PLUGIN_WORKER_CONFINEMENT=1 (or turn on Settings → Permissions 'Extension confinement') " +
          "to confine them as before.",
      );
    }

    // Emit one terminal activation event; explicit environment signals take precedence over settings, then off.
    const sandboxGateOnSignal: "explicit-env" | "default-settings" | "home-trust-pending" | "off" =
      explicitEnv ? "explicit-env" : homeTrustPending ? "home-trust-pending" : settingOn ? "default-settings" : "off";

    /** Publish one terminal outcome to audit and renderer together so diagnostics cannot contradict the user-visible state. */
    const recordGate = (
      outcome: SandboxGateAction,
      reason: SandboxGateReason,
      dependencyErrors: readonly string[] = [],
      causes: readonly SandboxStartFailureCause[] = [],
    ): void => {
      logPermissionEvent("sandbox_gate", { platform: process.platform, onSignal: sandboxGateOnSignal, outcome, reason }, outcome === "abort" || outcome === "degrade" ? "warn" : "info");
      setSandboxBootOutcome({
        action: outcome,
        reason,
        onSignal: sandboxGateOnSignal,
        dependencyErrors,
        causes,
      });
    };

    // Interlock warnings use actual activation so requested-but-degraded confinement cannot suppress them.
    let sandboxActive = false;
    const checkWindowsBootDependencies = (): ReturnType<typeof checkSandboxDependencies> => checkAsrtDependencies().catch((error: unknown) => ({
      errors: [errorMessage(error)], warnings: [], dependencyFailure: error,
    }));

    if (sandboxOptIn) {
      const deps = process.platform === "win32"
        ? await checkWindowsBootDependencies()
        : await checkAsrtDependencies();
      const dependencyCauses = deps.errors.length > 0
        ? classifySandboxDependencyErrors(process.platform, deps.errors, deps.dependencyFailure)
        : [];
      // Record every Windows substrate branch for Settings; available containers carry agent shells independently of the other runtime.
      const windowsInputs = process.platform === "win32"
        ? await detectWindowsBootInputs(shellRequested, workerRequested, deps)
        : undefined;
      const windowsPlan = windowsInputs === undefined ? undefined : planWindowsSandbox(windowsInputs);
      // Track proxy-only startup separately from the requested runtime plan.
      let windowsStart = windowsPlan?.start;
      let windowsMxc = windowsInputs?.mxc;
      let windowsShellEgress: WindowsMxcShellEgressProbe | undefined;
      // One start probe per boot: its result settles whatever route this boot holds when it arrives, so an equivalent
      // republish meanwhile keeps the settlement, and a route another boot (or a reset) replaced discards it.
      let shellStartProbe: Promise<void> | undefined;
      let windowsRoute: { readonly started: "srt-win" | "proxy-only" | "none"; readonly failed: boolean } | undefined;
      let lastPublished: ReturnType<typeof getWindowsSandboxSubstrate> = null;
      // Extension holders share the container substrate the start probe exercises: a certified extension route stays
      // checking until that probe settles it, before boot completes and so before any extension start.
      let windowsExtensionMxc = windowsInputs?.extensionMxc;
      let extensionCheck: Promise<void> | undefined;
      let extensionPending = false;
      const publishWindows = (substrate: SandboxWindowsSubstrateInfo): void => {
        const capability = substrate.shells === "mxc" ? mxcShellCapability() : undefined;
        const measurement = capability !== undefined && windowsShellEgress !== undefined && "evidenceKind" in windowsShellEgress
          ? windowsShellEgress : undefined;
        setWindowsSandboxSubstrate(substrate, capability, measurement, extensionPending ? true : undefined);
        lastPublished = getWindowsSandboxSubstrate();
      };
      const at = (mxc: WindowsSandboxPlanInputs["mxc"]) => {
        if (windowsInputs === undefined || windowsRoute === undefined) throw new Error("no Windows boot route");
        const { started, failed } = windowsRoute;
        const extensionMxc = extensionPending && !failed && started !== "none" ? { state: "checking" } as const : windowsExtensionMxc;
        const substrate = windowsSubstrateFor({ ...windowsInputs, mxc, ...(extensionMxc !== undefined ? { extensionMxc } : {}) }, started);
        if (failed) return windowsSubstrateWithoutAsrt(substrate);
        return substrate.shells === "mxc" && windowsShellEgress !== undefined
          ? { ...substrate, shellEgressProtocolCoverage: windowsShellEgress.coverage } : substrate;
      };
      const superseded = (): boolean => getWindowsSandboxSubstrate() !== lastPublished;
      const settleWindowsStart = ({ mxc, egress, sharedLoss }: Awaited<ReturnType<typeof settleWindowsMxcStartProbe>>): void => {
        if (windowsInputs === undefined || windowsRoute === undefined) return;
        // A route another boot (or a reset) replaced owns its own check; this boot's ends without publishing.
        if (superseded()) { extensionPending = false; return; }
        // Only a failure of the container substrate itself is the holders' too; a PowerShell-only failure stays with
        // shells, and launcher or identity failures are refused again at each holder's admission.
        if (extensionPending) {
          extensionPending = false;
          if (mxc.state === "unavailable" && sharedLoss) windowsExtensionMxc = { state: "unavailable", reason: mxc.reason };
        }
        const { started, failed } = windowsRoute;
        if (failed || started === "none") return;
        windowsMxc = mxc.state === "available" && !windowsInputs.isLauncherCurrent()
          ? { state: "unavailable", reason: "launcher-mismatch" } : mxc;
        windowsShellEgress = windowsMxc.state === "available" ? egress : undefined;
        const settled = at(windowsMxc);
        if (settled.shells === "mxc") prepareWindowsBashAtBoot();
        publishWindows(settled);
        if (started === "proxy-only") setActiveSandboxCapability(windowsProxyOnlyCapability(settled));
        log.info(
          "boot: Windows sandbox settled — MXC %s, shells: %s, extensions: %s, shell egress identity: %s",
          windowsMxc.state === "unavailable" ? `unavailable (${windowsMxc.reason})` : windowsMxc.state,
          settled.shells,
          settled.extensions,
          settled.shellEgressIdentity,
        );
      };
      const recordWindows = (started: "srt-win" | "proxy-only" | "none", failed: boolean): void => {
        if (windowsInputs === undefined) return;
        windowsRoute = { started, failed };
        const probing = windowsMxc?.state === "checking" && !failed && started !== "none";
        if (probing && windowsInputs.workerRequested && windowsExtensionMxc?.state === "available" && extensionCheck === undefined) {
          extensionPending = true;
        }
        const first = at(windowsMxc ?? windowsInputs.mxc);
        publishWindows(first);
        if (started === "proxy-only" && !failed) {
          setActiveSandboxCapability(windowsProxyOnlyCapability(first));
        }
        // The probe settles the shell route and this boot's extension check; skip it when neither takes a container.
        if (probing && (windowsInputs.shellRequested || extensionPending)) {
          shellStartProbe ??= settleWindowsMxcStartProbe(windowsInputs.launcherIdentity).then(settleWindowsStart);
        }
        if (extensionPending && shellStartProbe !== undefined) extensionCheck ??= shellStartProbe;
      };
      /** Bound the pending extension check: past the deadline a start has no backend and asks (U2), never a refusal. */
      const settleWindowsExtensionCheck = async (started: "srt-win" | "proxy-only"): Promise<void> => {
        if (extensionCheck === undefined || !extensionPending) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<void>((resolve) => { timer = setTimeout(resolve, TOOL_TIMEOUT_POLICY.mxcExtensionReadinessMs); });
        await Promise.race([extensionCheck, expired]).finally(() => clearTimeout(timer));
        if (!extensionPending) return;
        extensionPending = false;
        if (superseded()) return;
        windowsExtensionMxc = { state: "unavailable", reason: "readiness-deadline" };
        recordWindows(started, false);
      };
      // Proxy-only startup can confine container shells while extensions remain unconfined.
      const decision: { action: SandboxGateAction; reason: SandboxGateReason } =
        windowsPlan?.start === "proxy-only"
          ? { action: "activate", reason: "activate-windows-mxc-proxy-only" }
          : decideSandboxGate({
              settingOn,
              explicitEnv,
              platform: process.platform,
              depsOk: windowsInputs?.srtWinReady ?? deps.errors.length === 0,
            });

      const privacyFailure = getAveHomePrivacyFailure();
      // Extensions and hooks need the holder canary, which this step runs once their route is on, even with shells off.
      const shouldProbeLinuxShell = process.platform === "linux"
        && (shellRequested || (workerRequested && isContainerHolderRouteEnabled("linux")))
        && privacyFailure === undefined && isContainerShellRouteEnabled("linux");
      // Every home pins its profile-child deny rows (the profile ~/.ave root is always one) through the same helper, so helper-unavailable also refuses proxy-only.
      if (privacyFailure !== undefined && (windowsStart !== "proxy-only" || !isAveHomePrivacyApprovable(privacyFailure.category))) {
        const path = privacyFailure.failedPath ?? privacyFailure.home;
        log.warn("boot: extension isolation is OFF; AVE_HOME privacy failed (%s, %s). %s", privacyFailure.category, path,
          isAveHomePrivacyApprovable(privacyFailure.category)
            ? "Each extension start asks for approval until the folder is fixed."
            : "Extensions stay blocked until a restart; if it persists, reinstall Ave.");
        recordWindows("none", true);
        recordGate("degrade", "degrade-ave-home-privacy-failed", [privacyFailure.reason], ["ave-home-privacy-failed"]);
      } else if (decision.action === "abort") {
        // Explicit environment activation on macOS/Linux must abort if confinement is unavailable; never silently spawn unsandboxed.
        // Settings activation degrades, and Windows never aborts for missing prerequisites.
        const message =
          `boot: OS tool sandbox is ON via ${explicitEnvLabel} but its dependencies are missing — refusing to start. ` +
          `Install the sandbox dependencies (Linux: bwrap, socat, ripgrep) or unset ${explicitEnvNames.join(" and ")}. ` +
          `Missing: ${deps.errors.join("; ")}`;
        log.error(message);
        recordGate("abort", decision.reason, deps.errors, dependencyCauses);
        throw new Error(message);
      } else if (decision.action === "degrade") {
        // Failed settings activation warns and leaves isolation inactive; never publish a capability that did not initialize.
        const detail = deps.errors.join("; ");
        if (process.platform === "win32") {
          log.warn(
            "boot: OS tool sandbox is ON but the Windows sandbox (srt-win) is NOT ready — " +
              "tools run with NO OS isolation until setup completes. " +
              (dependencyCauses.includes("windows-sandbox-missing") || dependencyCauses.includes("windows-sandbox-integrity-failed")
                ? "Repair or reinstall Ave, then restart the app. "
                : "Complete the one-time administrator install, then restart the app. ") +
              "Windows confines filesystem + network, but not process isolation. " +
              `Detail: ${detail}`,
          );
        } else {
          log.warn(
            "boot: OS tool sandbox is ON by default but its dependencies are missing — " +
              "tools run with NO OS isolation (unsandboxed, isolation=none) until the deps are installed. " +
              "Install the sandbox dependencies (Linux: bwrap, socat, ripgrep) to activate it, or turn it off " +
      "in Settings → Permissions 'OS tool sandbox'. (Set AVE_SANDBOX_ENABLED=1 for shells or " +
      "AVE_PLUGIN_WORKER_CONFINEMENT=1 for extension processes to make this fail-closed instead.) " +
              `Missing: ${detail}`,
          );
        }
        recordWindows("none", false);
        recordGate("degrade", decision.reason, deps.errors, dependencyCauses);
        if (shouldProbeLinuxShell) {
          // Settings still needs the shell support diagnostics after the dependency verdict is published.
          const support = await recordLinuxShellSupport(startupSignal);
          if (support.state === "unavailable") {
            log.warn("boot: Linux container shell unavailable (%s)", support.reason);
          }
        }
      } else {
        if (shouldProbeLinuxShell) {
          const support = await recordLinuxShellSupport(startupSignal);
          if (support.state === "unavailable") {
            if (shellExplicitEnv) {
              const message = `Linux container shell unavailable (${support.reason})`;
              recordGate("abort", "abort-linux-runtime-probe-failed", [message], ["linux-runtime-probe-failed"]);
              throw new Error(message);
            }
            log.warn("boot: Linux container shell unavailable (%s)", support.reason);
          }
        }
        // Runtime initialization failures use the same explicit-versus-settings policy as missing prerequisites.
        try {
          if (deps.warnings.length > 0) {
            log.warn("boot: ASRT dependency warnings: %s", deps.warnings.join("; "));
          }
          // Keep the global domain allow-list empty; on macOS/Linux, per-wrap listeners bind identity and proxy usernames are not trusted.
          // Workers get only their own extension domains and model endpoints; shells require grants or approval, terminals ask in their own banner with a 120-second limit, and unattributed or unanswered requests are denied.
          const workerAllowlists = await buildWorkerEgressAllowlists();
          const { setWorkerEgressAllowlists, createEgressAskRuntimeCallback } = await import(
            "../../permissions/egress-runtime.js"
          );
          setWorkerEgressAllowlists(workerAllowlists);
          const egressAskCallback = createEgressAskRuntimeCallback({
            approvalGate: ctx.approvalGate,
            permissionManager: ctx.permissionManager,
            shellAskEnabled: () => settingsService.get("features")?.shellEgressAsk === true,
          });
          // Keep weakening flags unset; apply filesystem scope only at each wrap.
          // Set the temp-root policy before the first wrap and sweep stale private homes before confined processes start, retaining this process's directories.
          await sweepSandboxPrivateRoots();
          // Create both roots before any wrap; Linux may omit read denies for paths that do not yet exist.
          ensureSandboxPrivateRoot(appOwnedSandboxHomeRoot());
          // The container runtime root is on the same read floor, and this is the only place that creates it: a wrap built while it was absent may carry no deny for it. The floor names its path either way, so a root that cannot be established leaves every shell sandboxed as before and refuses container starts for the rest of this process.
          {
            const { establishMxcRuntimeRoot } = await import("../../permissions/mxc-runtime-root.js");
            try {
              establishMxcRuntimeRoot();
            } catch (error) {
              log.warn("boot: container runtime root unavailable: %s", errorMessage(error));
            }
            await establishLinuxSocketDirectory();
          }
          if (process.platform === "darwin" && shellRequested && isContainerShellRouteEnabled("darwin")) {
            const [{ detectHostMxcMacShellSupport }, { setContainerShellSubstrate }, { getHostResources }] = await Promise.all([
              import("../../permissions/mxc-macos.js"),
              import("../../permissions/sandbox-capability.js"),
              import("../../main/host-resources.js"),
            ]);
            const support = await detectHostMxcMacShellSupport(getHostResources(), startupSignal);
            setContainerShellSubstrate("darwin", support);
            if (support.state === "unavailable") {
              if (shellExplicitEnv) throw new Error(`macOS container shell unavailable (${support.reason})`);
              log.warn("boot: macOS container shell unavailable (%s)", support.reason);
            }
          }
          if (process.platform === "darwin") {
            const { setMacExtensionPlan, setMacHolderCapability } = await import("../../permissions/sandbox-capability.js");
            // The plan is the extension setting's; the holder capability is this run's proof, which a user hook also
            // reads because it follows the shell setting. Extensions with confinement off start plain, never contained.
            const off = { platform: "darwin", requestedBackend: "none", selectedBackend: "none", readiness: "off", reason: "not-requested", egressIdentity: "shared" } as const;
            const plan = { platform: "darwin", requestedBackend: "mxc", egressIdentity: "shared" } as const;
            const publish = (capability: Parameters<typeof setMacHolderCapability>[0]): void => {
              setMacHolderCapability(capability);
              if (!workerRequested) {
                setMacExtensionPlan(off);
                return;
              }
              setMacExtensionPlan(capability.state === "ready" ? { ...plan, selectedBackend: "mxc", readiness: "ready", reason: "ready" }
                : capability.state === "checking" ? { ...plan, selectedBackend: "none", readiness: "checking", reason: "checking" }
                  : { ...plan, selectedBackend: "none", readiness: "unavailable", reason: capability.reason });
            };
            if (isContainerHolderRouteEnabled("darwin") && (shellRequested || workerRequested)) {
              const [{ startSeatbeltHolderBootServices }, { getHostResources }, { aveHome }] = await Promise.all([
                import("../../permissions/seatbelt-holder-boot.js"), import("../../main/host-resources.js"), import("../../shared/ave-home.js"),
              ]);
              publish({ state: "checking" });
              // Boot waits for the decision (two canary starts, three helper runs and the boot sweep; the proof measured
              // about 0.13 s on an M-series Mac): no extension start
              // can then meet a "checking" plan, which has no retry path. Holder starts also wait on the sequence.
              await startSeatbeltHolderBootServices({
                resourcePath: getHostResources().resourcePath, home: aveHome(), signal: startupSignal,
                publish: (readiness) => publish(readiness.ready ? { state: "ready" } : { state: "unavailable", reason: readiness.reason }),
              }).catch((error: unknown) => {
                log.error("boot: macOS holder route check failed: %s", errorMessage(error));
                publish({ state: "unavailable", reason: "sweep-unproven" });
              });
            } else {
              setMacExtensionPlan(off);
            }
          }
          const sandboxTempRoot = useAppOwnedSandboxTempRoot();
          // Subscribe before starting the proxy so no deny precedes monitoring.
          {
            const [{ startEgressDenyMonitor }, { emitSandboxAudit }] = await Promise.all([
              import("../../permissions/egress-deny-monitor.js"),
              import("../../permissions/egress-logging.js"),
            ]);
            await startEgressDenyMonitor({
              subscribe: subscribeAsrtViolations,
              emit: emitSandboxAudit,
              capability: detectSandboxCapability,
            });
          }
          // Resolve upstreamProxy per destination and clear its cache on writes; system mode follows app environment then OS proxy configuration.
          // Audit skipped unusable routes.
          const upstreamRouter = await (async () => {
            const [{ createUpstreamProxyRouter, upstreamProxyDeps }, { maskSensitiveData }, { emitSandboxAudit }] = await Promise.all([
              import("../../permissions/upstream-proxy.js"),
              import("../../audit/dlp-filter.js"),
              import("../../permissions/egress-logging.js"),
            ]);
            const mask = (text: string): string => maskSensitiveData(text).masked;
            const upstream = createUpstreamProxyRouter(upstreamProxyDeps(settingsService, ctx.host.resolveProxy, (event) => {
              emitSandboxAudit({
                timestamp: new Date().toISOString(),
                entryKind: "egress-route",
                destination: { host: mask(event.host), port: event.port },
                source: event.source,
                skipped: event.skipped.map(mask),
              }).catch((error: unknown) => log.warn(`[sandbox] upstream route audit write failed: ${errorMessage(error)}`));
            }));
            // Proxy-policy changes invalidate the generation and close connections; pending decisions recheck before dialing.
            settingsService.onChanged("upstreamProxy", () => {
              upstream.invalidate();
              const closed = closeAllEgressConnections();
              if (closed > 0) log.info(`[sandbox] upstream proxy setting changed; closed ${closed} open sandbox connection(s)`);
            });
            return upstream.router;
          })();
          const initializeAs = (start: typeof windowsStart) =>
            initializeAsrtSandbox({
              allowedDomains: [],
              strictAllowlist: false,
              upstreamRouter,
              // Derive deny paths from actual userData so custom directories remain protected.
              userDataDir: ctx.host.userDataPath,
              queryWindowsDocumentsPath: ctx.host.queryWindowsDocumentsPath,
              ...(deps.linuxWrapperPrograms !== undefined ? { linuxWrapperPrograms: deps.linuxWrapperPrograms } : {}),
              ...(start === "proxy-only" ? { windows: { externalConfinement: true } } : {}),
              ...(start === "srt-win" ? { windows: { backgroundInitialization: true } } : {}),
            }, egressAskCallback, false, startupSignal);
          let initialization: AsrtSandboxInitialization | undefined;
          let srtWinRetried = false;
          try {
            initialization = await initializeAs(windowsStart);
          } catch (srtWinErr) {
            startupSignal?.throwIfAborted();
            // A failed session setup clears runtime config, permitting clean proxy-only initialization for container shells.
            // An unverifiable Ave home boundary refuses every confined start, so a proxy-only retry cannot help.
            if (windowsInputs === undefined || windowsStart === undefined || !canRetryWindowsAsProxyOnly(windowsInputs, windowsStart)
              || aveHomeBoundaryFailure(srtWinErr) !== undefined || isObligationRefusal(srtWinErr)) {
              throw srtWinErr;
            }
            // What extensions get instead is the settled plan's warning below.
            log.warn(
              "boot: the Windows sandbox (srt-win) failed to start; retrying ASRT as the proxy only" +
                (windowsInputs.shellRequested ? " so agent shells can run in Microsoft Execution Containers" : "") +
                `. Cause: ${errorMessage(srtWinErr)}`,
            );
            srtWinRetried = true;
            windowsStart = "proxy-only";
            await initializeAs(windowsStart);
          }
          if (initialization?.windowsIsolation !== undefined) windowsStart = "proxy-only";
          if (process.platform === "win32") setWindowsDenyUnenforceableAtBoot(undefined);
          // Publish only initialized confinement: full on macOS/Linux, filesystem and network only on the Windows runtime.
          // Inactive or degraded activation must leave capability none; reviewers rely on these dimensions.
          const asrtBackend =
            process.platform === "darwin"
              ? "Seatbelt"
              : process.platform === "win32"
                ? windowsStart === "proxy-only" ? "proxy only" : "srt-win"
                : "bwrap";
          const confinementKind = process.platform === "win32" ? "partial" : "full";
          const confines = sandboxConfinementForPlatform(
            process.platform,
            confinementKind,
          );
          const publishFullCapability = (backend: string): void => {
            setActiveSandboxCapability({
              kind: "asrt",
              confidence: "verified",
              platform: process.platform,
              reason: process.platform === "win32"
                ? `ASRT (${backend}) active — filesystem + network contained, process isolation unavailable`
                : `ASRT (${backend}) active — fs+process+network contained`,
              // Report measured shell confinement dimensions, never a generic active flag.
              confines,
            });
          };
          if (windowsStart !== "proxy-only") publishFullCapability(asrtBackend);
          if (windowsInputs !== undefined && windowsStart !== undefined) {
            recordWindows(windowsStart, false);
            if (windowsStart !== "none") await settleWindowsExtensionCheck(windowsStart);
            const substrate = getWindowsSandboxSubstrate() ?? windowsSubstrateFor(windowsInputs, windowsStart);
            const extensionWarning = workerRequested && (windowsPlan?.start !== "srt-win" || srtWinRetried)
              ? windowsExtensionBootWarning(substrate) : undefined;
            if (extensionWarning !== undefined) log.warn(extensionWarning);
            log.info(
              "boot: Windows sandbox — MXC %s, shells: %s, extensions: %s, shell egress identity: %s",
              substrate.mxc.state,
              substrate.shells,
              substrate.extensions,
              substrate.shellEgressIdentity,
            );
          }
          log.info(
            "boot: ASRT OS tool sandbox initialized (%s, %s, egress decided per connection by the ask callback; %d model endpoints at init, extension allowlists refreshed after plugin load; confined temp root %s)",
            process.platform,
            process.platform === "win32" && windowsStart === "proxy-only" ? windowsProxyOnlyLabel(getWindowsSandboxSubstrate()) : asrtBackend,
            workerAllowlists.modelEndpointHosts.length,
            sandboxTempRoot,
          );
          sandboxActive = true;
          recordGate(
            "activate",
            windowsStart === "proxy-only" ? "activate-windows-mxc-proxy-only" : decision.reason,
            deps.errors,
            dependencyCauses,
          );
          // The proxy and the degraded command routes are ready. Session ACL work cannot hold boot here.
          void initialization?.windowsIsolation?.then((result) => {
            if (initialization?.isCurrent() !== true || result.status === "cancelled") return;
            if (result.status === "ready") {
              publishFullCapability("srt-win");
              recordWindows("srt-win", false);
              recordGate("activate", decision.reason, deps.errors, dependencyCauses);
              log.info("boot: Windows session isolation ready; subsequent commands can use the isolated extension backend");
              return;
            }
            const cause = errorMessage(result.error);
            log.warn(`boot: the Windows sandbox (srt-win) failed to start; ASRT stays proxy only. Cause: ${cause}`);
            const current = getWindowsSandboxSubstrate();
            const extensionWarning = workerRequested && current !== null ? windowsExtensionBootWarning(current) : undefined;
            if (extensionWarning !== undefined) log.warn(extensionWarning);
            const containersAvailable = windowsInputs !== undefined
              && canRetryWindowsAsProxyOnly(windowsInputs, "srt-win");
            recordGate(containersAvailable ? "activate" : "degrade",
              containersAvailable ? "activate-windows-mxc-proxy-only" : "degrade-windows-init-failed",
              [cause], ["init-failed"]);
          });
        } catch (initErr) {
          startupSignal?.throwIfAborted();
          const boundaryFailure = process.platform === "win32" ? aveHomeBoundaryFailure(initErr) : undefined;
          if (boundaryFailure !== undefined) {
            // Not the generic Windows degrade: publish it as an AVE_HOME privacy refusal, so confined extension starts refuse until the
            // user approves running without isolation in Settings > Permissions, or, for helper-unavailable, until a restart.
            // The log carries codes only; the error names paths.
            setAveHomePrivacyAtBoot({ enforcement: "none", home: boundaryFailure.home, reason: AVE_HOME_BOUNDARY_UNVERIFIED_ERROR_CODE,
              category: boundaryFailure.category });
            log.warn("boot: extension isolation is OFF; the AVE_HOME read boundary could not be verified (%s, %s). %s",
              AVE_HOME_BOUNDARY_UNVERIFIED_ERROR_CODE, boundaryFailure.category,
              isAveHomePrivacyApprovable(boundaryFailure.category)
                ? "Each extension start asks for approval until the folder is fixed."
                : "Extensions stay blocked until a restart; if it persists, reinstall Ave.");
            recordWindows("none", true);
            recordGate("degrade", "degrade-ave-home-boundary-unverified", [AVE_HOME_BOUNDARY_UNVERIFIED_ERROR_CODE], ["ave-home-privacy-failed"]);
          } else {
            // Reapply the same boot decision on initialization failure; no active capability may publish until initialization succeeds.
            const failDecision = decideSandboxGate({
              settingOn,
              explicitEnv,
              platform: process.platform,
              depsOk: false,
            });
            const macRuntimeProbeFailed = process.platform === "darwin" && isAsrtMacRuntimeProbeError(initErr);
            const runtimeProbeFailed =
              process.platform === "linux" && isAsrtLinuxRuntimeProbeError(initErr);
            const failureReason: SandboxGateReason = macRuntimeProbeFailed
              ? failDecision.action === "abort" ? "abort-macos-runtime-probe-failed" : "degrade-macos-runtime-probe-failed"
              : runtimeProbeFailed
              ? failDecision.action === "abort"
                ? "abort-linux-runtime-probe-failed"
                : "degrade-linux-runtime-probe-failed"
              : process.platform === "win32"
                // Dependency checks passed, so report a start failure rather than missing installation.
                ? "degrade-windows-init-failed"
                : failDecision.reason;
            const cause = errorMessage(initErr);
            // A deny the backend cannot enforce takes the forced sandbox-unavailable question for every shell command.
            const denyUnenforceable = process.platform === "win32" ? denyUnenforceableKind(initErr) : undefined;
            if (denyUnenforceable !== undefined) setWindowsDenyUnenforceableAtBoot(denyUnenforceable);
            const failureCauses: SandboxStartFailureCause[] = [
              runtimeProbeFailed ? "linux-runtime-probe-failed" : denyUnenforceable === "network" ? "windows-deny-unenforceable" : denyUnenforceable === "path" ? "windows-deny-path-unenforceable" : "init-failed",
            ];
            if (failDecision.action === "abort") {
              // Explicit activation must fail closed on initialization errors.
              log.error(
                `boot: OS tool sandbox is ON via ${explicitEnvLabel} but sandbox initialization failed — refusing to start. ` +
                  `Cause: ${cause}`,
              );
              recordGate("abort", failureReason, [cause], failureCauses);
              throw initErr;
            }
            // Settings activation and Windows errors warn and continue without isolation.
            log.warn(
              "boot: OS tool sandbox is ON by default but ASRT initialization failed — " +
                "tools run with NO OS isolation (unsandboxed, isolation=none) this session. " +
                "(Set AVE_SANDBOX_ENABLED=1 for shells or AVE_PLUGIN_WORKER_CONFINEMENT=1 for extension processes " +
                  "to make this fail-closed instead.) " +
                `Cause: ${cause}`,
            );
            recordWindows(windowsStart ?? "none", true);
            recordGate("degrade", failureReason, [cause], failureCauses);
            // Probe failure must leave capability none for UI and reviewer.
          }
        }
      }
    } else {
      if (isWindowsBackgroundFeatureReleaseEnabled()) {
        const dependencies = await checkWindowsBootDependencies();
        const windowsInputs = await detectWindowsBootInputs(false, false, dependencies);
        setWindowsSandboxSubstrate(windowsSubstrateFor(windowsInputs, "none"));
      }
      if (process.platform === "darwin") {
        log.info(
    "boot: OS tool sandbox gated off (enable via Settings → Permissions, or AVE_SANDBOX_ENABLED=1 for shells / " +
      "AVE_PLUGIN_WORKER_CONFINEMENT=1 for extension processes)",
        );
      }
      recordGate("skip", "gate-off");
    }

    // Host risk classification always applies; warn when plugin code lacks active OS confinement.
    if (
      shouldWarnHostClassifyInterlock({
        // Only worker confinement contains plugin code; shell-only runtime activation does not.
        sandboxActive: sandboxActive && workerRequested,
      })
    ) {
      log.warn(
        "boot: plugin-worker confinement (pluginWorkerConfinement / AVE_PLUGIN_WORKER_CONFINEMENT) is NOT active — " +
          "effect-boundary classification does NOT contain off-hostApi mutations (direct node:fs, bare fetch, " +
          "detached async frames) without the OS sandbox. Install/enable plugin-worker confinement to contain them; " +
          "unconfined tools retain the pre-exec permission gate.",
      );
    }
  }
}

/**
 * Linux only: the directory every Unix socket of this account lives under is on the read floor, and a wrap built while
 * it was absent carries no deny for it, so boot establishes it before the first wrap and before either canary. A name
 * that cannot be established refuses container starts and socket placement by name; boot goes on.
 */
async function establishLinuxSocketDirectory(): Promise<void> {
  if (process.platform !== "linux") return;
  const { requireLinuxSocketNamespace } = await import("../../permissions/mxc-runtime-root.js");
  try {
    requireLinuxSocketNamespace();
  } catch (error) {
    log.warn("boot: socket directory unavailable: %s", errorMessage(error));
  }
}

async function recordLinuxShellSupport(startupSignal?: AbortSignal) {
  const [
    { detectHostMxcLinuxShellSupport },
    { establishMxcRuntimeRoot },
    { installMxcLinuxWatchedPlaceholderOccupant, sweepMxcLinuxPlaceholders },
    { setContainerShellSubstrate },
    { getHostResources },
    { isHostInstanceLockHeld },
  ] = await Promise.all([
    import("../../permissions/mxc-linux.js"),
    import("../../permissions/mxc-runtime-root.js"),
    import("../../permissions/mxc-linux-placeholders.js"),
    import("../../permissions/sandbox-capability.js"),
    import("../../main/host-resources.js"),
    import("../../main/host-instance-lock.js"),
  ]);
  installMxcLinuxWatchedPlaceholderOccupant();
  let runtimeRoot = false;
  try {
    establishMxcRuntimeRoot();
    runtimeRoot = true;
  } catch (error) {
    log.warn("boot: container runtime root unavailable: %s", errorMessage(error));
  }
  await establishLinuxSocketDirectory();
  // Each failure under its own name (review #758 P3-3): a sweep or orphan stop that failed is not a missing root.
  if (runtimeRoot) {
    try {
      // Boot runs after the host instance lock, so an unreadable journal can be set aside here and nowhere else.
      // It also stops Linux holders an exited Ave left running, before the canary opens the first listener.
      await sweepMxcLinuxPlaceholders(undefined, { recoverCorruptJournal: { ownsHostInstance: isHostInstanceLockHeld }, stopOrphanHolders: true });
    } catch (error) {
      log.warn("boot: Linux placeholder sweep and orphan holder stop failed: %s", errorMessage(error));
    }
  }
  const support = await detectHostMxcLinuxShellSupport(getHostResources(), startupSignal);
  setContainerShellSubstrate("linux", support);
  if (isContainerHolderRouteEnabled("linux")) await recordLinuxHolderSupport(startupSignal);
  return support;
}

/** The Linux holder canary (design 6.3), once the holder route is on: starts wait while it runs, then take its proof. */
async function recordLinuxHolderSupport(startupSignal?: AbortSignal): Promise<void> {
  const [{ detectHostMxcLinuxHolderSupport }, { setLinuxHolderSupport }, { setProvenLinuxHolderRoute }, { getHostResources }] = await Promise.all([
    import("../../permissions/mxc-linux.js"),
    import("../../permissions/sandbox-capability.js"),
    import("../../permissions/linux-holder-route.js"),
    import("../../main/host-resources.js"),
  ]);
  setLinuxHolderSupport({ state: "checking" });
  const result = await detectHostMxcLinuxHolderSupport(getHostResources(), startupSignal);
  setProvenLinuxHolderRoute(result.route);
  setLinuxHolderSupport(result.support);
  if (result.support.state === "unavailable") log.warn("boot: Linux holder route unavailable: %s", result.support.reason);
}

/** Sweep both private roots while retaining this process's directories; report failed roots and leave the read-deny floor intact. */
export async function sweepSandboxPrivateRoots(): Promise<void> {
  const { appOwnedSandboxHomeRoot, appOwnedSandboxTempRoot, sandboxTempPrincipalDirsInUse } =
    await import("../../permissions/asrt-sandbox.js");
  const { sandboxProcessHomesInUse } = await import("../../permissions/sandbox-process-home.js");
  const roots = [
    [appOwnedSandboxTempRoot(), sandboxTempPrincipalDirsInUse()],
    [appOwnedSandboxHomeRoot(), sandboxProcessHomesInUse()],
  ] as const;
  // Reject real-home test targets before touching either root.
  for (const [root] of roots) checkSandboxSweepRoot(root);
  for (const [root, inUse] of roots) {
    await sweepSandboxPrivateRoot(root, inUse).then(({ removed, kept }) => {
      log.info("boot: sandbox %s sweep removed %d, kept %d in use", basename(root), removed, kept);
    }, (error: unknown) => {
      log.warn("boot: could not empty the sandbox root %s: %s", root, errorMessage(error));
    });
  }
}

export interface SandboxSweepCounts {
  removed: number;
  kept: number;
}

/** Sweep unused private roots before confined processes start; preserve this process's directories.
 * Never follow links; remove owned trees while reclaiming restrictive modes and immutable flags. */
export async function sweepSandboxPrivateRoot(root: string, inUse: ReadonlySet<string>): Promise<SandboxSweepCounts> {
  checkSandboxSweepRoot(root);
  const counts: SandboxSweepCounts = { removed: 0, kept: 0 };
  let entry;
  try {
    entry = await lstat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return counts;
    throw error;
  }
  if (!entry.isDirectory()) {
    await unlink(root);
    counts.removed = 1;
    return counts;
  }
  const canonicalRoot = await realpath(root);
  // The root contains live processes' homes and temporary files; sweeping would delete them.
  checkSandboxSweepRoot(canonicalRoot);
  for (const name of await readdir(root)) {
    if (inUse.has(join(root, name)) || inUse.has(join(canonicalRoot, name))) {
      counts.kept += 1;
      continue;
    }
    await removeOwnedPluginTree(join(root, name), "ordinary");
    counts.removed += 1;
  }
  return counts;
}

/** Windows sandbox HOMEs live under the container runtime root, which this account's other Ave instances share, so only a HOME whose marked owner is gone is removed. It sweeps the parent `initSandboxGate` established, whatever the sandbox setting: a HOME is created for unconfined children too. A root that cannot be proved private leaves nothing to sweep, and every later HOME is refused. */
async function sweepWindowsSandboxHomes(): Promise<void> {
  try {
    const { sandboxProcessHomesInUse, warmSandboxHomeOwner } = await import("../../permissions/sandbox-process-home.js");
    warmSandboxHomeOwner();
    const { mxcSandboxHomesParent } = await import("../../permissions/mxc-runtime-root.js");
    let homes: string;
    try {
      homes = mxcSandboxHomesParent();
    } catch (error) {
      log.warn("boot: Windows sandbox HOME root unavailable: %s", errorMessage(error));
      return;
    }
    const { readWindowsProcessRunStates } = await import("../../permissions/windows-process-start-time.js");
    const { removed, failed } = await sweepStaleWindowsSandboxHomes(
      homes, sandboxProcessHomesInUse(), readWindowsProcessRunStates, () => {
        if (mxcSandboxHomesParent() !== homes) throw new Error("Sandbox HOME parent changed during the sweep");
      });
    if (removed > 0) log.info("boot: removed %d stale Windows sandbox HOME(s)", removed);
    if (failed > 0) log.warn("boot: could not remove %d stale Windows sandbox HOME(s)", failed);
  } catch (error) {
    log.warn("boot: Windows sandbox HOME sweep did not run (%s)", (error as NodeJS.ErrnoException).code ?? "error");
  }
}

/** Remove `ave-sandbox-home-*` directories directly under `root` whose sibling owner marker names a process that is gone or a reused pid, with their markers, and drop orphan markers of dead owners. Keep unmarked, unreadable and undetermined ones. Never follows links. `assertRootUnmoved` runs before each removal and stops the sweep by throwing. */
export async function sweepStaleWindowsSandboxHomes(
  root: string,
  inUse: ReadonlySet<string>,
  probe: ProcessRunStateProbe,
  assertRootUnmoved: () => void = () => {},
): Promise<{ removed: number; failed: number }> {
  const { SANDBOX_HOME_OWNER_SUFFIX, SANDBOX_HOME_PREFIX, readSandboxHomeOwner } =
    await import("../../permissions/sandbox-process-home.js");
  checkSandboxSweepRoot(root);
  const canonicalRoot = await realpath(root);
  checkSandboxSweepRoot(canonicalRoot);
  const entries = await readdir(canonicalRoot, { withFileTypes: true });
  const names = new Set(entries.map(({ name }) => name));
  const candidates: { home: string; orphan: boolean; pid: number; startTime: string }[] = [];
  for (const entry of entries) {
    if (!entry.name.startsWith(SANDBOX_HOME_PREFIX)) continue;
    let homeName: string;
    let orphan: boolean;
    if (entry.isDirectory()) {
      homeName = entry.name;
      orphan = false;
    } else if (entry.isFile() && entry.name.endsWith(SANDBOX_HOME_OWNER_SUFFIX)) {
      homeName = entry.name.slice(0, -SANDBOX_HOME_OWNER_SUFFIX.length);
      // A marker beside its HOME is handled with that HOME.
      if (names.has(homeName)) continue;
      orphan = true;
    } else continue;
    const home = join(canonicalRoot, homeName);
    if (inUse.has(home) || inUse.has(join(root, homeName))) continue;
    const owner = await readSandboxHomeOwner(home);
    if (owner !== null) candidates.push({ home, orphan, ...owner });
  }
  let removed = 0;
  let failed = 0;
  if (candidates.length === 0) return { removed, failed };
  const states = await probe([...new Set(candidates.map(({ pid }) => pid))]);
  for (const { home, orphan, pid, startTime } of candidates) {
    const state = states.get(pid);
    const stale = state !== undefined
      && (!state.running || (state.startTime !== null && state.startTime !== startTime));
    if (!stale) continue;
    assertRootUnmoved();
    try {
      if (!orphan) {
        const entry = await lstat(home);
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        await removeOwnedPluginTree(home, "ordinary");
        removed += 1;
      } else if ((await lstat(home).catch(() => undefined)) !== undefined) continue;
    } catch {
      failed += 1;
      continue;
    }
    // A marker left behind is an orphan for the next sweep; the HOME already counts as removed.
    await unlink(`${home}${SANDBOX_HOME_OWNER_SUFFIX}`).catch(() => undefined);
  }
  return { removed, failed };
}

/** Boot performs static container checks; the slow start probe runs afterward and reports its outcome to Settings. */
async function detectWindowsBootInputs(
  shellRequested: boolean,
  workerRequested: boolean,
  dependencies: Awaited<ReturnType<typeof checkSandboxDependencies>>,
): Promise<WindowsSandboxPlanInputs & { launcherIdentity: string | undefined; isLauncherCurrent: () => boolean }> {
  const { detectHostMxcPrerequisites, getHostWxcExecIdentity } = await import("../../permissions/mxc-windows.js");
  let launcherIdentity: string | undefined;
  try { launcherIdentity = getHostWxcExecIdentity(); } catch { /* Prerequisites determine the refusal. */ }
  const isLauncherCurrent = () => {
    try { return launcherIdentity !== undefined && getHostWxcExecIdentity() === launcherIdentity; }
    catch { return false; }
  };
  const mxc = await detectHostMxcPrerequisites(launcherIdentity).catch((error: unknown): MxcSupport => ({
    state: "unavailable", reason: "probe-failed", windowsBuild: null, detail: errorMessage(error),
  }));
  const accountProbeSucceeded = dependencies.errors.length === 0 && dependencies.dependencyFailure === undefined;
  const accountBackendAbsent = isWindowsAccountBackendAbsent(dependencies);
  if (mxc.state === "unavailable") {
    log.warn({ mxcHostState: mxc.state, mxcHostReason: mxc.reason },
      "boot: MXC host prerequisites unavailable (build %s): %s", mxc.windowsBuild ?? "unknown", mxc.detail);
  } else {
    log.info({ mxcHostState: mxc.state }, "boot: MXC host prerequisites satisfied");
  }
  const hostMxc: WindowsSandboxPlanInputs["mxc"] = runtimeRootFailure !== undefined ? { state: "unavailable", reason: "runtime-root-unproved" }
    : mxc.state === "available" ? (isLauncherCurrent() ? { state: "checking" } : { state: "unavailable", reason: "launcher-mismatch" }) : { state: "unavailable", reason: mxc.reason,
      ...(mxc.containerBackendAbsent === true && mxc.baseContainerApiPresent === false
        ? { containerBackendAbsent: true } : {}) };
  // Only this installation's release-gate record (contract fields 8-13) certifies extension containers. Neither shell
  // startup nor a holder's own start evidence (fields 1-5, known only after a start) does, and a host whose container
  // prerequisites fail keeps its own reason so each start asks instead of being refused.
  const releaseGate = getMxcReleaseGateState();
  return {
    shellRequested,
    workerRequested,
    launcherIdentity,
    isLauncherCurrent,
    mxc: hostMxc,
    extensionMxc: releaseGate === undefined ? { state: "unavailable", reason: "native-validation-required" }
      : releaseGate.state === "available" && hostMxc.state === "unavailable" ? { state: "unavailable", reason: hostMxc.reason } : releaseGate,
    windowsBuild: mxc.windowsBuild,
    srtWinReady: accountProbeSucceeded && dependencies.accountBackendAbsent !== true,
    ...(accountBackendAbsent ? { accountBackendAbsent: true } : {}),
  };
}

type WindowsMxcShellEgressProbe = WindowsMxcShellEgressMeasurement | { coverage: EgressProtocolCoverage };

/** Probe a real shell start after boot. */
async function settleWindowsMxcStartProbe(launcherIdentity: string | undefined): Promise<{
  mxc: WindowsSandboxPlanInputs["mxc"]; egress?: WindowsMxcShellEgressProbe; sharedLoss: boolean;
}> {
  if (launcherIdentity === undefined) return { mxc: { state: "unavailable", reason: "launcher-mismatch" }, sharedLoss: false };
  const started = Date.now();
  try {
    const { isSharedMxcStartLoss, probeHostMxcPowerShellStart } = await import("../../permissions/mxc-windows.js");
    const mxc = await probeHostMxcPowerShellStart(launcherIdentity);
    if (mxc.state === "available") {
      log.info({ mxcShellState: mxc.state }, "boot: MXC shell start probe succeeded in %d ms", Date.now() - started);
      const rawIpProbe = mxc.rawIpProbe;
      if (rawIpProbe === undefined) return { mxc: { state: "available" }, sharedLoss: false };
      const coverage: EgressProtocolCoverage = { dns: "host-resolver", rawIp: rawIpProbe.rawIp };
      const egress: WindowsMxcShellEgressProbe = rawIpProbe.rawIp === "blocked"
        ? { coverage, evidenceKind: rawIpProbe.evidenceKind } : { coverage };
      return { mxc: { state: "available" }, egress, sharedLoss: false };
    }
    log.warn({ mxcShellState: mxc.state, mxcShellReason: mxc.reason },
      "boot: MXC shell start probe failed in %d ms (build %s): %s", Date.now() - started, mxc.windowsBuild ?? "unknown", mxc.detail);
    return { mxc: { state: "unavailable", reason: mxc.reason }, sharedLoss: isSharedMxcStartLoss(mxc) };
  } catch {
    log.warn({ mxcShellState: "unavailable", mxcShellReason: "powershell-start-failed" },
      "boot: MXC shell start probe failed in %d ms: launch-rejected", Date.now() - started);
    return { mxc: { state: "unavailable", reason: "powershell-start-failed" }, sharedLoss: false };
  }
}
