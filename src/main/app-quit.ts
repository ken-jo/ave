import { activeIndexPublication } from "../memory/session-index-queue.js";
import { runWithAbortableDeadline } from "../shared/abortable-deadline.js";
import { sessionCore } from "./session-runtime.js";
import { windowsQueryCore } from "./windows-paths/query-core.js";
import { getServiceShutdown, requireServiceShutdown } from "./service-shutdown.js";
import type { BootHost } from "../boot/host-runtime.js";
import { browserTabRegistry } from "./browser/browser-tab-registry.js";
// Ordered teardown runs under a hard deadline so a wedged subsystem cannot hang app.quit(). Unordered cleanup belongs in registerShutdownHook instead of
// separate before-quit listeners.
import { createLogger, closeFileLogSink, flushLogDestinations } from "../lib/logger.js";
import { runShutdownRoutines } from "./shutdown-routines.js";
import {
  forceKillAndDrainManagedChildProcesses,
  forceKillManagedChildProcesses,
  sealManagedChildProcessAdmission,
} from "./managed-child-processes.js";
import { forceKillAllTerminalsForShutdown } from "./terminal/pty-manager.js";
import {
  resolveShutdownCleanupTimeoutMs,
  runCleanupWithHardTimeout,
} from "./shutdown-timeout.js";
import {
  getServices,
  isAppShutdownCompleted,
  isAppShutdownStarted,
  setAppQuitRequested,
  setAppShutdownCompleted,
  setAppShutdownStarted,
} from "./app-state.js";
import {
  isAppUpdateInstallPrepared,
  isAppUpdateInstallRequested,
  markAppUpdateInstallPrepared,
} from "./app-update-install-intent.js";
import { errorMessage } from "../shared/error-message.js";
import { stopWindowsRuntimePathFacts } from "../shared/windows-boot-path-facts.js";
import { stopWindowsHomeBoundaryRuns } from "../shared/ave-home.js";
import { disposeBrowserUploads } from "./browser/browser-upload.js";
import { closeBrowserCodeStandbys } from "./browser/browser-code-standby.js";
import { endMxcStartWatches } from "../permissions/mxc-start-watch.js";
import { drainMxcHolderLifetimes, sealMxcHolderLifetimeAdmission } from "../permissions/mxc-holder-lifetime.js";

// How long a quit waits for running turns to record themselves as interrupted. Their rows are already on disk as they happen (the turn journal), so this
// buys the clean interrupted record, not the data, and stays short.
const RUNNING_TURN_EXIT_WAIT_MS = 3_000;
// Bound the final wait for the sandbox runtime's reset, including any pending Windows stamp and ACL release.
const OS_SANDBOX_RELEASE_FALLBACK_WAIT_MS = 2_000;
const INCOMPLETE_BOOT_SHUTDOWN_REASON = "host bootstrap interrupted or failed";

const log = createLogger("ave");
let shutdownHost: BootHost | undefined;

interface TransportShutdown {
  stopLocalApiServer(): Promise<void>;
  stopTailnetObserverServer(): Promise<void>;
  stopTelegramBridgeServer?(): Promise<void>;
  stopRemoteA2AReceiverServer?(): Promise<void>;
}
let transports: TransportShutdown | undefined;

export function registerTransportShutdown(shutdown: TransportShutdown): void {
  if (transports || isAppShutdownStarted()) throw new Error("Cannot register transport shutdown");
  transports = shutdown;
}

// Stop plugin admission before disconnecting transports and ending the runtime.
export interface BootPluginShutdown {
  // Close plugin admission without stopping anything (before MCP disconnects).
  closeAdmission(): void;
  stopRuntime(signal: AbortSignal): Promise<unknown>;
}
let bootPluginShutdown: BootPluginShutdown | undefined;
let bootMcpDisconnect: (() => Promise<void>) | undefined;
let bootRationaleHostStop: (() => void) | undefined;
let closeMarketplace: (() => Promise<void>) | undefined;
export function registerBootPluginShutdown(shutdown: BootPluginShutdown): void {
  bootPluginShutdown = shutdown;
}
// Registered once the bootstrap has an MCP manager to disconnect.
export function registerBootMcpDisconnect(disconnect: () => Promise<void>): void {
  bootMcpDisconnect = disconnect;
}
export function registerBootRationaleHostStop(stop: () => void): void {
  bootRationaleHostStop = stop;
}
export function registerMarketplaceShutdown(close: () => Promise<void>): void {
  let closing: Promise<void> | undefined;
  const stop = () => closing ??= Promise.resolve().then(close).catch((error: unknown) => {
    log.warn("marketplace shutdown failed: %s", errorMessage(error));
  });
  closeMarketplace = stop;
  registerShutdownHook("git-marketplace", () => { void stop(); });
}
export function configureAppShutdownHost(host: BootHost): void {
  shutdownHost = host;
}

// Hooks are synchronous, independent, and share one before-quit listener; ordered dependencies belong in runAppShutdownCleanup.
interface ShutdownHook {
  readonly name: string;
  readonly stop: () => void;
}

const shutdownHooks: ShutdownHook[] = [];
let shutdownHooksRan = false;

function runShutdownHook(hook: ShutdownHook): void {
  try {
    hook.stop();
  } catch (err) {
    log.warn("shutdown hook failed (%s): %s", hook.name, errorMessage(err));
  }
}

// Run late-registered hooks immediately after the drain; a quit deferred during boot may never drain again.
export function registerShutdownHook(name: string, stop: () => void): void {
  const hook: ShutdownHook = { name, stop };
  if (shutdownHooksRan) {
    runShutdownHook(hook);
    return;
  }
  shutdownHooks.push(hook);
}

// Drain once before ordered-cleanup guards; contain throwing hooks so remaining cleanup still runs.
export function runShutdownHooks(): void {
  if (shutdownHooksRan) return;
  shutdownHooksRan = true;
  // Idle browser code standbys end at quit, and none starts after it.
  closeBrowserCodeStandbys();
  endMxcStartWatches();
  for (const hook of shutdownHooks) runShutdownHook(hook);
}

export function createAppBeforeQuitHandler(options: {
  quit: (outcome?: AppShutdownCleanupOutcome) => void;
  getResourceStartup: () => Promise<void> | null;
  cancelResourceStartup: () => void;
}): (event: { preventDefault(): void }) => void {
  return (event) => {
    setAppQuitRequested(true);
    runShutdownHooks();
    const appUpdateInstallRequested = isAppUpdateInstallRequested();
    if (isAppUpdateInstallPrepared()) return;
    if (isAppShutdownCompleted()) return;
    if (isAppShutdownStarted()) {
      event.preventDefault();
      return;
    }
    const resourceStartup = getServices() ? null : options.getResourceStartup();
    if (!getServices() && !resourceStartup) return;
    event.preventDefault();
    void (async () => {
      const outcome = await runAppShutdownCleanup({
        reason: appUpdateInstallRequested ? "app-update-install" : "before-quit",
        exitOnTimeout: !appUpdateInstallRequested,
        resourceStartup: resourceStartup ? { settled: resourceStartup, cancel: options.cancelResourceStartup } : undefined,
      });
      const incomplete = !getServices();
      if (appUpdateInstallRequested) {
        markAppUpdateInstallPrepared();
        options.quit(incomplete ? outcome : undefined);
        return;
      }
      if (outcome === "timed-out" && !incomplete) return;
      options.quit(incomplete ? outcome : undefined);
    })();
  };
}

// Release sandbox state after confined children exit.
async function releaseOsSandboxForExit(signal: AbortSignal): Promise<void> {
  const { releaseSandboxForExit } = await import("../permissions/os-sandbox.js");
  const retirement = stopWindowsRuntimePathFacts(signal);
  const [helper, sandbox] = await Promise.allSettled([retirement, releaseSandboxForExit()]);
  if (sandbox.status === "rejected") throw sandbox.reason;
  if (helper.status === "rejected") throw helper.reason;
}

// Report release failures so startup can recover leftover state.
async function releaseOsSandboxAfterIncompleteShutdown(reason: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const retirement = new AbortController();
  const deadline = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => {
      resolve("timed-out");
      retirement.abort();
    }, OS_SANDBOX_RELEASE_FALLBACK_WAIT_MS);
    timer.unref?.();
  });
  try {
    const status = await Promise.race([releaseOsSandboxForExit(retirement.signal).then(() => "completed" as const), deadline]);
    if (status === "timed-out") log.error({ reason }, "shutdown: OS sandbox runtime reset did not finish before exit");
  } catch (error) {
    log.error({ reason }, "shutdown: OS sandbox runtime reset failed: %s", errorMessage(error));
  } finally {
    clearTimeout(timer);
  }
}

export type AppShutdownCleanupOutcome = "completed" | "skipped" | "timed-out" | "failed";
let appShutdownCleanupPromise: Promise<AppShutdownCleanupOutcome> | null = null;

// A quit before boot loads has no shell owner. Once bound, start both stops
// synchronously, even if the startup barrier never settles.
function stopBackgroundShells(signal: AbortSignal): Promise<void> | undefined {
  const runtime = getServiceShutdown();
  if (!runtime) return;
  return Promise.all([
    runtime.backgroundShellManager.stopAllHeldShells(signal),
    runtime.backgroundShellManager.stopAllContainedBackground(signal),
  ]).then(() => {});
}

// Stop a rejected or interrupted bootstrap before AppServices is published.
export async function runIncompleteBootShutdown(host: BootHost | undefined = shutdownHost): Promise<AppShutdownCleanupOutcome> {
  const reason = INCOMPLETE_BOOT_SHUTDOWN_REASON;
  setAppShutdownStarted(true);
  sealMxcHolderLifetimeAdmission(reason);
  sealManagedChildProcessAdmission(reason);
  const heldStop = new AbortController();
  const heldCleanup = stopBackgroundShells(heldStop.signal);
  runShutdownHooks();
  const result = await runCleanupWithHardTimeout(signal => {
    stopQueriesOnAbort(signal);
    return cleanupIncompleteBoot(host, signal, heldCleanup);
  }, resolveShutdownCleanupTimeoutMs(undefined));
  if (result.status !== "completed") heldStop.abort();
  return finishIncompleteBootShutdown(result);
}

// This private child is outside the managed process pool. Even when an
// earlier shutdown stage hangs, retire its restart authority on the deadline.
function stopQueriesOnAbort(signal: AbortSignal): void {
  const queries = sessionCore();
  if (!queries) return;
  // Include outstanding turn releases and listener retirement in the same
  // control-only wait allowance as the final process shutdown.
  queries.beginShutdown();
  const stop = () => {
    void queries.shutdown()?.catch(() => log.warn("shutdown: session service did not confirm exit"));
  };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
}

// Let a transaction already staging an incremental update finish before sandbox
// retirement revokes it. A stalled owner must not consume the quit deadline.
// Expiry leaves the durable repair marker and the ordinary shutdown backstop.
async function settleSessionIndex(signal: AbortSignal): Promise<void> {
  const pending = activeIndexPublication();
  if (!pending || !windowsQueryCore()?.ownsProfile || signal.aborted) return;
  const result = await runWithAbortableDeadline(() => pending, { deadlineMs: 1_000, callerAbortSignal: signal });
  if (!result.ok && result.reason === "deadline") log.warn("shutdown: session index still pending at owner retirement");
}

async function cleanupIncompleteBoot(host: BootHost | undefined, signal: AbortSignal, heldCleanup: Promise<void> | undefined): Promise<void> {
  const reason = INCOMPLETE_BOOT_SHUTDOWN_REASON;
  const failures: unknown[] = [];
  const stages = [
    () => bootRationaleHostStop?.(),
    // Close plugin admission before MCP disconnects, then stop the runtime only after in-flight MCP calls finish.
    () => bootPluginShutdown?.closeAdmission(),
    () => bootMcpDisconnect?.(),
    () => bootPluginShutdown?.stopRuntime(signal),
    () => closeMarketplace?.(),
    () => settleSessionIndex(signal),
    () => sessionCore()?.shutdown(),
    () => getServiceShutdown()?.stopHostDocumentEngineSessions(),
    () => getServiceShutdown()?.stopSubscriptionRuntimes(),
    () => disposeBrowserUploads(),
    () => forceKillAllTerminalsForShutdown(),
    () => drainMxcHolderLifetimes(),
    () => heldCleanup,
    () => forceKillAndDrainManagedChildProcesses(reason),
    () => releaseOsSandboxForExit(signal),
    () => host?.close(),
  ];
  for (const stage of stages) {
    if (signal.aborted) return;
    try { await stage(); } catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, "incomplete host bootstrap cleanup failed");
}

async function finishIncompleteBootShutdown(result: { status: "completed" | "failed" | "timed-out" }): Promise<AppShutdownCleanupOutcome> {
  const reason = INCOMPLETE_BOOT_SHUTDOWN_REASON;
  if (result.status !== "completed") {
    forceKillManagedChildProcesses(reason);
    // PTYs use a separate native owner. Signal them even if an earlier stage exhausted the deadline; a zero wait budget does not extend that deadline.
    await forceKillAllTerminalsForShutdown(0);
    await releaseOsSandboxAfterIncompleteShutdown(reason);
    log.error({ status: result.status }, "incomplete host bootstrap cleanup did not complete");
  } else {
    log.info("shutdown cleanup completed");
  }
  await flushLogDestinations();
  closeFileLogSink();
  setAppShutdownCompleted(true);
  return result.status;
}

const FORCED_INVOCATION_COMMIT_RESERVE_MS = 2_000;

export async function runAppShutdownCleanup(options: {
  reason: "before-quit" | "app-update-install";
  exitOnTimeout: boolean;
  resourceStartup?: { settled: Promise<void>; cancel(): void };
  invocationCommitReserveMs?: number;
}): Promise<AppShutdownCleanupOutcome> {
  let svc = getServices();
  if ((!svc && !options.resourceStartup) || isAppShutdownCompleted()) return "skipped";
  if (appShutdownCleanupPromise) return appShutdownCleanupPromise;

  setAppShutdownStarted(true);
  getServiceShutdown()?.beginToolInvocationShutdown();
  sealMxcHolderLifetimeAdmission(options.reason);
  sealManagedChildProcessAdmission(options.reason);
  // Stop home permission helpers outside the managed child pool and refuse new scans.
  stopWindowsHomeBoundaryRuns();
  const cleanupTimeoutMs = resolveShutdownCleanupTimeoutMs(
    svc?.settingsService.get("system")?.shutdownCleanupTimeoutMs,
  );
  const heldStop = new AbortController();
  const heldCleanup = stopBackgroundShells(heldStop.signal);
  appShutdownCleanupPromise = (async () => {
    const result = await runCleanupWithHardTimeout(async (signal) => {
      stopQueriesOnAbort(signal);
      if (options.resourceStartup) {
        // Cancellation stops subsequent boot phases; retain in-flight resource ownership until settlement or the same hard deadline.
        options.resourceStartup.cancel();
        await options.resourceStartup.settled.catch(() => {});
        if (signal.aborted) return;
        svc = getServices();
      }
      if (!svc) {
        await cleanupIncompleteBoot(shutdownHost, signal, heldCleanup);
        return;
      }
      const { backgroundShellManager, interruptRunningTurnsForExit, saveFinishedCheckpointSteps, stopHostDocumentEngineSessions, stopSubscriptionRuntimes } = requireServiceShutdown();
      // Keep runtime children through normal plugin teardown, but stop them on earlier failure or timeout without masking the original error.
      let subscriptionRuntimesStopped = false;
      let holderDrainAttempted = false;
      let shutdownFailure: unknown;
      let shutdownFailed = false;
      let holderDrainFailure: unknown;
      let holderDrainFailed = false;
      try {
      // Release global shortcuts before async shutdown steps can hang or throw.
      shutdownHost?.desktop?.beforeShutdown();
      // Dispose the always-on-top dock before later stages can wedge; peek without creating a dock solely for teardown.

      if (signal.aborted) return;
      // Running turns first, before any stage that can stall: each is aborted as `host-exit` and given a bounded moment to write its interrupted row, so the
      // session reopens with the partial answer and Continue.
      const interrupted = await interruptRunningTurnsForExit(RUNNING_TURN_EXIT_WAIT_MS);
      if (interrupted.turns > 0) {
        log.info(
          { turns: interrupted.turns, settled: interrupted.settled },
          "shutdown: interrupted running turns",
        );
      }
      if (signal.aborted) return;
      if (closeMarketplace) await closeMarketplace();
      if (signal.aborted) return;
      // Running turns have settled before document unload can close their native page and terminal owners.
      await shutdownHost?.desktop?.closeDocuments(signal);
      if (signal.aborted) return;
      // Turns and editors write no more files of the person's now.
      await saveFinishedCheckpointSteps();
      if (signal.aborted) return;
      // Await converter exit and private-directory cleanup before service teardown and the generic child drain.
      await stopHostDocumentEngineSessions();
      if (signal.aborted) return;
      await disposeBrowserUploads();
      await browserTabRegistry.flushBindingWrites().catch((error: unknown) => {
        log.error({ error }, "shutdown: tab bindings could not be persisted");
      });
      if (signal.aborted) return;
      // Stop ingress and retire discovery before tearing down the shared conversation runtime.
      if (transports) {
        await transports.stopLocalApiServer();
        if (signal.aborted) return;
        await transports.stopTailnetObserverServer();
        if (signal.aborted) return;
        await transports.stopTelegramBridgeServer?.();
        if (signal.aborted) return;
        await transports.stopRemoteA2AReceiverServer?.();
        if (signal.aborted) return;
      }
      // Bound shutdown routines so a stalled model call cannot hold quit indefinitely.
      await runShutdownRoutines(svc);
      if (signal.aborted) return;
      // Shutdown-trigger routines may make normal host LLM calls. Keep the subscription runtime live for them, then stop it
      // immediately at the service-shutdown boundary so no later teardown can create a new text session.
      await stopSubscriptionRuntimes();
      subscriptionRuntimesStopped = true;
      if (signal.aborted) return;
      // Plugin admission closes before services shut down — MCP disconnects there — so no post-commit MCP publication or new plugin dispatch can open after
      // it. Service shutdown cancels and joins admitted tool invocations before the runtime stops.
      svc.pluginRuntime.beginShutdown();
      await svc.shutdown?.();
      if (signal.aborted) return;
      // After service shutdown, admit no broker shells and await terminal ownership evidence for every remote handle.
      // Local child drain cannot prove remote termination; transport failure is explicit and external workload release remains the backstop.
      backgroundShellManager.disposeAllBrokerShells(signal);
      const brokerCleanupReports = await backgroundShellManager.waitForAllBrokerCleanup();
      const unprovenBrokerCleanup = brokerCleanupReports.filter((report) =>
        report.state !== "complete" ||
        report.outcomes.some((outcome) => outcome.requiresExternalRelease),
      );
      if (unprovenBrokerCleanup.length > 0) {
        throw new Error(
          `workload-broker:shutdown-cleanup-unproven:${unprovenBrokerCleanup.length}`,
        );
      }
      if (signal.aborted) return;
      // Interactive terminals have their own child tracker and need a separate stop.
      await forceKillAllTerminalsForShutdown();
      // Bounded by the same deadline as every other stage: plugin generations still retiring when it passes are named, and the backstop below ends them.
      await svc.pluginRuntime.stopAll({ signal });
      if (signal.aborted) return;
      holderDrainAttempted = true;
      await drainMxcHolderLifetimes();
      // macOS: the holder label watcher's quit sweep, after every holder was drained.
      if (process.platform === "darwin") await (await import("../permissions/seatbelt-holder-boot.js")).stopSeatbeltHolderBootServices();
      await heldCleanup;
      if (signal.aborted) return;
      // An unsettled turn may still publish a running result. Its verified marker stays available to boot recovery.
      if (interrupted.settled) await svc.finalizeBackgroundShellsForExit?.();
      if (signal.aborted) return;
      // Runtime stop hooks can return after scheduling TERM→KILL. Keep the app alive for a bounded definitive-exit drain so the sandbox runtime/HOME finalizers run before
      // the application exits.
      await forceKillAndDrainManagedChildProcesses(`${options.reason} graceful shutdown`);
      if (signal.aborted) return;
      await settleSessionIndex(signal);
      if (signal.aborted) return;
      await releaseOsSandboxForExit(signal);
      } catch (error) {
        shutdownFailed = true;
        shutdownFailure = error;
      } finally {
        const queries = sessionCore();
        if (queries) {
          try { await queries.shutdown(); } catch (error) {
            shutdownFailure = shutdownFailed ? new AggregateError([shutdownFailure, error], "Core shutdown failed") : error;
            shutdownFailed = true;
          }
        }
        if (!subscriptionRuntimesStopped) {
          try {
            await stopSubscriptionRuntimes();
          } catch {
            // Preserve the original shutdown-stage failure. The failed branch below performs a managed-child force-kill as the final fallback.
            log.warn("shutdown: subscription runtime fallback stop failed");
          }
        }
        // An earlier stage may have failed before plugin teardown. Retain each
        // native owner through its own cleanup before the generic kill backstop.
        if (!holderDrainAttempted) {
          try { await drainMxcHolderLifetimes(); } catch (error) {
            holderDrainFailed = true;
            holderDrainFailure = error;
          }
        }
      }
      if (holderDrainFailed) {
        if (shutdownFailed) throw new AggregateError([shutdownFailure, holderDrainFailure], "Application and container holder cleanup failed");
        throw holderDrainFailure;
      }
      if (shutdownFailed) throw shutdownFailure;
    }, cleanupTimeoutMs);

    if (result.status !== "completed") heldStop.abort();
    if (!svc) return finishIncompleteBootShutdown(result);

    const { sealToolInvocations, drainToolInvocationsForExit, pendingToolInvocationCount, unsettledTerminalTools } = requireServiceShutdown();
    const cardGates = [svc.approvalGate, svc.askUserQuestionGate];
    const drainAfterForceKill = async (): Promise<void> => {
      // Start queued tool claims at the seal so the host can settle them.
      try { sealToolInvocations(); } catch (error) {
        log.warn("shutdown: tool invocation seal failed: %s", errorMessage(error));
      }
      // Parked cards hold no admission signal; cancel them while their rows can still be written.
      for (const gate of cardGates) {
        try { gate?.disposeAll(); } catch (error) {
          log.warn("shutdown: parked card cancel failed: %s", errorMessage(error));
        }
      }
      // Claim terminal outcomes for executors that are still parked.
      const outcome = await drainToolInvocationsForExit(
        options.invocationCommitReserveMs ?? FORCED_INVOCATION_COMMIT_RESERVE_MS,
      );
      if (outcome !== "committed") {
        log.error({ outcome, ...unsettledTerminalTools() }, "permission terminal rows did not settle before exit");
      }
    };

    if (result.status === "timed-out") {
      const pendingToolInvocations = pendingToolInvocationCount();
      // Force-kill BEFORE the log line so killedChildCount reflects what actually happened, not an optimistic pre-kill count.
      const killedChildCount = forceKillManagedChildProcesses(`${options.reason} cleanup timeout`);
      await drainAfterForceKill();
      await releaseOsSandboxAfterIncompleteShutdown(`${options.reason} cleanup timeout`);
      await shutdownHost?.close();
      log.error({
        timeoutMs: cleanupTimeoutMs,
        killedChildCount,
        pendingToolInvocations,
        reason: options.reason,
      }, "shutdown cleanup timed out");
      // Flush the logger so the diagnostic above (and any preceding warn about which subsystem hung) makes it to disk before the process leaves.
      await flushLogDestinations();
      // Close the file log sink last so no shutdown or timeout diagnostic is lost.
      closeFileLogSink();
      setAppShutdownCompleted(true);
      if (options.exitOnTimeout) {
        // A hard exit here never reaches `will-quit`, so the code a headless run already chose is applied directly; a desktop run chose none.
        if (!shutdownHost) throw new Error("shutdown-host-unavailable");
        shutdownHost.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
      }
      return "timed-out";
    }

    if (result.status === "failed") {
      // A failed lifecycle stage may have prevented a runtime-owned child from acknowledging its graceful stop. The normal stop ran in the cleanup finally
      // block; this is only the last-resort descendant-safe backstop.
      const killedChildCount = forceKillManagedChildProcesses(`${options.reason} cleanup failed`);
      await drainAfterForceKill();
      await releaseOsSandboxAfterIncompleteShutdown(`${options.reason} cleanup failed`);
      await shutdownHost?.close();
      log.error(
        { killedChildCount },
        "%s: shutdown cleanup failed: %s",
        options.reason,
        errorMessage(result.error),
      );
      await flushLogDestinations();
      // LAST step (failed path): close the file sink after the failure diagnostic has been flushed. See the timed-out branch above.
      closeFileLogSink();
      setAppShutdownCompleted(true);
      return "failed";
    }

    await shutdownHost?.close();
    log.info("shutdown cleanup completed");
    // LAST step (happy path): flush any remaining buffered logs, then close the production log file sink after every shutdown step has logged.
    await flushLogDestinations();
    closeFileLogSink();
    setAppShutdownCompleted(true);
    return "completed";
  })();

  return appShutdownCleanupPromise;
}
