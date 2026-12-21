import { errorMessage } from "../../shared/error-message.js";
import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import type { Readable, Writable } from "node:stream";
import { getSystemErrorMap, stripVTControlCharacters, types } from "node:util";
import { scrubDiagnosticSecrets } from "../../shared/dlp.js";
import type { MxcBundledHolderInput } from "../../sandbox/wrap-bundled-command.js";
import { isMxcBootstrapWin32Status, MxcLaunchRejectedError, MxcProcessCleanupError } from "../../permissions/mxc-extension-errors.js";
import { mxcHolderAppEntry, mxcHolderWorkloadCommand } from "../../permissions/mxc-holder-host.js";
import { spawnLinuxOfflineHolder, spawnMxcBundledHolder, spawnSeatbeltOfflineHolder } from "../../sandbox/wrap-bundled-command.js";
import { isCodeSandboxApi, isCodeSandboxMethod, type CodeSandboxApi, type CodeSandboxMethod } from "./code-sandbox-api.js";
import { hasOnlyKeys, isRecord } from "../../shared/is-record.js";
import { createCompactLogger } from "../../lib/logger.js";
import { raceWithTimeout } from "../../shared/abortable-deadline.js";
import { assertMxcHolderReplacementScopeAvailable } from "../../permissions/mxc-holder-lifetime.js";
import { containerHolderStopMs, TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { posixExecutableReadRoot } from "../../shared/posix-executable-read-root.js";
import { buildSafeChildEnv } from "../../tools/safe-env.js";
import { mainDir, projectRoot } from "../main-paths.js";
import { forceKillManagedChildProcess, spawnManaged } from "../managed-child-processes.js";
import { browserCodeHolderUnavailableReason, type BrowserCodeHolderUnavailableReason } from "./browser-code-holder-admission.js";
import { onSandboxStatusChanged } from "../../permissions/sandbox-capability.js";
import {
  dropBrowserCodeStandby,
  hasBrowserCodeStandby,
  putBrowserCodeStandby,
  releaseBrowserCodeStandbys,
  takeBrowserCodeStandby,
  type BrowserCodeStandbyEntry,
  beginBrowserCodeStandbyRun,
  browserCodeStandbyRunMayArm,
  finishBrowserCodeStandbyRun,
  type BrowserCodeStandbyRun,
} from "./browser-code-standby.js";
import {
  CODE_SANDBOX_LIMITS,
  CODE_SANDBOX_CHILD_FILE,
  decodeCodeSandboxFrames,
  encodeCodeSandboxFrame,
  type BrowserCodeCallPayload,
  type CodeSandboxHostMessage,
} from "./browser-code-sandbox-protocol.js";

const HOLDER_LABEL = "browser-code-sandbox";
const log = createCompactLogger(HOLDER_LABEL);
const require = createRequire(import.meta.url);
const KNOWN_STARTUP_CODES = new Set([
  "sandbox-entry-missing", "sandbox-entry-boundary-invalid", "sandbox-unavailable",
  "sandbox-confinement-mismatch", "sandbox-protocol", "sandbox-pipe-closed", "sandbox-exited",
  "sandbox-startup-timeout", "sandbox-aborted", "sandbox-cleanup-unverified",
]);
const KNOWN_ERRNOS = new Set([
  ...Array.from(getSystemErrorMap().values(), ([name]) => name),
  "ABORT_ERR", "ERR_ACCESS_DENIED", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_ARG_VALUE",
  "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_DLOPEN_FAILED", "ERR_UNKNOWN_FILE_EXTENSION",
]);

const MXC_STARTUP_ERROR_CODES = new Map([
  ["MxcBootstrapRefusedError", "bootstrap-refused"],
  ["MxcCapabilityUnavailableError", "capability-unavailable"],
  ["MxcBaseContainmentUnavailableError", "capability-unavailable"],
  ["MxcNativeCallStackError", "capability-unavailable"],
  ["MxcIntegrityError", "integrity"],
  ["MxcLaunchRejectedError", "launch-rejected"],
  ["MxcProcessCleanupError", "cleanup-unverified"],
  ["MxcProcessContractError", "contract"],
  ["MxcSupervisorLostError", "supervisor-lost"],
  ["MxcWritableDenyAncestorError", "writable-deny-ancestor"],
  ["MxcProtectedNameLimitationError", "writable-deny-ancestor"],
  ["MxcImagePathUnverifiedError", "image-path-unverified"],
  ["MxcInstallAclWeakError", "install-acl-weak"],
  ["MxcExecutableNotAdmissibleError", "executable-not-admissible"],
  ["MxcHolderEnvironmentRefusedError", "holder-environment-refused"],
]);
// The SDK accepts future wire codes at runtime. Only the pinned SDK's closed set may reach the log.
const MXC_SDK_ERROR_CODES = new Set([
  "malformed_request", "unsupported_containment", "unsupported_phase", "backend_unavailable",
  "malformed_id", "stale_id", "not_provisioned", "not_started", "already_started",
  "already_stopped", "policy_validation", "backend_error",
]);

/** `none`: no offline holder could be admitted, so the interpreter ran in a separate child process without OS confinement. */
type BrowserCodeConfinement = "macos-seatbelt" | "linux-container" | "windows-mxc" | "none";
type StartupStage = "entry-check" | "holder-admission" | "holder-launch" | "pipe-setup" | "worker-ready" | "launch-timeout" | "ready-timeout" | "cancelled" | "standby";
type WindowsStartupProcess = Parameters<NonNullable<MxcBundledHolderInput["onWindowsProcessOwned"]>>[0];

export class BrowserCodeHostRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserCodeHostRefusalError";
  }
}

export class BrowserCodeSandboxProcessError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BrowserCodeSandboxProcessError";
    this.code = code;
  }
}

function ownData(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !types.isProxy(value)
    ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

function startupSdkCode(error: unknown): string | undefined {
  // The lifetime and supervisor each wrap their startup failure in the first slot of a cleanup aggregate.
  for (let depth = 0; depth <= 2 && !types.isProxy(error); depth++) {
    if (error instanceof MxcLaunchRejectedError) {
      const code = ownData(ownData(error, "launch"), "code");
      return typeof code === "string" && MXC_SDK_ERROR_CODES.has(code) ? code : undefined;
    }
    if (!(error instanceof MxcProcessCleanupError)) return undefined;
    const cause = ownData(error, "cause");
    if (types.isProxy(cause) || !(cause instanceof AggregateError)) return undefined;
    const errors = ownData(cause, "errors");
    if (types.isProxy(errors) || !Array.isArray(errors)) return undefined;
    error = ownData(errors, "0");
  }
  return undefined;
}

interface StartupDiagnostic {
  readonly phase: "admission" | "launch-pending" | "launched" | "bytes-seen";
  readonly admissionMs: number;
  readonly launchMs: number | null;
  readonly workerReadyWaitMs: number | null;
  readonly holderState: "alive" | "exited" | "not-created" | "unknown";
  readonly exitCode?: number;
  readonly stdoutBytes: number;
  readonly completeFrames: number;
  readonly stderrTail: string;
}

function warnStartupFailure(stage: StartupStage, error: BrowserCodeSandboxProcessError, diagnostic?: StartupDiagnostic): void {
  const cause: unknown = error.code === "sandbox-protocol" ? undefined : error.cause;
  const causeCode = ownData(cause, "code");
  const errorName = ownData(cause, "name");
  const typedCode = typeof errorName === "string" ? MXC_STARTUP_ERROR_CODES.get(errorName) : undefined;
  const sdkCode = startupSdkCode(cause);
  const errno = typeof causeCode === "string" && KNOWN_ERRNOS.has(causeCode) ? causeCode : undefined;
  const win32Status = stage === "holder-launch" && diagnostic && causeCode === "bootstrap-refused"
    ? ownData(cause, "win32Status")
    : undefined;
  log.warn({
    stage,
    code: KNOWN_STARTUP_CODES.has(error.code) ? error.code : "sandbox-unavailable",
    reason: "failed",
    ...(typedCode === undefined ? {} : { errorName, typedCode }),
    ...(sdkCode === undefined ? {} : { sdkCode }),
    ...(errno === undefined ? {} : { errno }),
    ...(isMxcBootstrapWin32Status(win32Status) ? { win32Status } : {}),
    ...diagnostic,
  });
}

function warnCleanupFailure(reason: "deadline" | "release-rejected"): void {
  log.warn({ stage: "cleanup", code: "sandbox-cleanup-unverified", reason });
}

function resolveWindowsPhysicalReadRoots(command: string, entryPath: string, appRoot: string): string[] {
  try {
    // The archive-aware entry check already passed. Native grants need a physical filesystem row.
    const physicalFs = require("original-fs") as typeof import("node:fs");
    const installDir = dirname(physicalFs.realpathSync.native(command));
    const withinProject = relative(appRoot, entryPath);
    if (basename(appRoot).toLowerCase() === "app.asar" && withinProject !== ""
      && !isAbsolute(withinProject) && withinProject !== ".." && !withinProject.startsWith(`..${sep}`)
      && physicalFs.lstatSync(appRoot, { throwIfNoEntry: false })?.isFile()) {
      return [installDir, appRoot];
    }
    const entryDir = dirname(entryPath);
    if (physicalFs.statSync(entryDir, { throwIfNoEntry: false })?.isDirectory()) return [...new Set([installDir, entryDir])];
  } catch (cause) {
    throw new BrowserCodeSandboxProcessError("sandbox-entry-boundary-invalid", "Code sandbox entry has no physical grant boundary", { cause });
  }
  throw new BrowserCodeSandboxProcessError("sandbox-entry-boundary-invalid", "Code sandbox entry has no physical grant boundary");
}

export interface RunCodeOptions extends CodeSandboxApi {
  readonly code: string;
  readonly signal?: AbortSignal;
  readonly startupTimeoutMs?: number;
  readonly executionBudgetMs?: number;
  /**
   * The conversation session this run belongs to. Its first run that reaches a ready child starts one standby child
   * for the session, and its next run starts in that standby instead of launching one. A standby runs one script, like
   * any child, and is never shared between sessions. Without a key the run starts and ends its own child only.
   */
  readonly standbyKey?: string;
  /** Called once the child is running, with how it is confined; `none` must be disclosed to the model and the user. */
  readonly onConfinement?: (confinement: BrowserCodeConfinement) => void;
  readonly dispatch: (
    method: CodeSandboxMethod,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ readonly ok: true; readonly result: BrowserCodeCallPayload } | { readonly ok: false; readonly error: string; readonly hostRefused?: true }>;
}

export interface RunCodeOutcome {
  readonly value: unknown;
  readonly logs: string[];
  readonly calls: number;
  readonly confinement: BrowserCodeConfinement;
}

/** Narrow Node --permission --allow-fs-read strictly to the child bundle directory (and enclosing .asar when packaged). */
export function resolveCodeSandboxReadRoots(entryPath: string): string[] {
  const roots = [dirname(entryPath)];
  const parts = entryPath.split(/[\\/]/u);
  const asarIdx = parts.findIndex((segment) => segment.toLowerCase().endsWith(".asar"));
  if (asarIdx >= 0) {
    const asarRoot = parts.slice(0, asarIdx + 1).join(sep);
    if (asarRoot) roots.push(asarRoot);
  }
  return [...new Set(roots)];
}

/** POSIX OS offline holders grant the runtime Contents/folder, bundle directory, and (for unpacked checkouts) only its nearest package.json scope file. */
export function resolveCodeSandboxPosixReadRoots(
  command: string,
  entryPath: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const roots = [posixExecutableReadRoot(command, platform), ...resolveCodeSandboxReadRoots(entryPath)];
  const entryDir = posix.normalize(dirname(entryPath));
  const inAsar = entryDir.split(/[\\/]/u).some((segment) => segment.toLowerCase().endsWith(".asar"));
  if (!inAsar) {
    const home = posix.resolve(homedir());
    for (let depth = 0, dir = entryDir; depth < 6 && dir !== "/" && dir !== home; depth += 1, dir = posix.dirname(dir)) {
      const manifest = posix.join(dir, "package.json");
      if (statSync(manifest, { throwIfNoEntry: false })?.isFile() === true) {
        roots.push(manifest);
        break;
      }
    }
  }
  return [...new Set(roots)];
}

export function buildCodeSandboxNodeArgs(entryPath: string): string[] {
  return [
    "--disallow-code-generation-from-strings",
    `--max-old-space-size=${CODE_SANDBOX_LIMITS.maxOldSpaceMb}`,
    "--permission",
    ...resolveCodeSandboxReadRoots(entryPath).map((root) => `--allow-fs-read=${root}`),
    entryPath,
  ];
}

export function buildWindowsCodeSandboxHolderRequest(command: string, entryPath: string, appRoot: string): MxcBundledHolderInput {
  // A development build's container runs the staged entry from the holder image's staged copy and reads nothing else.
  const containerEntry = mxcHolderAppEntry(entryPath);
  // The Node read allowlist excludes System32. HostApi workers and plugin children also omit its MXC grant.
  const physicalReadRoots = resolveWindowsPhysicalReadRoots(mxcHolderWorkloadCommand(command), containerEntry, appRoot);
  return {
    label: HOLDER_LABEL,
    replacementScope: HOLDER_LABEL,
    command,
    args: buildCodeSandboxNodeArgs(containerEntry),
    // The bundled holder uses its issued staging HOME as cwd.
    baseEnv: buildSafeChildEnv({ ELECTRON_RUN_AS_NODE: "1" }),
    holderEnv: {},
    allowRead: physicalReadRoots,
    ownedReadRoots: physicalReadRoots,
    allowWrite: [],
    egressOwner: { kind: "worker", role: "worker", pluginId: undefined, instanceId: "browser-code", network: "offline" },
    workerTransport: "stdio-control-v1",
  };
}

const STDERR_TAIL_BYTES = 1024;

function collectBoundedStderr(stream: Readable): () => string {
  const tail = Buffer.alloc(STDERR_TAIL_BYTES);
  let bytes = 0;
  stream.on("data", (chunk: Buffer) => {
    const incoming = chunk.subarray(-tail.length);
    const keep = Math.min(bytes, tail.length - incoming.length);
    tail.copyWithin(0, bytes - keep, bytes);
    incoming.copy(tail, keep);
    bytes = keep + incoming.length;
  });
  return () => tail.toString("utf8", 0, bytes);
}

function redactStartupStderr(raw: string): string {
  // Loader errors may echo private startup inputs. Keep only recognized diagnostic
  // words and codes from the captured tail, even if a path or credential was cut.
  const clean = scrubDiagnosticSecrets(stripVTControlCharacters(raw).replace(/[\p{Cc}\p{Cf}]/gu, " "));
  const evidence = clean.match(/\b(?:[A-Z][A-Z0-9_]+|Cannot find (?:module|package)|Access is denied|Permission denied|SyntaxError|TypeError|bad option)\b/gu);
  return evidence?.filter(token => /[a-z]/u.test(token) || KNOWN_ERRNOS.has(token)).join(" ").slice(0, STDERR_TAIL_BYTES)
    || (raw ? "[redacted]" : "");
}

function formatExitStderr(stderr: string): string {
  const raw = stderr.replace(/\[[^\]]*:ERROR:electron\/shell\/common\/mac\/codesign_util[^\n]*\n?/gu, "");
  let clean = raw.replace(/\s+/gu, " ").trim();
  const errIdx = clean.search(/Error(?:\s+\[ERR_[^\]]+\])?:/u);
  clean = errIdx >= 0 ? clean.slice(errIdx, errIdx + 170) : clean.slice(0, 170);
  const home = homedir();
  for (const prefix of [mainDir, home]) {
    if (prefix && prefix.length > 1) clean = clean.replaceAll(prefix, "<host>");
  }
  return clean;
}

interface SpawnedCodeSandboxChild {
  readonly confinement: BrowserCodeConfinement;
  readonly stdin: Writable;
  readonly stdout: Readable;
  release(): Promise<void>;
  onClose(listener: (detail: () => string, error?: unknown, exitCode?: number) => void): void;
}

// On success, verify cleanup before returning the result. The lifetime registry
// retains ownership if the stop deadline passes or the holder rejects release.
async function verifyRelease(holder: { release(): Promise<void> }, deadline = new Error("Holder stop deadline exceeded")): Promise<void> {
  try {
    await raceWithTimeout(holder.release(), containerHolderStopMs(), () => deadline);
  } catch (error) {
    throw new BrowserCodeSandboxProcessError("sandbox-cleanup-unverified", "code sandbox unavailable: holder cleanup is unverified", { cause: error });
  }
}

// Refusals and cancellation must stay immediate and retain their original error.
function releaseAfterFailure(child: SpawnedCodeSandboxChild): void {
  void child.release().catch(() => warnCleanupFailure("release-rejected"));
}

function adaptOfflineHolder(
  confinement: BrowserCodeConfinement,
  holder: {
    readonly process: {
      readonly stdin: Writable;
      readonly stdout: Readable;
      readonly stderr: Readable;
      readonly completion: Promise<{ readonly exitCode: number }>;
    };
    release(): Promise<void>;
  },
  readStderr = collectBoundedStderr(holder.process.stderr),
): SpawnedCodeSandboxChild {
  const exitDetail = (status: string) => {
    const stderr = formatExitStderr(readStderr());
    return stderr ? `${status} stderr=${stderr}` : status;
  };
  return {
    confinement,
    stdin: holder.process.stdin,
    stdout: holder.process.stdout,
    release: () => holder.release(),
    onClose: (listener) => {
      void holder.process.completion.then(
        ({ exitCode }) => listener(() => exitDetail(`exit=${exitCode}`), undefined, exitCode),
        (error: unknown) => listener(() => exitDetail(`err=${errorMessage(error)}`), error),
      );
    },
  };
}

async function spawnCodeSandboxChild(
  entryPath: string,
  signal: AbortSignal,
  windowsStartup: { launchPending(): void; onOwned(owned: WindowsStartupProcess): () => string },
  unavailable: BrowserCodeHolderUnavailableReason | undefined = browserCodeHolderUnavailableReason(),
): Promise<SpawnedCodeSandboxChild> {
  let isFile: boolean;
  try {
    isFile = statSync(entryPath).isFile();
  } catch (error) {
    throw new BrowserCodeSandboxProcessError("sandbox-entry-missing", "The code sandbox child entry is missing", { cause: error });
  }
  if (!isFile) {
    throw new BrowserCodeSandboxProcessError("sandbox-entry-missing", "The code sandbox child entry is missing");
  }
  const nodeArgs = buildCodeSandboxNodeArgs(entryPath);
  const baseEnv = buildSafeChildEnv({ ELECTRON_RUN_AS_NODE: "1" });
  if (unavailable !== undefined) return spawnUnconfinedCodeChild(entryPath, nodeArgs, baseEnv, unavailable);

  if (process.platform === "win32") {
    const request = buildWindowsCodeSandboxHolderRequest(process.execPath, entryPath, projectRoot);
    assertMxcHolderReplacementScopeAvailable(HOLDER_LABEL);
    windowsStartup.launchPending();
    let readStderr: (() => string) | undefined;
    const holder = await spawnMxcBundledHolder({
      ...request,
      onWindowsProcessOwned: (owned) => {
        readStderr = windowsStartup.onOwned(owned);
      },
      signal,
    });
    if (holder.confinement !== "windows-mxc") {
      await verifyRelease(holder);
      throw new BrowserCodeSandboxProcessError("sandbox-confinement-mismatch", "Browser code sandbox holder is not a Windows MXC container");
    }
    return adaptOfflineHolder("windows-mxc", holder, readStderr);
  }

  if (process.platform === "darwin") {
    const holder = await spawnSeatbeltOfflineHolder({
      label: HOLDER_LABEL,
      command: process.execPath,
      args: nodeArgs,
      baseEnv,
      readRoots: resolveCodeSandboxPosixReadRoots(process.execPath, entryPath),
      signal,
    });
    return adaptOfflineHolder("macos-seatbelt", holder);
  }

  if (process.platform === "linux") {
    const holder = await spawnLinuxOfflineHolder({
      label: HOLDER_LABEL,
      command: process.execPath,
      args: nodeArgs,
      baseEnv,
      readRoots: resolveCodeSandboxPosixReadRoots(process.execPath, entryPath),
      signal,
    });
    return adaptOfflineHolder("linux-container", holder);
  }

  throw new BrowserCodeSandboxProcessError("sandbox-unavailable", "code sandbox unavailable");
}

/**
 * Without an admissible offline holder, the interpreter still runs outside main: a plain child of the same runtime with
 * the same Node permission flags (reads only its bundle, no code generation from strings) and the safe child environment,
 * but no OS confinement. The run reports `none` so the result, transcript and log disclose it. Each call it makes still goes
 * through the standalone permission pipeline.
 */
function spawnUnconfinedCodeChild(
  entryPath: string,
  nodeArgs: readonly string[],
  baseEnv: NodeJS.ProcessEnv,
  reason: BrowserCodeHolderUnavailableReason,
): SpawnedCodeSandboxChild {
  log.warn({ stage: "holder-admission", code: "sandbox-unconfined", reason });
  const child = spawnManaged(process.execPath, nodeArgs, {
    cwd: dirname(entryPath),
    env: baseEnv,
    stdio: ["pipe", "pipe", "pipe"],
  }, { label: HOLDER_LABEL });
  const { stdin, stdout, stderr } = child;
  if (!stdin || !stdout || !stderr) {
    void forceKillManagedChildProcess(child, "browser-code-release");
    throw new BrowserCodeSandboxProcessError("sandbox-unavailable", "the unconfined browser code child started without its stdio pipes");
  }
  const readStderr = collectBoundedStderr(stderr);
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("close", () => resolve());
  });
  const exitDetail = (status: string) => {
    const stderr = formatExitStderr(readStderr());
    return stderr ? `${status} stderr=${stderr}` : status;
  };
  return {
    confinement: "none",
    stdin,
    stdout,
    release: async () => {
      if (child.exitCode === null && child.signalCode === null) await forceKillManagedChildProcess(child, "browser-code-release");
      await exited;
    },
    onClose: (listener) => {
      child.once("error", (error) => listener(() => exitDetail(`err=${errorMessage(error)}`), error));
      child.once("close", (exitCode, signalCode) => listener(() => exitDetail(`exit=${exitCode ?? signalCode}`), undefined, exitCode ?? undefined));
    },
  };
}

/**
 * Windows keeps one browser code holder at a time (its MXC replacement scope), so a held standby there would block every
 * other session's run. Standbys start only where holders are independent.
 */
export function armsBrowserCodeStandby(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}

interface BrowserCodeStandbyLaunch {
  /**
   * Passes the child to a run when it was admitted under the decision the run makes now and is alive once launched; a
   * launch still in progress is awaited.
   */
  handOff(admission: () => BrowserCodeHolderUnavailableReason | undefined): Promise<SpawnedCodeSandboxChild | undefined>;
}

const standbyLaunches = new WeakMap<BrowserCodeStandbyEntry, BrowserCodeStandbyLaunch>();
let standbyStatusWatched = false;
const NO_WINDOWS_STARTUP = { launchPending: () => {}, onOwned: () => () => "" };

/**
 * Starts the session's standby child: the same launch, flags, confinement and disclosure as a run's own child, only
 * earlier. It is released on the session's end, any sandbox status change, its idle bound, its own exit, or a hand-off
 * check that fails.
 */
function armStandby(run: BrowserCodeStandbyRun, entryPath: string): void {
  const key = run.key;
  if (!armsBrowserCodeStandby() || !browserCodeStandbyRunMayArm(run) || hasBrowserCodeStandby(key)) return;
  // A capability change can change which route a fresh child takes, so no standby outlives one.
  if (!standbyStatusWatched) {
    standbyStatusWatched = true;
    onSandboxStatusChanged(() => releaseBrowserCodeStandbys(() => true));
  }
  const admission = browserCodeHolderUnavailableReason();
  const abort = new AbortController();
  let child: SpawnedCodeSandboxChild | undefined;
  let exited = false;
  let released = false;
  let handedOff = false;
  const entry: BrowserCodeStandbyEntry = {
    release: () => {
      if (released || handedOff) return;
      released = true;
      clearTimeout(idle);
      abort.abort();
      if (child) releaseAfterFailure(child);
    },
  };
  const idle = setTimeout(() => {
    dropBrowserCodeStandby(key, entry);
    entry.release();
  }, TOOL_TIMEOUT_POLICY.browserCodeStandbyIdleMs);
  idle.unref?.();
  const launched = spawnCodeSandboxChild(entryPath, abort.signal, NO_WINDOWS_STARTUP, admission).then((started) => {
    if (released) {
      releaseAfterFailure(started);
      return;
    }
    child = started;
    started.onClose(() => {
      exited = true;
      dropBrowserCodeStandby(key, entry);
      entry.release();
    });
  }, (error: unknown) => {
    dropBrowserCodeStandby(key, entry);
    if (released) return;
    entry.release();
    warnStartupFailure("standby", error instanceof BrowserCodeSandboxProcessError
      ? error
      : new BrowserCodeSandboxProcessError("sandbox-unavailable", "code sandbox unavailable", { cause: error }));
  });
  standbyLaunches.set(entry, {
    handOff: async (current) => {
      if (released || current() !== admission) return undefined;
      // Taken out of the pool: nothing else releases it while its launch finishes, so stop the idle clock now.
      clearTimeout(idle);
      await launched;
      // The decision is checked again: a status change while the launch finished no longer reaches this standby.
      if (released || exited || !child || current() !== admission) return undefined;
      handedOff = true;
      return child;
    },
  });
  putBrowserCodeStandby(key, entry);
}

/**
 * The session's standby, taken out of the pool, when one exists: the run then awaits whether it can serve. Without one
 * the run launches its own child at once, exactly as with no standbys.
 */
function takeStandby(key: string | undefined): Promise<SpawnedCodeSandboxChild | undefined> | undefined {
  if (key === undefined || !armsBrowserCodeStandby()) return undefined;
  const entry = takeBrowserCodeStandby(key);
  if (!entry) return undefined;
  const launch = standbyLaunches.get(entry);
  if (!launch) throw new Error("A browser code standby has no launch record");
  // A standby that cannot serve is released, and the run launches its own child as it would with no standby.
  return launch.handOff(() => browserCodeHolderUnavailableReason()).then((child) => {
    if (!child) entry.release();
    return child;
  });
}

/** Execute code in a separate child process (OS-confined when a holder is admissible) bridged by a narrow {method, args} IPC channel. */
export async function runCodeInChild(options: RunCodeOptions): Promise<RunCodeOutcome> {
  if (typeof options.code !== "string" || options.code.trim().length === 0 || options.code.length > CODE_SANDBOX_LIMITS.maxCodeChars) {
    throw new BrowserCodeSandboxProcessError("sandbox-invalid-code", `Code must be a non-empty string of at most ${CODE_SANDBOX_LIMITS.maxCodeChars} characters`);
  }
  if (!isCodeSandboxApi(options)) {
    throw new BrowserCodeSandboxProcessError("sandbox-protocol", "Invalid code sandbox API");
  }
  const { namespace } = options;
  const methods = [...options.methods];
  const startupTimeoutMs = options.startupTimeoutMs ?? TOOL_TIMEOUT_POLICY.browserCodeStartupMs;
  const executionBudgetMs = options.executionBudgetMs ?? TOOL_TIMEOUT_POLICY.browserCodeMaxMs;
  const entryPath = join(mainDir, CODE_SANDBOX_CHILD_FILE);

  const localAbort = new AbortController();
  const combinedSignal = options.signal ? AbortSignal.any([options.signal, localAbort.signal]) : localAbort.signal;
  // Browser calls get their own signal: a host refusal stops the child at once but never aborts a call already in
  // flight, whose press or navigation must settle; only the caller's signal or another failure aborts them.
  const callAbort = new AbortController();
  const callSignal = options.signal ? AbortSignal.any([options.signal, callAbort.signal]) : callAbort.signal;
  if (combinedSignal.aborted) throw new BrowserCodeSandboxProcessError("sandbox-aborted", "Browser code execution aborted");

  let child: SpawnedCodeSandboxChild | undefined;
  // Child messages stop at done, but the caller can still cancel during release.
  let settled = false;
  let ready = false;
  let startupInterruptionLogged = false;
  const windows = process.platform === "win32";
  const admissionStartedAt = performance.now();
  // Where a successful run spent host time, for the debug log: start to ready, the script, and the verified release.
  let readyAt: number | undefined;
  let standbyUsed = false;
  let launchStartedAt: number | undefined;
  let launchedAt: number | undefined;
  let stdoutBytes = 0;
  let completeFrames = 0;
  let startupProcess: WindowsStartupProcess | undefined;
  let readStartupStderr: (() => string) | undefined;
  let runSent = false;
  let calls = 0;
  let inFlightCalls = 0;
  let remainingBudgetMs = executionBudgetMs;
  let budgetResumedAt = 0;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;

  const stopChild = (): void => {
    localAbort.abort();
    callAbort.abort();
    if (child) releaseAfterFailure(child);
  };
  // A host refusal that waits for the calls still in flight before it ends the run.
  let refusal: Error | undefined;

  const standbyRun = options.standbyKey === undefined ? undefined : beginBrowserCodeStandbyRun(options.standbyKey);
  const run = new Promise<RunCodeOutcome>((resolve, reject) => {
    const detachAbort = (): void => options.signal?.removeEventListener("abort", onExternalAbort);
    const cleanupTimers = (): void => {
      if (startupTimer) { clearTimeout(startupTimer); startupTimer = undefined; }
      if (budgetTimer) { clearTimeout(budgetTimer); budgetTimer = undefined; }
    };
    const finish = (err: Error): void => {
      settled = true;
      cleanupTimers();
      detachAbort();
      stopChild();
      reject(err);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      // While a refusal waits for in-flight calls, any other failure is intentionally ignored: the refusal already ends the
      // run once they settle. Only the caller's own abort (options.signal, which also aborts them) ends it early.
      if (refusal) {
        if (options.signal?.aborted) finish(err);
        return;
      }
      finish(err);
    };
    // Stop the child now (no further call starts, the script cannot catch it) and end the run once in-flight calls settle.
    const refuse = (err: Error): void => {
      if (settled || refusal) return;
      refusal = err;
      cleanupTimers();
      localAbort.abort();
      if (child) releaseAfterFailure(child);
      if (inFlightCalls === 0) finish(err);
    };
    const snapshotStartup = (exitCode?: number): StartupDiagnostic => {
      const now = performance.now();
      const status = startupProcess?.workerStatus;
      const knownExit = exitCode ?? (status?.state === "exited" ? status.exitCode : undefined);
      return {
        phase: stdoutBytes > 0 ? "bytes-seen" : launchedAt !== undefined ? "launched"
          : launchStartedAt !== undefined ? "launch-pending" : "admission",
        admissionMs: Math.round((launchStartedAt ?? now) - admissionStartedAt),
        launchMs: launchStartedAt === undefined ? null : Math.round((launchedAt ?? now) - launchStartedAt),
        workerReadyWaitMs: launchedAt === undefined ? null : Math.round(now - launchedAt),
        holderState: knownExit !== undefined ? "exited" : status?.state ?? (child ? "unknown" : "not-created"),
        ...(knownExit === undefined ? {} : { exitCode: knownExit }),
        stdoutBytes,
        completeFrames,
        stderrTail: redactStartupStderr(readStartupStderr?.() ?? ""),
      };
    };
    const failStartup = (stage: StartupStage, error: BrowserCodeSandboxProcessError, exitCode?: number): void => {
      if (stage === "launch-timeout" || stage === "ready-timeout" || stage === "cancelled") startupInterruptionLogged = true;
      const hasDiagnostic = windows && (stage === "launch-timeout" || stage === "ready-timeout" || stage === "cancelled"
        || stage === "worker-ready" || (stage === "holder-launch" && startupProcess !== undefined));
      warnStartupFailure(stage, error, hasDiagnostic ? snapshotStartup(exitCode) : undefined);
      fail(error);
    };
    const failProtocol = (message: string, cause?: unknown): void => {
      const error = new BrowserCodeSandboxProcessError("sandbox-protocol", message, { cause });
      if (ready) fail(error);
      else failStartup("worker-ready", error);
    };
    const succeed = (completed: SpawnedCodeSandboxChild, outcome: RunCodeOutcome): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const deadline = new Error("Holder stop deadline exceeded");
      const doneAt = performance.now();
      void verifyRelease(completed, deadline).then(() => {
        log.debug({
          stage: "run", confinement: outcome.confinement, standby: standbyUsed, calls: outcome.calls,
          readyMs: Math.round((readyAt ?? doneAt) - admissionStartedAt),
          scriptMs: Math.round(doneAt - (readyAt ?? doneAt)),
          releaseMs: Math.round(performance.now() - doneAt),
        });
        resolve(outcome);
      }, error => {
        warnCleanupFailure(error.cause === deadline ? "deadline" : "release-rejected");
        reject(error);
      }).finally(detachAbort);
    };
    const pauseBudget = (): void => {
      if (budgetTimer) {
        clearTimeout(budgetTimer);
        budgetTimer = undefined;
        remainingBudgetMs = Math.max(0, remainingBudgetMs - (Date.now() - budgetResumedAt));
      }
    };
    const resumeBudget = (): void => {
      if (settled || inFlightCalls > 0 || budgetTimer) return;
      if (remainingBudgetMs <= 0) {
        fail(new BrowserCodeSandboxProcessError("sandbox-timeout", `Browser code execution exceeded ${executionBudgetMs}ms budget`));
        return;
      }
      budgetResumedAt = Date.now();
      budgetTimer = setTimeout(() => {
        fail(new BrowserCodeSandboxProcessError("sandbox-timeout", `Browser code execution exceeded ${executionBudgetMs}ms budget`));
      }, remainingBudgetMs);
    };
    const sendToChild = (msg: CodeSandboxHostMessage): void => {
      if (settled || combinedSignal.aborted || !child) return;
      let frame: Buffer;
      try {
        frame = encodeCodeSandboxFrame(msg);
      } catch (err) {
        fail(new BrowserCodeSandboxProcessError("sandbox-protocol", err instanceof Error ? err.message : "Failed to encode sandbox frame"));
        return;
      }
      child.stdin.write(frame, (err) => {
        if (err && !settled) fail(new BrowserCodeSandboxProcessError("sandbox-pipe-closed", "Code sandbox child pipe closed"));
      });
    };
    const onExternalAbort = (): void => {
      const error = new BrowserCodeSandboxProcessError("sandbox-aborted", "Browser code execution was cancelled");
      // After done, cleanup already owns the holder. Cancel only the pending result.
      if (settled) reject(error);
      else if (ready) fail(error);
      else failStartup("cancelled", error);
    };

    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const startReadyTimer = (): void => {
      startupTimer = setTimeout(() => {
        failStartup("ready-timeout", new BrowserCodeSandboxProcessError("sandbox-startup-timeout", "Code sandbox worker did not become ready in time"));
      }, startupTimeoutMs);
    };
    if (windows) {
      startupTimer = setTimeout(() => {
        failStartup("launch-timeout", new BrowserCodeSandboxProcessError("sandbox-startup-timeout", "Code sandbox holder launch timed out"));
      }, TOOL_TIMEOUT_POLICY.browserCodeMxcLaunchMs);
    } else startReadyTimer();

    const handleChildMessage = (raw: unknown): void => {
      if (settled || combinedSignal.aborted || !child) return;
      if (!isRecord(raw) || typeof raw.type !== "string") {
        failProtocol("Invalid code sandbox message");
        return;
      }
      if (raw.type === "ready") {
        if (ready || !hasOnlyKeys(raw, ["type"])) {
          failProtocol("Unexpected ready message");
          return;
        }
        ready = true;
        readyAt = performance.now();
        if (startupTimer) { clearTimeout(startupTimer); startupTimer = undefined; }
        // This session's next run can start in a child launched while this script runs.
        // Not for a run already stopping, nor once its session ended or the app is quitting.
        if (standbyRun !== undefined && !combinedSignal.aborted) armStandby(standbyRun, entryPath);
        runSent = true;
        resumeBudget();
        sendToChild({ type: "run", namespace, methods, code: options.code });
        return;
      }
      if (!ready || !runSent) {
        failProtocol("Message received before worker ready");
        return;
      }
      if (raw.type === "done") {
        if (!hasOnlyKeys(raw, ["type", "value", "logs"]) || !Array.isArray(raw.logs) || raw.logs.some((line) => typeof line !== "string")) {
          fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Invalid done payload"));
          return;
        }
        if (inFlightCalls > 0) {
          fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Execution ended with pending browser calls"));
          return;
        }
        succeed(child, { value: raw.value, logs: raw.logs as string[], calls, confinement: child.confinement });
        return;
      }
      if (raw.type === "error") {
        if (!hasOnlyKeys(raw, ["type", "message", "code"]) || typeof raw.message !== "string") {
          fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Invalid error payload"));
          return;
        }
        if (raw.code === "host-refused") {
          refuse(new BrowserCodeHostRefusalError(raw.message));
        } else {
          fail(new BrowserCodeSandboxProcessError(typeof raw.code === "string" ? raw.code : "sandbox-runtime-error", raw.message));
        }
        return;
      }
      if (raw.type === "call") {
        if (!hasOnlyKeys(raw, ["type", "id", "method", "args"]) || typeof raw.id !== "number" || !Number.isSafeInteger(raw.id)
          || !isCodeSandboxMethod(methods, raw.method) || !isRecord(raw.args)) {
          fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Invalid browser call request from sandbox"));
          return;
        }
        if (++calls > CODE_SANDBOX_LIMITS.maxBrowserCalls) {
          fail(new BrowserCodeSandboxProcessError("sandbox-limit", `Exceeded ${CODE_SANDBOX_LIMITS.maxBrowserCalls} browser calls per execution`));
          return;
        }
        const callId = raw.id;
        const method = raw.method;
        const args = raw.args;
        if (inFlightCalls === 0) pauseBudget();
        inFlightCalls++;
        void options.dispatch(method, args, callSignal).then(
          (res) => {
            inFlightCalls--;
            if (settled) return;
            if (refusal) {
              if (inFlightCalls === 0) finish(refusal);
              return;
            }
            if (!res.ok && res.hostRefused) {
              // Immediately kill the confined child without returning control to script catch blocks.
              refuse(new BrowserCodeHostRefusalError(res.error));
              return;
            }
            resumeBudget();
            if (res.ok) sendToChild({ type: "call-result", id: callId, ok: true, result: res.result });
            else sendToChild({ type: "call-result", id: callId, ok: false, error: res.error });
          },
          (err: unknown) => {
            inFlightCalls--;
            if (settled) return;
            if (refusal) {
              if (inFlightCalls === 0) finish(refusal);
              return;
            }
            fail(err instanceof Error ? err : new BrowserCodeSandboxProcessError("sandbox-dispatch-failed", String(err)));
          },
        );
        return;
      }
      fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Unknown message type from sandbox"));
    };

    // A late holder is released without connecting its command pipe or sending code.
    let startupStage: StartupStage = "holder-launch";
    const launchOwnChild = () => spawnCodeSandboxChild(entryPath, combinedSignal, {
      launchPending: () => { launchStartedAt = performance.now(); },
      onOwned: (owned) => {
        startupProcess = owned;
        readStartupStderr = collectBoundedStderr(owned.stderr);
        return readStartupStderr;
      },
    });
    const standby = takeStandby(options.standbyKey);
    const launch = standby === undefined ? launchOwnChild() : standby.then((child) => {
      standbyUsed = child !== undefined;
      return child ?? launchOwnChild();
    });
    void launch.then(started => {
      if (settled || combinedSignal.aborted) { releaseAfterFailure(started); return; }
      child = started;
      options.onConfinement?.(started.confinement);
      startupStage = "pipe-setup";
      if (windows) {
        launchedAt = performance.now();
        clearTimeout(startupTimer);
        startReadyTimer();
      }
      const parseStream = decodeCodeSandboxFrames((message) => {
        if (windows && !ready) completeFrames += 1;
        handleChildMessage(message);
      });
      started.stdin.on("error", cause => {
        if (settled) return;
        const error = new BrowserCodeSandboxProcessError("sandbox-pipe-closed", "Code sandbox child pipe error", { cause });
        if (ready) fail(error);
        else failStartup("worker-ready", error);
      });
      started.onClose((detail, cause, exitCode) => {
        if (settled) return;
        if (ready) fail(new BrowserCodeSandboxProcessError("sandbox-exited", `Code sandbox worker exited before completing (${detail()})`));
        else failStartup("worker-ready", new BrowserCodeSandboxProcessError("sandbox-exited", "Code sandbox worker exited before becoming ready", { cause }), exitCode);
      });
      started.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        if (windows && !ready) stdoutBytes += chunk.length;
        try { parseStream(chunk); } catch (err) {
          if (ready) fail(err instanceof Error ? err : new BrowserCodeSandboxProcessError("sandbox-protocol", "Malformed sandbox frame"));
          else failProtocol("Malformed sandbox frame", err);
        }
      });
    }).catch((error: unknown) => {
      if (startupStage === "holder-launch" && startupInterruptionLogged && combinedSignal.aborted
        && (startupProcess !== undefined || error === combinedSignal.reason)) return;
      if (error instanceof BrowserCodeSandboxProcessError) {
        if (error.code === "sandbox-entry-missing" || error.code === "sandbox-entry-boundary-invalid") startupStage = "entry-check";
        else if (error.code === "sandbox-unavailable") startupStage = "holder-admission";
        failStartup(startupStage, error);
      } else {
        failStartup(startupStage, new BrowserCodeSandboxProcessError("sandbox-unavailable", "code sandbox unavailable", { cause: error }));
      }
    });
  });
  if (standbyRun === undefined) return run;
  return run.finally(() => finishBrowserCodeStandbyRun(standbyRun));
}
