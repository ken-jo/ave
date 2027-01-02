import { unreadSettingsPath } from "../../data/settings-read-state.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";




import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { basename, join } from "node:path";

import { createLogger } from "../../lib/logger.js";
import { prepareWindowsBashAtBoot } from "../../lib/shell-resolver.js";
import { trustedWindowsPowerShellInstallation } from "../../shared/powershell-executable.js";
import { adoptWindowsInstallationProof, offerWindowsInstallationAdoption } from "../../shared/verified-executable.js";
import { endWindowsInstallationProof, provenWindowsInstallation, windowsInstallationProofState } from "../../permissions/rules/windows-installation-proof-client.js";
import type { BootContext } from "../context.js";
import type { SessionRepository } from "../../memory/session-repository.js";
import type { MxcRuntimeHost } from "../../permissions/mxc-runtime-root.js";
import type { SandboxGateAction, SandboxGateReason } from "./sandbox-gate.js";
import {
  mxcShellCapability,
  planWindowsSandbox,
  windowsExtensionBootWarning,
  windowsProxyOnlyCapability,
  windowsProxyOnlyLabel,
  windowsSubstrateFor,
  windowsSubstrateWithoutSandbox,
  type WindowsSandboxPlanInputs,
} from "./windows-sandbox-plan.js";
import type { MxcSupport } from "../../permissions/mxc-windows.js";
import type { EgressProtocolCoverage, MxcRawIpProbeVerdict, SandboxContainerShellSupport, SandboxStartFailureCause, SandboxWindowsSubstrateInfo } from "../../shared/sandbox-capability-info.js";
import type { WindowsMxcShellEgressMeasurement } from "../../permissions/sandbox-capability.js";
import { denyUnenforceableKind, setWindowsDenyUnenforceableAtBoot } from "../../permissions/admitted-obligation.js";
import { errorMessage } from "../../shared/error-message.js";
import { isContainerHolderRouteEnabled, isContainerShellRouteEnabled } from "../../shared/container-platform.js";
import { checkSandboxSweepRoot } from "../../shared/ave-home-test-guard.js";
import { removeOwnedPluginTree } from "../../plugins/installed-entry-fs.js";
import { AVE_HOME_BOUNDARY_UNVERIFIED_ERROR_CODE, aveHome, aveHomeBoundaryFailure, getAveHomePrivacyFailure, isAveHomePrivacyApprovable, sealAveHomeHelperUnavailable, setAveHomePrivacyAtBoot, setAveHomePrivacyRefusalReporter } from "../../shared/ave-home.js";
import { isAveHomeTrustPendingAtBoot } from "../../shared/ave-home-trust.js";
import type { ProcessRunStateProbe } from "../../permissions/windows-process-start-time.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { isWindowsPathKindHelperUnavailable } from "../../shared/windows-paths/path-kind-errors.js";
import { notifyHomeTrustPending } from "./home-privacy-notice.js";

const log = createLogger("ave");

class PosixBootRefusalError extends Error {}

// This start could not prove the container runtime root private: no container, and no sandbox HOME, until a restart.
let runtimeRootFailure: "absent" | "unproved" | undefined;
const PROOF_POLL_MS = 250;

/**
 * Starts proving the trusted installation the contained PowerShell parser runs, off the main thread in a worker of its
 * own. It starts no container, parses and grants nothing. `adopt` waits for that walk however long it goes on, because
 * repeating it blocks the window and waiting does not, compares its whole snapshot with the tree again and hands the
 * verdict to the synchronous cache; a mismatch, refusal, failed or silent worker adopts nothing and the command proves
 * synchronously. The worker ends with `adopt`, or with `end` when no container command can follow.
 */
export function startContainedPowerShellCheck(): { readonly adopt: () => Promise<void>; readonly end: () => void } | undefined {
  const trusted = trustedWindowsPowerShellInstallation();
  if (trusted === undefined) return undefined;
  const installation = { ...trusted, ownWorker: true } as const;
  const walk = provenWindowsInstallation([installation]).catch(() => null);
  const end = (): void => { void walk.then(() => endWindowsInstallationProof(installation)); };
  const compare = async () => {
    await walk;
    while (windowsInstallationProofState(installation)?.state === "pending") {
      await new Promise(resolve => setTimeout(resolve, PROOF_POLL_MS).unref());
    }
    return windowsInstallationProofState(installation)?.state === "ready" ? await provenWindowsInstallation([installation]) : null;
  };
  const adopt = async (): Promise<void> => {
    const started = performance.now();
    try {
      const proven = await compare();
      const adopted = proven !== null && adoptWindowsInstallationProof(installation.executable, installation.roots, proven.identity);
      log.debug({ elapsedMs: Math.round(performance.now() - started), proven: adopted }, "PowerShell installation check adopted for the first container command");
    } catch (error) {
      log.debug({ reason: errorMessage(error) }, "PowerShell installation check failed");
    } finally {
      end();
    }
  };
  return { adopt, end };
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

/** What the settings, the environment and a pending home review ask to confine, read at the moment of the call. */
async function confinementRequests(settingsService: BootContext["settingsService"]) {
  const features = settingsService.get("features");
  const shellExplicitEnv = process.env["AVE_SANDBOX_ENABLED"] === "1";
  const workerExplicitEnv = process.env["AVE_PLUGIN_WORKER_CONFINEMENT"] === "1";
  // While any Ave folder input is pending review, both scopes are requested whatever the settings say; the verdict is the
  // boot's own, never a settings value. Like a settings request, a missing backend degrades visibly instead of aborting.
  const homeTrustPending = isAveHomeTrustPendingAtBoot();
  const workerSetting = unreadSettingsPath() !== undefined || (features?.pluginWorkerConfinement ?? false);
  const shellRequested = (features?.osToolSandbox ?? false) || shellExplicitEnv || homeTrustPending;
  const workerRequested = workerSetting || workerExplicitEnv || homeTrustPending;
  const mcpRequested = !workerRequested && await import("../../mcp/holder-demand.js")
    .then(({ hasMcpHolderDemand }) => hasMcpHolderDemand(key => settingsService.getEncryptedSecret(key)))
    .catch(() => {
      log.warn("boot: MCP holder demand could not be verified");
      return false;
    });
  return { features, workerSetting, shellExplicitEnv, workerExplicitEnv, homeTrustPending, shellRequested, workerRequested, mcpRequested, holderRequested: workerRequested || mcpRequested };
}

/** The private folders every confined process needs, before the first one starts. */
async function prepareSandboxRoots(): Promise<void> {
  const { appOwnedSandboxHomeRoot, ensureSandboxPrivateRoot } = await import("../../permissions/os-sandbox.js");
  // Sweep old private homes before canaries or launches can acquire their own directories.
  await sweepSandboxPrivateRoots();
  // Establish the shared private HOME boundary before attempts to start any confined process.
  ensureSandboxPrivateRoot(appOwnedSandboxHomeRoot());
  // Linux establishes and sweeps the runtime root immediately before its canaries.
  if (process.platform === "linux") return;
  const { establishMxcRuntimeRoot } = await import("../../permissions/mxc-runtime-root.js");
  try {
    establishMxcRuntimeRoot();
  } catch (error) {
    log.warn("boot: container runtime root unavailable: %s", errorMessage(error));
  }
}

export interface MacIsolationProofs {
  readonly shell: boolean;
  readonly holder: boolean;
  /** The shell canary's process is started, or never will be. */
  readonly launched: Promise<void>;
  /** The gate only: publishes the results, and waits for both proofs. Until then nothing outside reads them. */
  take(wanted: { readonly shell: boolean; readonly worker: boolean }): Promise<SandboxContainerShellSupport | undefined>;
}

type MacHolderCapability = Parameters<typeof import("../../permissions/sandbox-capability.js").setMacHolderCapability>[0];

/**
 * The two macOS proofs share no folder, listener or process label, so they run beside each other, and neither is left
 * running when the other fails. The holder proof begins once the slower shell canary runs, so its work does not delay
 * that start.
 */
function startMacIsolationProofs(needed: { readonly shell: boolean; readonly holder: boolean }, signal?: AbortSignal): MacIsolationProofs {
  let shellCanaryRuns = (): void => {};
  const launched = new Promise<void>((resolve) => { shellCanaryRuns = resolve; });
  let holderCapability: MacHolderCapability | undefined;
  let publishLive: ((capability: MacHolderCapability) => void) | undefined;
  const publish = (capability: MacHolderCapability): void => {
    holderCapability = capability;
    publishLive?.(capability);
  };
  const prepared = prepareSandboxRoots();
  const proveShell = async (): Promise<SandboxContainerShellSupport | undefined> => {
    await prepared;
    if (!needed.shell) return undefined;
    const [{ detectHostMxcMacShellSupport }, { getHostResources }] = await Promise.all([
      import("../../permissions/mxc-macos.js"), import("../../main/host-resources.js"),
    ]);
    return detectHostMxcMacShellSupport(getHostResources(), signal, shellCanaryRuns);
  };
  const proveHolder = async (): Promise<void> => {
    await prepared;
    await launched;
    if (!needed.holder) return;
    const [{ startSeatbeltHolderBootServices }, { getHostResources }] = await Promise.all([
      import("../../permissions/seatbelt-holder-boot.js"), import("../../main/host-resources.js"),
    ]);
    publish({ state: "checking" });
    // Boot waits for the decision (two canary starts, three helper runs and the boot sweep; the proof measured
    // about 0.13 s on an M-series Mac): no extension start
    // can then meet a "checking" plan, which has no retry path. Holder starts also wait on the sequence.
    await startSeatbeltHolderBootServices({
      resourcePath: getHostResources().resourcePath, home: aveHome(), signal,
      publish: (readiness) => publish(readiness.ready ? { state: "ready" } : { state: "unavailable", reason: readiness.reason }),
    }).catch((error: unknown) => {
      log.error("boot: macOS holder route check failed: %s", errorMessage(error));
      publish({ state: "unavailable", reason: "sweep-unproven" });
    });
  };
  const settled = Promise.allSettled([proveShell().finally(shellCanaryRuns), proveHolder()]);
  return {
    ...needed, launched,
    take: async (wanted) => {
      const { setContainerShellSubstrate, setMacExtensionPlan, setMacHolderCapability } = await import("../../permissions/sandbox-capability.js");
      // The plan is the extension setting's; the holder capability is this run's proof, which a user hook also
      // reads because it follows the shell setting. Extensions with confinement off start plain, never contained.
      const off = { platform: "darwin", requestedBackend: "none", selectedBackend: "none", readiness: "off", reason: "not-requested", egressIdentity: "shared" } as const;
      const plan = { platform: "darwin", requestedBackend: "mxc", egressIdentity: "shared" } as const;
      if (needed.holder) {
        publishLive = (capability) => {
          setMacHolderCapability(capability);
          if (!wanted.worker) {
            setMacExtensionPlan(off);
            return;
          }
          setMacExtensionPlan(capability.state === "ready" ? { ...plan, selectedBackend: "mxc", readiness: "ready", reason: "ready" }
            : capability.state === "checking" ? { ...plan, selectedBackend: "none", readiness: "checking", reason: "checking" }
              : { ...plan, selectedBackend: "none", readiness: "unavailable", reason: capability.reason });
        };
        if (holderCapability !== undefined) publishLive(holderCapability);
      } else if (!isContainerHolderRouteEnabled("darwin")) {
        setMacExtensionPlan(off);
      }
      const [shell, holder] = await settled;
      if (shell.status === "rejected") throw shell.reason;
      if (holder.status === "rejected") throw holder.reason;
      if (!wanted.shell || shell.value === undefined) return undefined;
      setContainerShellSubstrate("darwin", shell.value);
      return shell.value;
    },
  };
}

/**
 * Begins the macOS proofs as soon as the settings are read, so that they run beside the other boot steps instead of after
 * them. Only `initSandboxGate` publishes what they find, and it waits for both as before. No proof starts here when nothing
 * is to be confined or when the Ave folder's protection failed: the gate decides those without one.
 */
export async function startMacIsolationProofsAtBoot(
  settingsService: BootContext["settingsService"], signal: AbortSignal,
): Promise<MacIsolationProofs | undefined> {
  if (process.platform !== "darwin" || getAveHomePrivacyFailure() !== undefined) return undefined;
  const { shellRequested, holderRequested } = await confinementRequests(settingsService);
  if (!shellRequested && !holderRequested) return undefined;
  return startMacIsolationProofs({
    shell: shellRequested && isContainerShellRouteEnabled("darwin"), holder: isContainerHolderRouteEnabled("darwin"),
  }, signal);
}

/** `onSandboxProofWait` runs once the macOS shell canary is started, when this process mostly waits. */
export async function initSandboxGate(
  ctx: BootContext, startupSignal?: AbortSignal, onCheckStarted?: () => void, onSandboxProofWait?: () => void,
  earlyProofs?: MacIsolationProofs,
): Promise<void> {
  startupSignal?.throwIfAborted();
  const { settingsService, buildWorkerEgressAllowlists } = ctx;
  if (process.platform !== "win32") onCheckStarted?.();
  // Sandbox HOMEs are made whether or not the gate activates, so their parent is established here, on every Windows start,
  // before anything can ask for a HOME; a root that cannot be proved private leaves every HOME refused.
  // The sweep is not awaited: the in-use set and live owner markers keep this process's HOMEs, and a slow probe must not hold boot.
  if (process.platform === "win32") {
    const { initializeWindowsSandboxHomes, WindowsMxcRuntimeRootAbsentError } = await import("../../permissions/mxc-runtime-root.js");
    try {
      await initializeWindowsSandboxHomes(undefined, startupSignal);
      startupSignal?.throwIfAborted();
      runtimeRootFailure = undefined;
      log.info({ mxcRuntimeRootState: "available" }, "boot: MXC runtime root proved");
    } catch (error) {
      startupSignal?.throwIfAborted();
      runtimeRootFailure = error instanceof WindowsMxcRuntimeRootAbsentError ? "absent" : "unproved";
      if (isWindowsPathKindHelperUnavailable(error) && getAveHomePrivacyFailure()?.category !== "helper-unavailable") {
        sealAveHomeHelperUnavailable(aveHome());
        notifyHomeTrustPending({ pending: true, unavailable: "permissions" }, ctx);
      }
      log.warn(
        { mxcRuntimeRootState: "unavailable", mxcRuntimeRootReason: "runtime-root-unproved" },
        "boot: Windows sandbox HOME root unavailable: %s", errorMessage(error),
      );
      const { markSandboxHomesUnavailable } = await import("../../permissions/sandbox-capability.js");
      markSandboxHomesUnavailable();
    }
    void sweepWindowsSandboxHomes();
    const { scheduleMxcProbeDirectorySweep } = await import("../../permissions/mxc-probe-directory.js");
    scheduleMxcProbeDirectorySweep();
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
      const { bindWaitingShellPower } = await import("../../tools/waiting-shells.js");
      bindWaitingShellPower(monitor);
    }
  }

  // On macOS/Linux, failed explicit activation aborts; failed settings activation warns and continues without isolation.
  // Windows failures always warn and continue; its runtime provides filesystem and network confinement without process isolation.
  {
    const {
      initializeOsSandbox,
      subscribeSandboxViolations,
      useAppOwnedSandboxTempRoot,
      closeAllEgressConnections,
    } = await import("../../permissions/os-sandbox.js");
    const {
      setActiveSandboxCapability,
      setShellSandboxRequestedAtBoot,
      setPluginWorkerConfinementRequestedAtBoot,
      setSandboxBootOutcome,
      detectSandboxCapability,
      setWindowsSandboxSubstrate,
      getWindowsSandboxSubstrate,
      posixContainerOnlyCapability,
      getLinuxHolderSupport,
      getExtensionHolderReadiness,
      getMacHolderCapability,
    } = await import("../../permissions/sandbox-capability.js");
    const { sandboxConfinementForPlatform } = await import(
      "../../shared/sandbox-capability-info.js"
    );
    const { decidePosixContainerGate, decideSandboxGate, shouldWarnHostClassifyInterlock } = await import(
      "./sandbox-gate.js"
    );

    // Shell and worker signals control independent scopes; either may initialize the shared runtime.
    // Explicit environment activation and settings activation use different failure policies.
    const { features, workerSetting, shellExplicitEnv, workerExplicitEnv, homeTrustPending, shellRequested, workerRequested, mcpRequested, holderRequested } =
      await confinementRequests(settingsService);
    const explicitEnv = shellExplicitEnv || workerExplicitEnv;
    const settingOn = (features?.osToolSandbox ?? false) || workerSetting || homeTrustPending || mcpRequested;
    const sandboxOptIn = shellRequested || holderRequested;
    // Freeze activation intent per scope at boot; mutable UI settings must not alter worker confinement or hide requested-but-degraded shell plans.
    setShellSandboxRequestedAtBoot(shellRequested);
    setPluginWorkerConfinementRequestedAtBoot(workerRequested, workerExplicitEnv);
    const explicitEnvNames = [
      ...(shellExplicitEnv ? ["AVE_SANDBOX_ENABLED"] : []),
      ...(workerExplicitEnv ? ["AVE_PLUGIN_WORKER_CONFINEMENT"] : []),
    ];
    const explicitEnvLabel = explicitEnvNames.map((name) => `${name}=1`).join(" and ");
    // The shell environment override no longer activates worker confinement; warn launchers that assume otherwise.
    if (shellExplicitEnv && !workerRequested) {
      log.warn(
        "boot: AVE_SANDBOX_ENABLED=1 now confines host shells only — plugin workers, plugin children, " +
          "plugin hooks and inherited MCP stdio servers run WITHOUT OS confinement this session. " +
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
    const warnHostClassifyInterlock = () => {
      if (!shouldWarnHostClassifyInterlock({ sandboxActive: sandboxActive && workerRequested })) return;
      log.warn(
        "boot: plugin-worker confinement (pluginWorkerConfinement / AVE_PLUGIN_WORKER_CONFINEMENT) is NOT active — " +
          "effect-boundary classification does NOT contain off-hostApi mutations (direct node:fs, bare fetch, " +
          "detached async frames) without the OS sandbox. Install/enable plugin-worker confinement to contain them; " +
          "unconfined tools retain the pre-exec permission gate.",
      );
    };
    // Importing the desktop module graph can occupy the main thread for a full
    // native probe. Start it alongside detection, after HOME establishment.
    if (process.platform === "win32") {
      onCheckStarted?.();
      ctx.pluginRuntime?.beginDirectoryReadRevocationScan();
    }
    if (sandboxOptIn) {
      // Record every Windows substrate branch for Settings; available containers carry agent shells independently of the other runtime.
      const windowsInputs = process.platform === "win32"
        ? await detectWindowsBootInputs(shellRequested, workerRequested, mcpRequested,
          !explicitEnv && !holderRequested && !!ctx.mainWindow && !getAveHomePrivacyFailure())
        : undefined;
      const windowsPlan = windowsInputs === undefined ? undefined : planWindowsSandbox(windowsInputs);
      // Track proxy-only startup separately from the requested runtime plan.
      const windowsStart = windowsPlan?.start;
      let windowsMxc = windowsInputs?.mxc;
      let windowsBuild = windowsInputs?.windowsBuild ?? null;
      let windowsShellEgress: WindowsMxcShellEgressProbe | undefined;
      // One start probe per boot: its result settles whatever route this boot holds when it arrives, so an equivalent
      // republish meanwhile keeps the settlement, and a route another boot (or a reset) replaced discards it.
      let shellStartProbe: Promise<void> | undefined;
      let powerShellCheck: ReturnType<typeof startContainedPowerShellCheck>;
      let windowsRoute: { readonly started: "proxy-only" | "none"; readonly failed: boolean } | undefined;
      let lastPublished: ReturnType<typeof getWindowsSandboxSubstrate> = null;
      let isWindowsRelayCurrent: (() => boolean) | undefined;
      let windowsRelayFailure: Error | undefined;
      // Extension holders also depend on the shared substrate: a verified holder route stays
      // checking until that probe settles it, before boot completes and so before any extension start.
      let windowsExtensionMxc = windowsInputs?.extensionMxc;
      let extensionCheck: Promise<void> | undefined;
      let extensionPending = false;
      const publishWindows = (substrate: SandboxWindowsSubstrateInfo): void => {
        const capability = substrate.shells === "mxc" ? mxcShellCapability() : undefined;
        const measurement = capability !== undefined && windowsShellEgress !== undefined && "evidenceKind" in windowsShellEgress
          ? windowsShellEgress : undefined;
        const holder = windowsRoute?.started === "proxy-only" && !windowsRoute.failed && !extensionPending
          && windowsExtensionMxc?.state === "available";
        setWindowsSandboxSubstrate(substrate, capability, measurement, extensionPending ? true : undefined, holder);
        lastPublished = getWindowsSandboxSubstrate();
      };
      const at = (mxc: WindowsSandboxPlanInputs["mxc"]) => {
        if (windowsInputs === undefined || windowsRoute === undefined) throw new Error("no Windows boot route");
        const { started, failed } = windowsRoute;
        const extensionMxc = extensionPending && !failed && started !== "none" ? { state: "checking" } as const : windowsExtensionMxc;
        const substrate = windowsSubstrateFor({ ...windowsInputs, windowsBuild, mxc, ...(extensionMxc !== undefined ? { extensionMxc } : {}) }, started);
        if (failed) return windowsSubstrateWithoutSandbox(substrate);
        return substrate.shells === "mxc" && windowsShellEgress !== undefined
          ? { ...substrate, shellEgressProtocolCoverage: windowsShellEgress.coverage } : substrate;
      };
      const canSettleWindowsRoute = (): boolean => {
        if (getWindowsSandboxSubstrate() !== lastPublished) return false;
        if (windowsRelayFailure === undefined && isWindowsRelayCurrent?.() === true) return true;
        windowsRelayFailure ??= new Error("Windows sandbox relay stopped during initialization");
        if (windowsMxc?.state !== "unavailable" || windowsMxc.reason !== "runtime-root-unproved") {
          windowsMxc = { state: "unavailable", reason: "probe-failed" };
        }
        if (windowsExtensionMxc?.state !== "unavailable" || windowsExtensionMxc.reason !== "request-rejected") {
          windowsExtensionMxc = { state: "unavailable", reason: "runtime-unavailable" };
        }
        extensionPending = false;
        recordWindows("none", true);
        setActiveSandboxCapability({ kind: "none", confidence: "verified", platform: "win32", reason: windowsRelayFailure.message });
        return false;
      };
      const settleWindowsStart = ({ mxc, egress, sharedLoss, published, measurement }: Awaited<ReturnType<typeof settleWindowsMxcStartProbe>>): void => {
        if (windowsInputs === undefined || windowsRoute === undefined) return;
        // A route another boot (or a reset) replaced owns its own check; this boot's ends without publishing.
        // Preserve root integrity refusal even when the relay stops during the same probe.
        if (mxc.state === "unavailable" && mxc.reason === "runtime-root-unproved") {
          windowsMxc = mxc;
          windowsExtensionMxc = { state: "unavailable", reason: "request-rejected" };
        }
        if (!canSettleWindowsRoute()) { extensionPending = false; return; }
        // PowerShell-only failures leave holder proof intact. Shared losses withdraw it before the next start.
        extensionPending = false;
        if (!windowsInputs.isLauncherCurrent()) windowsExtensionMxc = { state: "unavailable", reason: "request-rejected" };
        else if (mxc.state === "unavailable" && sharedLoss && windowsExtensionMxc?.state === "available") {
          windowsExtensionMxc = { state: "unavailable", reason: mxc.reason };
        } else if (mxc.state === "available" && windowsExtensionMxc?.state === "unavailable" && windowsExtensionMxc.reason === "readiness-deadline") {
          // The check passed after its deadline: starts from here on take the container, running ones keep their start.
          windowsExtensionMxc = { state: "available" };
        }
        const { started, failed } = windowsRoute;
        if (failed || started === "none") return;
        windowsMxc = !windowsInputs.isLauncherCurrent()
          ? { state: "unavailable", reason: "launcher-mismatch" } : mxc;
        windowsShellEgress = windowsMxc.state === "available" ? egress : undefined;
        const settled = at(windowsMxc);
        publishWindows(settled);
        setActiveSandboxCapability(windowsProxyOnlyCapability(settled));
        if (settled.shells === "mxc") published?.();
        // Only the exit decides availability. Keep coverage unknown until
        // the original listener has observed the entire packet window.
        if (settled.shells === "mxc" && measurement && !egress) {
          const route = lastPublished;
          void measurement.then(result => {
            if (result?.rawIp !== "blocked"
              || startupSignal?.aborted || getWindowsSandboxSubstrate() !== route
              || !windowsInputs.isLauncherCurrent()
              || !isWindowsRelayCurrent?.()) return;
            windowsShellEgress = shellEgress(result);
            publishWindows({ ...settled, shellEgressProtocolCoverage: windowsShellEgress.coverage });
          }).catch(() => log.warn("boot: Windows shell egress measurement unavailable"));
        }
        // One container at a time, and after the route is out: the parser's own form delays neither boot nor a command.
        if (settled.shells === "mxc" && measurement && windowsInputs.launcherIdentity !== undefined) {
          const { launcherIdentity } = windowsInputs;
          void measurement.then(async () => {
            const { checkParserStart } = await import("../../permissions/windows-confinement-evidence.js");
            if (startupSignal?.aborted !== true && getWindowsSandboxSubstrate()?.shells === "mxc") await checkParserStart(launcherIdentity);
          }).catch(() => log.warn("boot: parser start check unavailable"));
        }
        log.info(
          "boot: Windows sandbox settled — MXC %s, shells: %s, extensions: %s, shell egress identity: %s",
          windowsMxc.state === "unavailable" ? `unavailable (${windowsMxc.reason})` : windowsMxc.state,
          settled.shells,
          settled.extensions,
          settled.shellEgressIdentity,
        );
        if (settled.shells === "mxc" && powerShellCheck !== undefined) {
          offerWindowsInstallationAdoption(powerShellCheck.adopt);
          powerShellCheck = undefined;
        }
      };
      // Only a desktop shell with no holder can reach this path. Keep the
      // published route pending until both the inventory and real exit pass.
      const checkWindowsStart = async (inputs: WindowsBootInputs) => {
        if (inputs.pendingHost) {
          const host = await inputs.pendingHost;
          if (startupSignal?.aborted || !canSettleWindowsRoute()) return;
          windowsBuild = host.windowsBuild;
          if (!inputs.isLauncherCurrent()) {
            settleWindowsStart({ mxc: { state: "unavailable", reason: "launcher-mismatch" }, sharedLoss: true });
            return;
          }
          if (host.state === "unavailable") {
            settleWindowsStart({ mxc: unavailableHost(host), sharedLoss: false });
            return;
          }
        }
        const result = await settleWindowsMxcStartProbe(inputs.launcherIdentity);
        if (startupSignal?.aborted) return;
        if (result.mxc.state === "available" && inputs.isLauncherCurrent() && at(result.mxc).shells === "mxc") {
          // This boot's own republish, such as an expired extension check, keeps the route: nothing else would settle it.
          const current = () => getWindowsSandboxSubstrate() === lastPublished;
          if (!current() || !canSettleWindowsRoute()) return;
          await prepareWindowsBashAtBoot(startupSignal, () =>
            current() && inputs.isLauncherCurrent() && isWindowsRelayCurrent?.() === true);
          if (startupSignal?.aborted || !current()) return;
        }
        settleWindowsStart(result);
      };
      const recordWindows = (started: "proxy-only" | "none", failed: boolean): void => {
        if (windowsInputs === undefined) return;
        windowsRoute = { started, failed };
        const probing = windowsMxc?.state === "checking" && !failed && started !== "none";
        if (probing && windowsExtensionMxc?.state === "available" && extensionCheck === undefined) {
          extensionPending = true;
        }
        const first = at(windowsMxc ?? windowsInputs.mxc);
        publishWindows(first);
        if (started === "proxy-only" && !failed) {
          setActiveSandboxCapability(windowsProxyOnlyCapability(first));
        }
        // The probe settles the shell route and this boot's extension check; skip it when neither takes a container.
        if (probing && (windowsInputs.shellRequested || extensionPending)) {
          // Beside the probe, so the walk is usually done before shells settle in containers.
          if (windowsInputs.shellRequested && shellStartProbe === undefined) powerShellCheck = startContainedPowerShellCheck();
          shellStartProbe ??= checkWindowsStart(windowsInputs)
            .catch((error) => {
              log.warn({ detail: errorMessage(error) }, "boot: Windows shell check failed unexpectedly");
              settleWindowsStart({ mxc: { state: "unavailable", reason: "probe-failed" }, sharedLoss: false });
            })
            .finally(() => powerShellCheck?.end());
        }
        if (extensionPending && shellStartProbe !== undefined) extensionCheck ??= shellStartProbe;
      };
      /** Bound the pending extension check: past the deadline a start has no backend and asks (U2), never a refusal. */
      const settleWindowsExtensionCheck = async (started: "proxy-only"): Promise<void> => {
        if (extensionCheck === undefined || !extensionPending) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<void>((resolve) => { timer = setTimeout(resolve, TOOL_TIMEOUT_POLICY.mxcExtensionReadinessMs); });
        await Promise.race([extensionCheck, expired]).finally(() => clearTimeout(timer));
        if (!extensionPending) return;
        extensionPending = false;
        if (!canSettleWindowsRoute()) return;
        windowsExtensionMxc = { state: "unavailable", reason: "readiness-deadline" };
        recordWindows(started, false);
      };
      // Proxy-only startup can confine container shells while extensions remain unconfined.
      const decision =
        windowsPlan?.start === "proxy-only"
          ? { reason: "activate-windows-mxc-proxy-only" as const }
          : decideSandboxGate({
              settingOn,
              explicitEnv,
              platform: process.platform,
              depsOk: true,
            });

      const privacyFailure = getAveHomePrivacyFailure();
      // Every home pins its profile-child deny rows (the profile ~/.ave root is always one) through the same helper, so helper-unavailable also refuses proxy-only.
      if (privacyFailure !== undefined && (windowsStart !== "proxy-only" || !isAveHomePrivacyApprovable(privacyFailure.category))) {
        const path = privacyFailure.failedPath ?? privacyFailure.home;
        log.warn("boot: extension isolation is OFF; AVE_HOME privacy failed (%s, %s). %s", privacyFailure.category, path,
          isAveHomePrivacyApprovable(privacyFailure.category)
            ? "Each extension start asks for approval until the folder is fixed."
            : "Extensions stay blocked until a restart; if it persists, reinstall Ave.");
        recordWindows("none", true);
        recordGate("degrade", "degrade-ave-home-privacy-failed", [privacyFailure.reason], ["ave-home-privacy-failed"]);
      } else {
        let unsubscribeDenyMonitor: (() => void) | undefined;
        try {
          const prepareEgressAsk = async () => {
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
            return { workerAllowlists, egressAskCallback };
          };
          const windowsEgress = process.platform === "win32" ? await prepareEgressAsk() : undefined;
          // macOS prepares the same roots with its proofs, which may have begun earlier in this boot.
          if (process.platform !== "darwin") await prepareSandboxRoots();
          let shellSupport: SandboxContainerShellSupport | undefined;
          if (process.platform === "linux" && (shellRequested || holderRequested)) {
            shellSupport = await recordLinuxShellSupport(startupSignal);
          }
          if (process.platform === "darwin") {
            const shell = shellRequested && isContainerShellRouteEnabled("darwin");
            const holder = isContainerHolderRouteEnabled("darwin");
            // What the settings asked for when the proofs began can have changed since: run what is missing, ignore what is not wanted.
            const missing = { shell: shell && !earlyProofs?.shell, holder: holder && !earlyProofs?.holder };
            const proofs = earlyProofs === undefined || missing.shell || missing.holder
              ? [earlyProofs, startMacIsolationProofs(missing, startupSignal)] : [earlyProofs];
            const taken = proofs.flatMap((proof) => proof === undefined ? [] : [proof.take({ shell, worker: workerRequested })]);
            // The caller's own work runs while this process mostly waits for the slower shell canary.
            void Promise.all(proofs.map((proof) => proof?.launched)).then(onSandboxProofWait);
            for (const proof of await Promise.allSettled(taken)) {
              if (proof.status === "rejected") throw proof.reason;
              shellSupport ??= proof.value;
            }
          }
          startupSignal?.throwIfAborted();
          const posixGate = process.platform === "linux" || process.platform === "darwin"
            ? decidePosixContainerGate({
                platform: process.platform, shellRequested, workerRequested: holderRequested, shellExplicit: shellExplicitEnv,
                shellProof: shellSupport,
                holderProof: process.platform === "linux" ? getLinuxHolderSupport() : getMacHolderCapability(),
              })
            : undefined;
          if (posixGate?.action === "degrade" || posixGate?.action === "abort") {
            const message = posixGate.dependencyErrors.join("; ");
            log.warn("boot: %s", message);
            recordGate(posixGate.action, posixGate.reason, posixGate.dependencyErrors, posixGate.causes);
            if (posixGate.action === "abort") throw new PosixBootRefusalError(message);
            warnHostClassifyInterlock();
            return;
          }
          const { workerAllowlists, egressAskCallback } = windowsEgress ?? await prepareEgressAsk();
          const sandboxTempRoot = useAppOwnedSandboxTempRoot();
          // Subscribe before starting the proxy so no deny precedes monitoring.
          {
            const [{ startEgressDenyMonitor }, { emitSandboxAudit }] = await Promise.all([
              import("../../permissions/egress-deny-monitor.js"),
              import("../../permissions/egress-logging.js"),
            ]);
            unsubscribeDenyMonitor = await startEgressDenyMonitor({
              subscribe: subscribeSandboxViolations,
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
          const initialized = await initializeOsSandbox({
            allowedDomains: [],
            strictAllowlist: false,
            upstreamRouter,
            userDataDir: ctx.host.userDataPath,
            queryWindowsDocumentsPath: ctx.host.queryWindowsDocumentsPath,
            ...(windowsStart === "proxy-only" ? { windows: { externalConfinement: true } } : {}),
          }, egressAskCallback, false, startupSignal);
          if (startupSignal?.aborted && (process.platform === "darwin" || process.platform === "linux")) {
            const { releaseSandboxForExit } = await import("../../permissions/os-sandbox.js");
            await releaseSandboxForExit();
          }
          startupSignal?.throwIfAborted();
          if ((process.platform === "darwin" || process.platform === "linux") && !initialized.isCurrent()) {
            throw new Error("Sandbox initialization was cancelled");
          }
          const posix = process.platform === "darwin" || process.platform === "linux";
          if (windowsStart === "proxy-only") setWindowsDenyUnenforceableAtBoot(undefined);
          else if (process.platform === "darwin" || process.platform === "linux") {
            setActiveSandboxCapability(posixContainerOnlyCapability(process.platform));
          } else {
            setActiveSandboxCapability({
              kind: "os-sandbox",
              confidence: "verified",
              platform: process.platform,
              reason: "Windows wrap runtime initialized",
              confines: sandboxConfinementForPlatform(process.platform, "full"),
            });
          }
          if (windowsInputs !== undefined && windowsStart !== undefined) {
            isWindowsRelayCurrent = initialized.isCurrent;
            recordWindows(windowsStart, false);
            if (windowsStart !== "none") {
              await settleWindowsExtensionCheck(windowsStart);
              if (windowsRelayFailure === undefined) canSettleWindowsRoute();
              if (windowsRelayFailure !== undefined) throw windowsRelayFailure;
            }
            const substrate = getWindowsSandboxSubstrate() ?? windowsSubstrateFor(windowsInputs, windowsStart);
            const extensionWarning = workerRequested ? windowsExtensionBootWarning(substrate) : undefined;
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
            posix
              ? "boot: OS sandbox session initialized (%s, %s, egress decided per connection by the ask callback; %d model endpoints at init, extension allowlists refreshed after plugin load; confined temp root %s)"
              : "boot: OS tool sandbox initialized (%s, %s, egress decided per connection by the ask callback; %d model endpoints at init, extension allowlists refreshed after plugin load; confined temp root %s)",
            process.platform,
            process.platform === "win32" && windowsStart === "proxy-only" ? windowsProxyOnlyLabel(getWindowsSandboxSubstrate()) : posix ? "container relay" : "wrap runtime",
            workerAllowlists.modelEndpointHosts.length,
            sandboxTempRoot,
          );
          sandboxActive = posix ? getExtensionHolderReadiness() === "ready" : getWindowsSandboxSubstrate()?.extensions === "mxc";
          recordGate(
            "activate",
            windowsStart === "proxy-only" ? "activate-windows-mxc-proxy-only" : decision.reason,
          );
          if (process.platform === "darwin" && shellSupport?.state === "available") {
            const { prepareMxcShellStandby } = await import("../../permissions/mxc-shell-supervisor-client.js");
            prepareMxcShellStandby();
          }
        } catch (initErr) {
          unsubscribeDenyMonitor?.();
          startupSignal?.throwIfAborted();
          if (initErr instanceof PosixBootRefusalError) throw initErr;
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
              explicitEnv: process.platform === "linux" || process.platform === "darwin" ? shellExplicitEnv : explicitEnv,
              platform: process.platform,
              depsOk: false,
            });
            const failureReason = process.platform === "win32" ? "degrade-windows-init-failed" : failDecision.reason;
            const cause = errorMessage(initErr);
            // A deny the backend cannot enforce takes the forced sandbox-unavailable question for every shell command.
            const denyUnenforceable = process.platform === "win32" ? denyUnenforceableKind(initErr) : undefined;
            if (denyUnenforceable !== undefined) setWindowsDenyUnenforceableAtBoot(denyUnenforceable);
            const failureCauses: SandboxStartFailureCause[] = [
              denyUnenforceable === "network" ? "windows-deny-unenforceable" : denyUnenforceable === "path" ? "windows-deny-path-unenforceable" : "init-failed",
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
            if (process.platform === "win32") {
              log.warn(
                "boot: OS tool sandbox is ON by default but initialization failed — " +
                  "tools run with NO OS isolation (unsandboxed, isolation=none) this session. " +
                  "(Set AVE_SANDBOX_ENABLED=1 for shells or AVE_PLUGIN_WORKER_CONFINEMENT=1 for extension processes " +
                  "to make this fail-closed instead.) " +
                  `Cause: ${cause}`,
              );
            } else {
              log.warn("boot: OS isolation could not start this session. Cause: %s", cause);
            }
            if (windowsRelayFailure === undefined) recordWindows(windowsStart ?? "none", true);
            recordGate("degrade", failureReason, [cause], failureCauses);
            // Probe failure must leave capability none for UI and reviewer.
          }
        }
      }
    } else {
      if (process.platform === "win32") {
        const windowsInputs = await detectWindowsBootInputs(false, false, false);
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

    warnHostClassifyInterlock();
  }
}

/**
 * Linux only: the directory every Unix socket of this account lives under is on the read floor, so boot establishes it
 * before either canary. This is best effort and no launch relies on it: every container start and every
 * sandbox-runtime launch establishes the directory again and proves its mask, or refuses by name. Boot goes on.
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
    await import("../../permissions/os-sandbox.js");
  const { sandboxProcessHomesInUse } = await import("../../permissions/sandbox-process-home.js");
  const roots = [
    [appOwnedSandboxTempRoot(), sandboxTempPrincipalDirsInUse()],
    [appOwnedSandboxHomeRoot(), sandboxProcessHomesInUse()],
  ] as const;
  // Reject real-home test targets before touching either root.
  for (const [root] of roots) checkSandboxSweepRoot(root);
  // These are distinct sibling roots. Both must settle before the first confined process starts.
  await Promise.all(roots.map(([root, inUse]) =>
    sweepSandboxPrivateRoot(root, inUse).then(({ removed, kept }) => {
      log.info("boot: sandbox %s sweep removed %d, kept %d in use", basename(root), removed, kept);
    }, (error: unknown) => {
      log.warn("boot: could not empty the sandbox root %s: %s", root, errorMessage(error));
    })));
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

/** Use the launcher's TokenIsAppContainer test on this process, even when no holder was requested. */
async function windowsProcessAncestor(): Promise<WindowsSandboxPlanInputs["admittedAncestorBackend"]> {
  try {
    const { windowsTokenInformation } = await import("../../main/windows-process-token.js");
    const value = Buffer.alloc(4);
    const length = Buffer.alloc(4);
    if (windowsTokenInformation()(-4, 29, value, value.length, length) && length.readUInt32LE() === value.length) {
      if (value.readUInt32LE() === 0) return undefined;
      if (value.readUInt32LE() === 1) return "mxc";
    }
  } catch (error) {
    log.warn({ detail: errorMessage(error) }, "boot: process confinement could not be checked");
  }
  return "unknown";
}

interface WindowsBootInputs extends WindowsSandboxPlanInputs {
  launcherIdentity: string | undefined;
  isLauncherCurrent: () => boolean;
  pendingHost?: Promise<MxcSupport>;
}

function unavailableHost(mxc: Extract<MxcSupport, { state: "unavailable" }>): WindowsSandboxPlanInputs["mxc"] {
  return { state: "unavailable", reason: mxc.reason,
    ...(mxc.containerBackendAbsent === true && mxc.baseContainerApiPresent === false
      ? { containerBackendAbsent: true } : {}) };
}

/** Return a pending desktop route only if no extension startup can depend on the result. */
async function detectWindowsBootInputs(
  shellRequested: boolean,
  workerRequested: boolean,
  mcpRequested: boolean,
  desktopShellOnly = false,
): Promise<WindowsBootInputs> {
  const { assertHostWxcExecPin, detectHostMxcPrerequisites, getHostWxcExecIdentity, MxcLauncherIntegrityError } = await import("../../permissions/mxc-windows.js");
  const { publishWindowsExtensionBootLauncher } = await import("../../permissions/windows-extension-start-integrity.js");
  publishWindowsExtensionBootLauncher(undefined);
  let launcherIdentity: string | undefined;
  try { launcherIdentity = getHostWxcExecIdentity(); } catch { /* Prerequisites determine the refusal. */ }
  const isLauncherCurrent = () => {
    try { return launcherIdentity !== undefined && getHostWxcExecIdentity() === launcherIdentity; }
    catch { return false; }
  };
  const probing = detectHostMxcPrerequisites(launcherIdentity).catch((error: unknown): MxcSupport => ({
    state: "unavailable", reason: error instanceof MxcLauncherIntegrityError ? "launcher-mismatch" : "probe-failed",
    windowsBuild: null, detail: errorMessage(error),
  }));
  if (desktopShellOnly && shellRequested && !runtimeRootFailure && launcherIdentity !== undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), TOOL_TIMEOUT_POLICY.windowsHostCheckForegroundMs);
    });
    const result = await Promise.race([probing, deadline]).finally(() => clearTimeout(timer));
    if (result === undefined) {
      const { MxcCapabilityUnavailableError } = await import("../../permissions/mxc-extension-errors.js");
      try {
        const { assertMxcHolderRuntime } = await import("../../permissions/mxc-extension-process.js");
        await assertMxcHolderRuntime();
      } catch (error) {
        if (error instanceof MxcCapabilityUnavailableError && isLauncherCurrent()) {
          const admittedAncestorBackend = await windowsProcessAncestor();
          assertHostWxcExecPin(launcherIdentity);
          publishWindowsExtensionBootLauncher(launcherIdentity);
          log.info("boot: Windows shell prerequisites still checking; desktop can continue");
          return {
            shellRequested, workerRequested, mcpRequested, admittedAncestorBackend, launcherIdentity, isLauncherCurrent,
            windowsBuild: null, mxc: { state: "checking" }, extensionMxc: { state: "unavailable", reason: "runtime-unavailable" },
            pendingHost: probing,
          };
        }
      }
    }
  }
  const mxc = await probing;
  if (mxc.state === "unavailable") {
    log.warn({ mxcHostState: mxc.state, mxcHostReason: mxc.reason },
      "boot: MXC host prerequisites unavailable (build %s): %s", mxc.windowsBuild ?? "unknown", mxc.detail);
  } else {
    log.info({ mxcHostState: mxc.state }, "boot: MXC host prerequisites satisfied");
  }
  let launcherRejected = mxc.state === "available" ? !isLauncherCurrent() : mxc.reason === "launcher-mismatch";
  if (!launcherRejected && launcherIdentity !== undefined) {
    try {
      assertHostWxcExecPin(launcherIdentity);
      publishWindowsExtensionBootLauncher(launcherIdentity);
    } catch { launcherRejected = true; }
  }
  const hostMxc: WindowsSandboxPlanInputs["mxc"] = launcherRejected ? { state: "unavailable", reason: "launcher-mismatch" }
    : runtimeRootFailure !== undefined ? { state: "unavailable", reason: "runtime-root-unproved" }
    : mxc.state === "available" ? { state: "checking" } : unavailableHost(mxc);
  const holderRequested = workerRequested || mcpRequested;
  const sharedProofRejected = launcherRejected || runtimeRootFailure === "unproved";
  let extensionMxc: WindowsSandboxPlanInputs["extensionMxc"] = hostMxc.state === "unavailable"
    && (workerRequested || sharedProofRejected)
    ? { state: "unavailable", reason: sharedProofRejected ? "request-rejected" : hostMxc.reason }
    : { state: "unavailable", reason: "runtime-unavailable" };
  if ((shellRequested || holderRequested) && hostMxc.state === "checking") {
    const { MxcCapabilityUnavailableError } = await import("../../permissions/mxc-extension-errors.js");
    try {
      const { assertMxcHolderRuntime } = await import("../../permissions/mxc-extension-process.js");
      await assertMxcHolderRuntime();
      extensionMxc = { state: "available" };
    } catch (error) {
      if (workerRequested && !(error instanceof MxcCapabilityUnavailableError)) {
        extensionMxc = { state: "unavailable", reason: "request-rejected" };
      }
      log.info({ detail: errorMessage(error) }, "boot: MXC holder runtime unavailable");
    }
  }
  return {
    shellRequested,
    workerRequested,
    mcpRequested,
    admittedAncestorBackend: await windowsProcessAncestor(),
    launcherIdentity,
    isLauncherCurrent,
    mxc: hostMxc,
    extensionMxc,
    windowsBuild: mxc.windowsBuild,
  };
}

type WindowsMxcShellEgressProbe = WindowsMxcShellEgressMeasurement | { coverage: EgressProtocolCoverage };

function shellEgress(probe: MxcRawIpProbeVerdict): WindowsMxcShellEgressProbe {
  const coverage: EgressProtocolCoverage = { dns: "host-resolver", rawIp: probe.rawIp };
  return probe.rawIp === "blocked" ? { coverage, evidenceKind: probe.evidenceKind } : { coverage };
}

/** Probe a real shell start after boot. */
async function settleWindowsMxcStartProbe(launcherIdentity: string | undefined): Promise<{
  mxc: WindowsSandboxPlanInputs["mxc"]; egress?: WindowsMxcShellEgressProbe; sharedLoss: boolean; published?: () => void;
  measurement?: Promise<MxcRawIpProbeVerdict | undefined>;
}> {
  if (launcherIdentity === undefined) return { mxc: { state: "unavailable", reason: "launcher-mismatch" }, sharedLoss: false };
  const started = Date.now();
  try {
    const { isSharedMxcStartLoss } = await import("../../permissions/mxc-windows.js");
    const { probeWindowsBootContainer } = await import("../../permissions/windows-confinement-evidence.js");
    const { support: mxc, published, measurement } = await probeWindowsBootContainer(launcherIdentity);
    if (mxc.state === "available") {
      log.info({ mxcShellState: mxc.state }, "boot: MXC shell start probe succeeded in %d ms", Date.now() - started);
      return { mxc: { state: "available" }, sharedLoss: false, published, measurement,
        egress: mxc.rawIpProbe && shellEgress(mxc.rawIpProbe) };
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
