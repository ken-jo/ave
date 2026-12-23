import type { WindowsExtensionAttempt } from "../../permissions/windows-extension-lifecycle.js";
import { mxcHolderWorkloadCommand } from "../../permissions/mxc-holder-host.js";
import type { WindowsExtensionMxcAdmission } from "../../permissions/windows-extension-launch.js";
import { homedir } from "node:os";
import { bindAveHomeAuthority } from "../../shared/ave-home-authority.js";
import { statSync } from "node:fs";
import { posix as posixPath, win32 as winPath } from "node:path";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import type { MxcHolderProcess } from "../../permissions/confined-child.js";
import { isMxcConfinedChildLive, spawnMxcConfinedChild, type MxcConfinedChildSpawn } from "../../permissions/confined-child.js";
import { assertMxcHolderStaging, type MxcExtensionFilesystemOwnership } from "../../permissions/mxc-filesystem-ownership.js";
import { requireExtensionStagingParent } from "../../permissions/windows-extension-start-integrity.js";
import { parseMxcHolderCommand } from "../../permissions/mxc-holder-command.js";
import { atOrUnder } from "../../permissions/mxc-posix.js";
import { posixExecutableReadRoot } from "../../shared/posix-executable-read-root.js";
import { registerMxcPluginChildHolder } from "../../permissions/mxc-holder-lifetime.js";
import { isWindowsPathAtOrUnder } from "../../permissions/mxc-windows.js";
import { MxcProcessCleanupError, MxcProcessContractError } from "../../permissions/mxc-extension-errors.js";
import { PluginChildTerminationUnverifiedError, terminationUnverified, type ChildLink } from "./plugin-child-transport.js";
import type { DelegatedWorkerConfinement } from "./host-api-dispatcher.js";
import { windowsCommandLine } from "../../shared/windows-command-line.js";
import { capturePluginStderr } from "./plugin-stderr.js";
import { pacePluginChildInput } from "./plugin-child-credit.js";
import { createLogger } from "../../lib/logger.js";
import { errorMessage } from "../../shared/error-message.js";

const log = createLogger("mxc-plugin-child");

/** The backend planner's part of one incarnation's admission, never supplied by a manifest or a child message. The command,
 * arguments, cwd, environment and grants are not here: the adapter derives them from the host's intent and envelope. */
export interface MxcPluginChildLaunch {
  /** `<staging parent>\<opaque-id>\…` (`mxcStagingParent`), see `assertMxcHolderStaging`. */
  readonly home: string;
  readonly temp: string;
  /** Captured by the host from the owning incarnation. Its write roots must contain the staging directory and every
   * envelope write root, or row-2 admission refuses the spawn. */
  readonly filesystemOwnership: MxcExtensionFilesystemOwnership;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  /** Release the planner's own state (staging tree, ownership capture) only after verified termination. */
  release(): void | Promise<void>;
}

export interface MxcPluginChild {
  readonly link: ChildLink;
  readonly pid: number;
  /** The container it runs in, reported only after native spawn and transport setup. Not named `confinement`: that
   * key marks the legacy confined child. */
  readonly containerConfinement: MxcConfinedChildSpawn["confinement"] | "unconfined";
  /** Rejecting means termination is unverified; the owner must refuse replacement. */
  waitForExit(): Promise<void>;
  /** Told synchronously, once, when termination begins for any reason; replayed to late listeners. */
  onTerminating(handler: () => void): void;
  readonly deadlineRecovery?: {
    begin(): void;
    retryRelease(): Promise<void>;
    quarantine(): void;
  };
}

/** Adapt the owned streams without letting stream payloads or the supervisor PID select the recipient. */
export function attachMxcPluginChild(owned: MxcHolderProcess, launch: Pick<MxcPluginChildLaunch, "signal" | "release">, pluginId: string,
  confinement: MxcPluginChild["containerConfinement"], sensitiveValues?: readonly string[],
  holder?: { isRecovering(): boolean; beginRecovery(): void; retryRelease(): Promise<void>; quarantine(): void }): MxcPluginChild {
  // Always take diagnostics, even when protocol construction has not begun.
  capturePluginStderr(owned.stderr, pluginId, sensitiveValues);
  let cleanup: Promise<void> | undefined;
  let terminating = false;
  let exitCode: number | undefined;
  const terminatingHandlers = new Set<() => void>();
  let fault: string | undefined;
  let resolveExit!: (reason: string) => void;
  const exited = new Promise<string>((resolve) => { resolveExit = resolve; });
  let settleFirstRelease!: (result: Promise<void>) => void;
  const firstRelease = new Promise<void>((resolve) => { settleFirstRelease = resolve; });
  const faults = new Set<(reason: string) => void>();
  const reportFault = (error: unknown): void => {
    if (fault !== undefined) return;
    fault = errorMessage(error);
    for (const handler of faults) handler(fault);
  };
  const release = (reason: string, retry = false) => Promise.resolve().then(async () => {
    // After a stop deadline, the parent lifetime starts and verifies both releases.
    if (!holder?.isRecovering()) await owned.dispose();
    await (retry && holder ? holder.retryRelease() : launch.release());
    resolveExit(reason);
  });
  const stop = (reason: string): Promise<void> => {
    if (cleanup) return cleanup;
    terminating = true;
    const startedAt = performance.now();
    log.debug("terminating native child %s: %s", pluginId, reason);
    // Publish cleanup before a listener can reenter termination.
    cleanup = release(reason);
    settleFirstRelease(cleanup);
    const outcome = () => ({ pluginId, code: exitCode ?? null, elapsedMs: Math.round(performance.now() - startedAt) });
    cleanup.then(
      () => log.info(outcome(), "contained plugin process ended"),
      (error: unknown) => log.warn({ ...outcome(), error: errorMessage(error) }, "contained plugin process end is not confirmed"),
    );
    for (const handler of terminatingHandlers) handler();
    return cleanup;
  };
  // A failed completion is a fault, never death evidence. Disposal must still
  // confirm termination before onGone, release, or replacement can proceed.
  void owned.completion.then(
    (result) => {
      exitCode = result.exitCode;
      return stop(`Plugin child exited code=${result.exitCode} timedOut=${result.timedOut}`);
    },
    (error: unknown) => { reportFault(error); return stop("Plugin child terminated after a stream fault"); },
  ).catch(reportFault);
  void firstRelease.catch(reportFault);
  const abort = (): void => {
    reportFault(new MxcProcessContractError("Plugin child admission was revoked"));
    void stop("Plugin child admission was revoked");
  };
  launch.signal.addEventListener("abort", abort, { once: true });
  void firstRelease.finally(() => launch.signal.removeEventListener("abort", abort)).catch(() => {});
  if (launch.signal.aborted) abort();
  // Process-kind programs speak the wire directly over their own standard streams.
  const transport = sensitiveValues === undefined ? pacePluginChildInput(owned.stdout, owned.stdin)
    : { input: owned.stdout, output: owned.stdin };
  return {
    pid: owned.id,
    containerConfinement: confinement,
    waitForExit: () => firstRelease,
    ...(holder ? { deadlineRecovery: {
      begin: holder.beginRecovery,
      retryRelease: () => release("Plugin child retired after its stop deadline", true),
      quarantine: holder.quarantine,
    } } : {}),
    onTerminating: (handler) => {
      terminatingHandlers.add(handler);
      if (terminating) handler();
    },
    link: {
      ...transport,
      terminate: (reason) => { void stop(reason); },
      onGone: (handler) => { void exited.then(handler).catch(() => {}); },
      onFault: (handler) => {
        faults.add(handler);
        if (fault !== undefined) handler(fault);
      },
    },
  };
}

/** The launch intent the host derived; the admitted request must run exactly this. */
export interface MxcPluginChildIntent {
  readonly pluginId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly interpretedFiles?: readonly string[];
  readonly cwd: string;
  /** The SAME envelope the dispatch table checks delegated workers against. */
  readonly envelope: DelegatedWorkerConfinement;
  readonly floorPierces: readonly string[];
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly processEnv?: Readonly<Record<string, string>>;
}

/** Compare the exact command and physical cwd the holder admitted. */
export function assertLaunchMatchesIntent(request: ContainerRequest, intent: Pick<MxcPluginChildIntent, "command" | "args" | "cwd">): void {
  const wrapped = parseMxcHolderCommand(request.command);
  if (!wrapped) throw new MxcProcessContractError("Admitted plugin request does not use the holder bootstrap");
  if (wrapped.originalLine !== windowsCommandLine(intent.command, intent.args)) {
    throw new MxcProcessContractError("Admitted plugin request does not run the derived command");
  }
  if (request.workingDirectory !== intent.cwd) {
    throw new MxcProcessContractError("Admitted plugin request does not use the derived working directory");
  }
}

/** The envelope reads, the runtime's directory, and the entry's directory unless another read root already covers it or
 * it lies inside an archive: a packaged entry sits in `app.asar`, a file, which the runtime's own directory covers. */
function pluginChildReadRoots(envelopeReads: readonly string[], command: string, entry: string | undefined): string[] {
  const windows = process.platform === "win32";
  const path = windows ? winPath : posixPath;
  const roots = [...new Set([...envelopeReads, windows ? path.dirname(command) : posixExecutableReadRoot(command)])];
  if (entry === undefined) return roots;
  const entryDirectory = path.dirname(entry);
  const inArchive = entryDirectory.split(/[\\/]/u).some((segment) => segment.toLowerCase().endsWith(".asar"));
  const contains = windows ? isWindowsPathAtOrUnder : (path: string, root: string) => atOrUnder(path, root, true);
  if (inArchive) return roots;
  const granted = roots.some((root) => contains(entryDirectory, root)) ? roots : [...roots, entryDirectory];
  if (process.platform !== "darwin") return granted;
  // macOS: an unpacked entry (a development build) loads the main bundle's external packages from the nearest node_modules
  // above it, and Node reads the package.json beside it for the entry's package scope; a packaged app keeps both inside
  // its archive. Granted like the entry, they never depend on the read carve. The rest of that folder stays ungranted.
  // The walk stays inside the checkout whose node_modules holds the runtime: never above it, never for a runtime that is
  // not a checkout's, and never when that checkout is the home folder or the root.
  const checkout = runtimeCheckout(command);
  if (checkout === undefined || !atOrUnder(entryDirectory, checkout, true)) return granted;
  const modules = nearestNodeModules(entryDirectory, checkout);
  if (modules === undefined) return granted;
  const manifest = posixPath.join(posixPath.dirname(modules), "package.json");
  const extra = [modules, ...(statSync(manifest, { throwIfNoEntry: false })?.isFile() === true ? [manifest] : [])];
  return [...granted, ...extra.filter((path) => !granted.some((root) => contains(path, root)))];
}

/** The folder whose node_modules holds the runtime (`<checkout>/node_modules/electron/...`); undefined otherwise. */
function runtimeCheckout(command: string): string | undefined {
  const index = command.indexOf("/node_modules/");
  if (index <= 0) return undefined;
  const checkout = command.slice(0, index);
  return checkout === posixPath.resolve(homedir()) ? undefined : checkout;
}

/** The nearest node_modules from `from` up to `bound`, both inclusive; never above `bound`. */
function nearestNodeModules(from: string, bound: string): string | undefined {
  for (let dir = from; ; dir = posixPath.dirname(dir)) {
    const candidate = posixPath.join(dir, "node_modules");
    if (statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true) return candidate;
    if (dir === bound || dir === "/") return undefined;
  }
}

/** Admission is row 2's (`spawnMxcConfinedChild`): start guard, plan readiness, filesystem ranking, sibling-root and
 * executable nesting checks, HOME/temp placement, the single-use receipt and the executable re-measure in `beforeSpawn`.
 * This adds the plugin rules on top: the staging layout, the intent check on the measured request, the registration
 * recheck (through `assertStillValid`, so it also runs inside `beforeSpawn`), and quarantine on unverified termination.
 * No retries or fallback after admission. */
export async function spawnMxcPluginChild(
  launch: MxcPluginChildLaunch,
  intent: MxcPluginChildIntent,
  /** Attached before the post-spawn recheck, so even a child terminated inside this call is reported. */
  onTerminating?: () => void,
  admission?: WindowsExtensionMxcAdmission & { readonly attempt: WindowsExtensionAttempt },
): Promise<MxcPluginChild> {
  // A Windows holder runs the holder image (a development build's staged copy) in place of this process's own image.
  intent = { ...intent, command: mxcHolderWorkloadCommand(intent.command) };
  const admitStart = bindAveHomeAuthority();
  let stageStarted = performance.now();
  const logStage = (stage: string): void => {
    const now = performance.now();
    log.debug({ pluginId: intent.pluginId, stage, elapsedMs: Math.round(now - stageStarted) }, "confined plugin child startup");
    stageStarted = now;
  };
  let admitted: MxcConfinedChildSpawn;
  let recoveringDeadline = false;
  try {
    launch.assertCurrent();
    if (launch.signal.aborted) throw new MxcProcessContractError("Plugin child admission was revoked");
    const staging = assertMxcHolderStaging({ stagingParent: requireExtensionStagingParent(), home: launch.home, temp: launch.temp });
    const args = Object.freeze([...intent.args]);
    const allowRead = pluginChildReadRoots(intent.envelope.read, intent.command, intent.processEnv ? undefined : args[0]);
    const interpretedFiles = Object.freeze([...(intent.interpretedFiles ?? [])]);
    admitted = await spawnMxcConfinedChild({
      command: intent.command,
      args,
      cwd: intent.cwd,
      home: launch.home,
      temp: launch.temp,
      stagingRoot: staging,
      filesystemOwnership: launch.filesystemOwnership,
      ...(intent.envelope.directoryReadGrants === undefined ? {} : {
        approvedDirectoryReads: intent.envelope.directoryReadGrants.grants,
        assertDirectoryReadAuthorityCurrent: intent.envelope.directoryReadGrants.assertCurrent,
      }),
      // One holder per incarnation: row 2 refuses a holder it already admitted.
      holder: {},
      label: `plugin-child:${intent.pluginId}`,
      egressOwner: { kind: "worker", role: "plugin-child", pluginId: intent.pluginId },
      allowRead: [...new Set([...allowRead, ...interpretedFiles.map((file) => posixExecutableReadRoot(file))])],
      ...(interpretedFiles.length ? { interpretedFiles } : {}),
      allowWrite: [...intent.envelope.write, staging],
      floorPierces: intent.floorPierces,
      baseEnv: intent.baseEnv,
      ...(intent.processEnv ? { holderEnv: intent.processEnv } : {}),
      signal: launch.signal,
      beforeCreate: async () => logStage("admission-and-preflight"),
      onWindowsProcessOwned: () => logStage("supervisor-spawn"),
      deferUnverifiedTermination: () => recoveringDeadline,
      assertStillValid: () => {
        launch.assertCurrent();
        if (launch.signal.aborted) throw new MxcProcessContractError("Plugin child admission was revoked");
        admitStart();
      },
      // Checked on a snapshot of the exact request admission later consumes, so this is the request that runs. A macOS
      // launch is composed from these very command, arguments and directory, so there is no request to compare.
      ...(process.platform === "win32" ? {
        ...(admission ? { windowsAttempt: admission.attempt } : {}),
        ...(admission?.allowProtectedNameLimitation && !intent.envelope.directoryReadGrants?.grants.length
          ? { allowProtectedNameLimitation: true } : {}),
        ...(admission?.assertDefinitionCurrent ? { assertDefinitionCurrent: admission.assertDefinitionCurrent } : {}),
        assertRequest: (request: ContainerRequest, cwd: string) => assertLaunchMatchesIntent(request, { ...intent, cwd }),
      } : {}),
    });
    logStage("container-ready");
  } catch (error) {
    // Unverified startup cleanup keeps the planner's state: the process may still exist.
    if (error instanceof MxcProcessCleanupError) throw new PluginChildTerminationUnverifiedError(intent.pluginId, { cause: error });
    await launch.release();
    throw error;
  }
  const child = attachMxcPluginChild(admitted.process, {
    signal: launch.signal,
    release: async () => {
      await admitted.release();
      await launch.release();
    },
  }, intent.pluginId, admitted.confinement, intent.processEnv && Object.values(intent.processEnv),
  admitted.confinement === "windows-mxc" ? {
    isRecovering: () => recoveringDeadline,
    beginRecovery: () => { recoveringDeadline = true; },
    retryRelease: async () => {
      await (admitted.retryRelease ?? admitted.release)();
      await launch.release();
    },
    quarantine: () => admitted.quarantineRelease?.(),
  } : undefined);
  // This plugin's contained workers bind to this incarnation, and to none once its termination begins.
  child.onTerminating(registerMxcPluginChildHolder(intent.pluginId, admitted, () => isMxcConfinedChildLive(admitted)));
  if (onTerminating) child.onTerminating(onTerminating);
  try {
    launch.assertCurrent();
    if (launch.signal.aborted) throw new MxcProcessContractError("Plugin child admission was revoked");
    return child;
  } catch (error) {
    child.link.terminate(`refused after spawn: ${errorMessage(error)}`);
    try {
      await child.waitForExit();
    } catch (cleanupError) {
      throw terminationUnverified(intent.pluginId, error, cleanupError);
    }
    throw error;
  }
}
