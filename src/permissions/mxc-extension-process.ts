import { createRequire } from "node:module";
import type * as Ffi from "koffi";
import { assertMxcInstallAcl, findMachineInstallRoot } from "./mxc-install-acl.js";
import { resolveMxcHolderBootstrap, resolveMxcNativeResources } from "./mxc-holder-bootstrap.js";
import { getMxcDevHolderHost, MXC_DEV_HOLDER_HOME_ENV, mxcHolderExecutable } from "./mxc-holder-host.js";
import { randomBytes } from "node:crypto";
import { PassThrough, Writable, type Duplex } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { join, win32 as winPath } from "node:path";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { hostExecutable, getHostResources } from "../main/host-resources.js";
import { spawnManaged } from "../main/managed-child-processes.js";
import { buildSafeChildEnv } from "../tools/safe-env.js";
import { mxcStagingParent, requireMxcContainerStartRoot } from "./mxc-runtime-root.js";
import { requireExtensionRuntimeRoot } from "./windows-extension-start-integrity.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { observeWindowsBackend, reportWindowsBackendLoss } from "./windows-confinement-evidence.js";
import { assertMxcExtensionRequest, requireMxcHolderRequest } from "./mxc-extension-request.js";
import { assertMxcNoWritableDenyAncestorExposure } from "./mxc-ranked-holder-filesystem.js";
import { MxcExtensionChannel } from "./mxc-extension-channel.js";
import { assertMxcSupervisorRuntimeSupported, isMxcSupervisorLoaderOverride } from "./mxc-supervisor-transport.js";
import { assertMxcStartFrameEncodable, MXC_STREAM_CHUNK_BYTES, type MxcExtensionStartRecord, type MxcWorkerImagePin } from "./mxc-extension-protocol.js";
import { MxcIntegrityError, verifyMxcSdk, verifyMxcSupervisorRuntime } from "../../scripts/lib/mxc-sdk-integrity.mjs";
import PINS from "./mxc-launcher-pins.json" with { type: "json" };
import { DependencySealMismatchError, ManagedPythonUnverifiedError, MxcBootstrapRefusedError, MxcCapabilityUnavailableError, MxcImagePathUnverifiedError, MxcInstallAclWeakError, MxcLaunchRejectedError, MxcProcessCleanupError, MxcProcessContractError, WindowsExtensionDefinitionChangedError, MxcSupervisorLostError } from "./mxc-extension-errors.js";
import { assertMxcStartPathsMeasurable, createMxcStartAuthorization, type MxcStartAuthorization } from "./mxc-start-authorization.js";
import { commitUnderAdmission } from "../shared/admission-commit.js";
import type { createWindowsPinScope } from "../shared/windows-boot-path-facts.js";
import type { HeldWindowsDirectory } from "../shared/windows-path-facts.js";
import { stripExtendedPathPrefix } from "./sandbox-path-spelling.js";
import type { MxcHeldImageEntry } from "./mxc-supervisor-image-hold.js";
import { isMxcApprovedReadHoldRefusal, PluginDirectoryReadGrantError } from "./plugin-directory-read-grant-types.js";
import { killChild } from "../shared/process-signal.js";

interface ProcessResult { exitCode: number; timedOut: boolean }
export type MxcProcessLifecycleEvent = { type: "supervisor-started"; pid: number }
  | { type: "native-created"; id: number; processHandle: string; supervisorPid: number }
  | { type: "creating"; imageChain: readonly MxcHeldImageEntry[]; originalImageChain?: readonly MxcHeldImageEntry[] }
  | { type: "spawning" } | { type: "stopped"; spawnPendingAtCancellation: boolean };
type LifecycleObserver = (event: MxcProcessLifecycleEvent) => void;

function notifyLifecycle(observer: LifecycleObserver | undefined, event: MxcProcessLifecycleEvent): void {
  try { observer?.(event); } catch (cause) {
    if (cause instanceof ManagedPythonUnverifiedError) throw cause;
    throw new MxcProcessContractError("Extension lifecycle observer failed", { cause });
  }
}
type MxcWorkerStatus = { readonly state: "not-created" | "unknown" } | { readonly state: "exited"; readonly exitCode: number };

export interface OwnedMxcExtensionProcess {
  /** Latest authenticated workload evidence. An open supervisor channel does not prove worker liveness. */
  readonly workerStatus: MxcWorkerStatus;
  readonly id: number;
  readonly stdin: Writable;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly completion: Promise<ProcessResult>;
  readonly diagnostics: { nodeVersion: string; nativeModules: readonly string[]; nativeModuleCount: number; nativeModulesTruncated: boolean; ownerHandle: string };
  /** What this start's own ready frame carried; holder admission judges it. Absent until that frame arrives. */
  readonly startEvidence: MxcExtensionStartRecord | undefined;
  /** Binds every later stdin frame to the caller's admission, checked in the step that writes the frame. */
  fenceInput(admit: () => void): void;
  dispose(): Promise<void>;
  retryDisposal(): Promise<void>;
}

class SupervisedMxcProcess implements OwnedMxcExtensionProcess {
  id = 0;
  readonly stdout = new PassThrough({ highWaterMark: MXC_STREAM_CHUNK_BYTES });
  readonly stderr = new PassThrough({ highWaterMark: MXC_STREAM_CHUNK_BYTES });
  readonly stdin: Writable;
  readonly completion: Promise<ProcessResult>;
  readonly ready: Promise<void>;
  diagnostics = { nodeVersion: "", nativeModules: [] as string[], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "" };
  startEvidence: MxcExtensionStartRecord | undefined;
  private readonly channel: MxcExtensionChannel;
  private readonly liveness: Duplex;
  private readonly closed: Promise<void>;
  private result: ProcessResult | undefined;
  get workerStatus(): MxcWorkerStatus {
    if (this.result) return { state: "exited", exitCode: this.result.exitCode };
    return { state: this.creationStarted ? "unknown" : "not-created" };
  }
  private failure: Error | undefined;
  private lifecycleFailure: Error | undefined;
  private creationRequested = false;
  private creationStarted = false;
  private spawnInvoked = false;
  private nativeId = 0;
  private failureReceipt = false;
  private stopping = false;
  private stopped = false;
  private cleanup: Promise<void> | undefined;
  private retry: Promise<void> | undefined;
  private disposalTimedOut = false;
  private verification: Promise<void> | undefined;
  private closedAlready = false;
  private admitInput: (() => void) | undefined;
  // Taken before the supervisor starts measuring the backend, so its failure reaches only that evidence.
  private readonly backendObservations = { common: observeWindowsBackend("container"), extension: observeWindowsBackend("container", "extension") };
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private resolveCompletion!: (result: ProcessResult) => void;
  private rejectCompletion!: (error: Error) => void;

  constructor(private readonly child: ChildProcess, generation: string, key: Buffer, private readonly onLifecycle?: LifecycleObserver, private readonly beforeSpawn?: () => void,
    private readonly release?: SupervisorPreparation["release"], private readonly beforeReady?: () => void,
    private readonly recordDirectoryReadSupervisor?: SupervisorPreparation["recordDirectoryReadSupervisor"]) {
    if (!child.stdin || !child.stdout || !child.stderr || !child.stdio[3]) {
      killChild(child);
      throw new MxcProcessContractError("Supervisor requires private standard streams");
    }
    this.channel = new MxcExtensionChannel(child.stdout, child.stdin, generation, key, "host", "windows-extension");
    this.liveness = child.stdio[3] as Duplex;
    this.ready = new Promise<void>((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.completion = new Promise<ProcessResult>((resolve, reject) => { this.resolveCompletion = resolve; this.rejectCompletion = reject; });
    void this.ready.catch(() => {}); void this.completion.catch(() => {});
    this.stdin = new Writable({ highWaterMark: MXC_STREAM_CHUNK_BYTES,
      write: (chunk: Buffer, _encoding, callback) => {
        const send = async () => {
          if (this.stopping || !this.id || this.result) throw new MxcProcessContractError("Extension input is closed");
          for (let offset = 0; offset < chunk.length; offset += MXC_STREAM_CHUNK_BYTES) {
            await this.channel.send({ type: "stdin", data: chunk.subarray(offset, offset + MXC_STREAM_CHUNK_BYTES).toString("base64") }, this.admitInput);
          }
        };
        void send().then(() => callback(), (error: Error) => callback(error));
      },
      final: (callback) => {
        if (this.stopping || this.result) return callback();
        void this.channel.send({ type: "stdin-end" }, this.admitInput).then(() => callback(), (error: Error) => callback(error));
      },
    });
    const fail = (error: Error): void => this.fail(error);
    for (const stream of [this.stdin, this.stdout, this.stderr, child.stdin, child.stdout, child.stderr, this.liveness]) stream.on("error", fail);
    child.once("error", fail);
    // Raw supervisor diagnostics are bounded and never interpreted as frames.
    let diagnosticBytes = 0;
    child.stderr.on("data", (chunk: Buffer) => {
      diagnosticBytes += chunk.length;
      if (diagnosticBytes > MXC_STREAM_CHUNK_BYTES) this.fail(new MxcProcessContractError("Supervisor diagnostics exceed limit"));
    });
    const reading = this.read();
    void reading.catch(fail);
    this.closed = new Promise<void>((resolve) => child.once("close", (code, signal) => {
      this.closedAlready = true;
      this.liveness.destroy();
      void reading.catch(() => {}).then(() => {
        if (!this.failure && code === 0 && !signal && this.result && this.id) this.resolveCompletion(this.result);
        else if (!this.failure && code === 0 && !signal && this.stopped && this.stopping) {
          const error = new MxcProcessContractError("Extension start was cancelled");
          this.rejectReady(error); this.rejectCompletion(error);
        } else this.fail(this.failure ?? new MxcSupervisorLostError("Extension supervisor exited without verified termination"));
        this.stdout.end(); this.stderr.end(); this.stdin.destroy();
        resolve();
      });
    }));
    // The key is never placed in argv, environment, or the container request.
    this.liveness.write(key, (error) => { if (error) fail(error); });
  }

  async start(request: ContainerRequest, pin?: MxcWorkerImagePin): Promise<void> {
    await this.channel.send({ type: "start", request, ...pin });
  }

  private async read(): Promise<void> {
    for await (const frame of this.channel.frames()) {
      if (this.result || this.stopped || this.failureReceipt) throw new MxcProcessContractError("Supervisor sent data after termination");
      if (frame.type === "creating") {
        if (!frame.imageChain) throw new MxcProcessContractError("Missing supervisor image chain");
        if (this.creationRequested || this.id) throw new MxcProcessContractError("Duplicate supervisor creation receipt");
        this.creationRequested = true;
        this.observe({ type: "creating", imageChain: frame.imageChain,
          ...(frame.originalImageChain === undefined ? {} : { originalImageChain: frame.originalImageChain }) });
        if (this.stopping || this.failure) continue;
        try {
          if (this.recordDirectoryReadSupervisor) {
            if (this.child.pid === undefined) throw new MxcProcessContractError("Missing directory read supervisor PID");
            await this.recordDirectoryReadSupervisor(this.child.pid);
          }
          await this.channel.send({ type: "spawn-authorized", ...(this.release ? { releasePath: this.release.path, releaseDigest: this.release.digest } : {}) }, () => {
            if (this.stopping || this.failure) throw new MxcProcessContractError("Extension start was cancelled");
            try {
              const result: unknown = this.beforeSpawn?.();
              if (result !== undefined) {
                void Promise.resolve(result).catch(() => {});
                throw new MxcProcessContractError("Extension admission check must be synchronous");
              }
            } catch (cause) {
              if (cause instanceof WindowsExtensionDefinitionChangedError || cause instanceof ManagedPythonUnverifiedError
                || cause instanceof PluginDirectoryReadGrantError) throw cause;
              throw new MxcProcessContractError("Extension admission revalidation failed", { cause });
            }
            if (this.stopping || this.failure) throw new MxcProcessContractError("Extension start was cancelled");
            this.creationStarted = true;
          });
        } catch (error) {
          if (!this.stopping || this.creationStarted) this.fail(error as Error);
        }
      } else if (frame.type === "spawning") {
        if (!this.creationRequested || !this.creationStarted || this.spawnInvoked || this.id) throw new MxcProcessContractError("Unexpected supervisor spawning receipt");
        this.spawnInvoked = true;
        this.observe({ type: "spawning" });
      } else if (frame.type === "native-created") {
        if (!this.spawnInvoked || this.nativeId || this.id || this.child.pid === undefined) throw new MxcProcessContractError("Unexpected native process receipt");
        this.nativeId = frame.id;
        this.observe({ type: "native-created", id: frame.id, processHandle: frame.processHandle, supervisorPid: this.child.pid });
        await this.channel.send({ type: "native-observed", id: frame.id });
      } else if (frame.type === "ready") {
        if (!this.spawnInvoked) throw new MxcProcessContractError("Supervisor readiness preceded native invocation");
        if (frame.id !== this.nativeId) throw new MxcProcessContractError("Supervisor readiness lacks its native process receipt");
        if (this.id) throw new MxcProcessContractError("Duplicate supervisor readiness");
        this.id = frame.id;
        try { this.beforeReady?.(); } catch (error) {
          this.fail(error as Error);
          continue;
        }
        this.diagnostics = { nodeVersion: frame.nodeVersion, nativeModules: frame.nativeModules, nativeModuleCount: frame.nativeModuleCount, nativeModulesTruncated: frame.nativeModulesTruncated, ownerHandle: frame.ownerHandle };
        this.startEvidence = Object.freeze({ requestDigest: frame.requestDigest, evidence: Object.freeze({ ...frame.startEvidence }) });
        this.resolveReady();
      } else if (frame.type === "stdout" || frame.type === "stderr") {
        if (!this.id) throw new MxcProcessContractError("Supervisor output preceded readiness");
        await new Promise<void>((resolve, reject) => this[frame.type].write(Buffer.from(frame.data, "base64"),
          (error) => error ? reject(error) : resolve()));
      } else if (frame.type === "exit") {
        if (!this.id) throw new MxcProcessContractError("Supervisor exit preceded readiness");
        this.result = { exitCode: frame.exitCode, timedOut: frame.timedOut };
      } else if (frame.type === "stopped") {
        if (!this.stopping || this.id) throw new MxcProcessContractError("Unexpected supervisor stop receipt");
        this.stopped = true;
        this.observe({ type: "stopped", spawnPendingAtCancellation: frame.spawnPendingAtCancellation });
      } else if (frame.type === "error") {
        this.failureReceipt = true;
        if (frame.code === "image-path-unverified") throw new MxcImagePathUnverifiedError();
        if (frame.code === "install-acl-weak") throw new MxcInstallAclWeakError();
        if (frame.code === "dependency-seal-mismatch") throw new DependencySealMismatchError();
        if (frame.code === "managed-python-unverified") throw new ManagedPythonUnverifiedError();
        if (isMxcApprovedReadHoldRefusal(frame.code)) {
          throw new PluginDirectoryReadGrantError(frame.code);
        }
        if (frame.code === "bootstrap-refused") throw new MxcBootstrapRefusedError(frame.win32Status);
        if (frame.code !== "start-refused" && frame.code !== "launch-rejected" && frame.backendLoss) reportWindowsBackendLoss(this.backendObservations[frame.backendLoss]);
        if (frame.code === "launch-rejected") throw new MxcLaunchRejectedError(frame.message, frame.launch);
        if (frame.code === "cleanup-unverified") throw new MxcProcessCleanupError(frame.message);
        if (frame.code === "integrity") throw new MxcIntegrityError(frame.message);
        if (frame.code === "capability-unavailable") throw new MxcCapabilityUnavailableError(frame.message);
        if (frame.code === "supervisor-lost") throw new MxcSupervisorLostError(frame.message);
        throw new MxcProcessContractError(frame.message);
      } else throw new MxcProcessContractError("Unexpected supervisor event frame");
    }
  }

  get observerFailure(): Error | undefined { return this.lifecycleFailure; }

  fenceInput(admit: () => void): void { this.admitInput = admit; }

  private observe(event: MxcProcessLifecycleEvent): void {
    try { notifyLifecycle(this.onLifecycle, event); } catch (error) {
      this.lifecycleFailure ??= error as Error;
      this.fail(this.lifecycleFailure);
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error instanceof MxcProcessContractError || error instanceof MxcProcessCleanupError || error instanceof MxcSupervisorLostError
      || error instanceof MxcIntegrityError || error instanceof MxcCapabilityUnavailableError || error instanceof PluginDirectoryReadGrantError
      ? error : new MxcSupervisorLostError("Extension supervisor channel failed", { cause: error });
    this.rejectReady(this.failure); this.rejectCompletion(this.failure);
    void this.dispose().catch(() => {});
  }

  dispose(): Promise<void> {
    this.cleanup ??= this.stop();
    return this.cleanup;
  }

  retryDisposal(): Promise<void> {
    if (!this.disposalTimedOut) return this.dispose();
    this.retry ??= this.stop().finally(() => { this.retry = undefined; });
    return this.retry;
  }

  private async stop(): Promise<void> {
    const firstAttempt = this.verification === undefined;
    this.verification ??= this.beginStop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.verification,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (firstAttempt) {
              this.disposalTimedOut = true;
              this.liveness.destroy();
              killChild(this.child);
            }
            reject(this.failure instanceof MxcProcessCleanupError || (this.creationStarted && !this.result && !this.stopped && !this.failureReceipt)
              ? new MxcProcessCleanupError("Extension supervisor cleanup deadline exceeded")
              : new MxcSupervisorLostError("Extension supervisor shutdown deadline exceeded"));
          }, TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async beginStop(): Promise<void> {
    this.stopping = true;
    let gateFailure: unknown;
    try { this.release?.revoke(); } catch (error) { gateFailure = error; }
    // Readiness follows native-observed. EOF can then interrupt a control
    // reader blocked on native stdin without releasing an unobserved pin.
    if (this.id && !this.liveness.destroyed && !this.liveness.writableEnded) this.liveness.end();
    this.stdout.resume(); this.stderr.resume(); this.stdin.destroy();
    // Startup cancellation must retain owner liveness until native-observed;
    // EOF would let the supervisor close the process pin before duplication.
    // A failed stop send instead requests EOF teardown, without racing it with
    // an immediate supervisor kill.
    if (!this.closedAlready && !this.result && !this.stopped) {
      void this.channel.send({ type: "stop" }).catch(() => {
        if (!this.liveness.destroyed && !this.liveness.writableEnded) this.liveness.end();
      });
    }
    await this.closed;
    if (this.failure instanceof MxcProcessCleanupError) throw this.failure;
    if (this.creationStarted && !this.result && !this.stopped && !this.failureReceipt) {
      throw new MxcProcessCleanupError("Extension termination is unverified", { cause: this.failure });
    }
    if (gateFailure !== undefined) throw gateFailure;
  }
}

function workerImagePin(source?: MxcWorkerImagePin): MxcWorkerImagePin {
  return {
    ...(source?.sealedDependency === undefined ? {} : { sealedDependency: source.sealedDependency }),
    ...(source?.managedPythonImage === undefined ? {} : {
      managedPythonImage: source.managedPythonImage, managedPythonImageSha256: source.managedPythonImageSha256,
    }),
    ...(source?.pathRuntimeImage === undefined ? {} : { pathRuntimeImage: source.pathRuntimeImage }),
  };
}

interface SupervisorPreparation extends MxcWorkerImagePin {
  beforeSupervisor?: () => void;
  beforeReady?: () => void;
  release?: MxcStartAuthorization & { revoke(): void };
  watchRelease?: (revoke: () => void) => () => void;
  recordDirectoryReadSupervisor?: (pid: number) => Promise<void>;
}

async function spawnWith(request: ContainerRequest, nodeModules: string, entry: string,
  spawn: (entry: string, nodeModules: string, generation: string) => ChildProcess, signal?: AbortSignal, onLifecycle?: LifecycleObserver, beforeSpawn?: () => void, onOwned?: (owned: OwnedMxcExtensionProcess) => void,
  preparation?: SupervisorPreparation): Promise<OwnedMxcExtensionProcess> {
  assertMxcExtensionRequest(request);
  const assertPreparation = () => {
    if (signal?.aborted) throw new MxcProcessContractError("Extension start was cancelled");
    preparation?.beforeSupervisor?.();
  };
  const generation = randomBytes(32).toString("hex"), key = randomBytes(32);
  const child = commitUnderAdmission(assertPreparation, () => spawn(entry, nodeModules, generation));
  const owned = new SupervisedMxcProcess(child, generation, key, onLifecycle, beforeSpawn, preparation?.release, preparation?.beforeReady,
    preparation?.recordDirectoryReadSupervisor);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let startupAbort: (() => void) | undefined;
  const abort = (): void => { void owned.dispose().catch(() => {}); };
  const revoke = () => {
    try { preparation?.release?.revoke(); } catch { abort(); }
  };
  signal?.addEventListener("abort", abort, { once: true });
  signal?.addEventListener("abort", revoke, { once: true });
  let unwatch: (() => void) | undefined;
  void owned.completion.finally(() => signal?.removeEventListener("abort", abort)).catch(() => {});
  try {
    unwatch = preparation?.watchRelease?.(revoke);
    onOwned?.(owned);
    if (child.pid !== undefined) notifyLifecycle(onLifecycle, { type: "supervisor-started", pid: child.pid });
    if (signal?.aborted) throw new MxcProcessContractError("Extension start was cancelled");
    await Promise.race([
      owned.start(request, workerImagePin(preparation)).then(() => owned.ready),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new MxcSupervisorLostError("Extension supervisor startup deadline exceeded")), TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs);
        if (signal) {
          startupAbort = () => reject(new MxcProcessContractError("Extension start was cancelled"));
          signal.addEventListener("abort", startupAbort, { once: true });
          if (signal.aborted) startupAbort();
        }
      }),
    ]);
    if (signal?.aborted) throw new MxcProcessContractError("Extension start was cancelled");
    return owned;
  } catch (error) {
    signal?.removeEventListener("abort", abort);
    try { await owned.dispose(); } catch (cleanupError) {
      // The supervisor's refused creation stays itself only as the start's own failure, with no observer failure.
      if (cleanupError === error && error instanceof MxcLaunchRejectedError && !owned.observerFailure) throw error;
      if (cleanupError instanceof MxcProcessCleanupError) {
        throw new MxcProcessCleanupError("Extension startup cleanup is unverified", { cause: new AggregateError([error, cleanupError]) });
      }
      throw owned.observerFailure ?? error;
    }
    throw owned.observerFailure ?? error;
  } finally {
    revoke();
    unwatch?.();
    signal?.removeEventListener("abort", revoke);
    clearTimeout(timer);
    if (startupAbort) signal?.removeEventListener("abort", startupAbort);
  }
}

interface MxcNativeSpawnOptions {
  readonly signal?: AbortSignal;
  readonly onLifecycle?: LifecycleObserver;
  readonly onOwned?: (owned: OwnedMxcExtensionProcess) => void;
}

/** The supervisor's own environment. No loader override reaches it, OS tools resolve before anything else on PATH,
 * and the runtime's per-user state lands beside the holder staging (`mxcStagingParent`) instead of the account's
 * application data. */
function composeMxcSupervisorEnvironment(base: Readonly<Record<string, string>>, stateDirectory: string): Record<string, string> {
  const env: Record<string, string> = {};
  let systemRoot: string | undefined, path = "";
  for (const [key, value] of Object.entries(base)) {
    const name = key.toUpperCase();
    if (isMxcSupervisorLoaderOverride(name) || name === "LOCALAPPDATA") continue;
    if (name === "PATH") { path = value; continue; }
    if (name === "SYSTEMROOT") systemRoot = value;
    env[key] = value;
  }
  if (!systemRoot || !winPath.isAbsolute(systemRoot)) throw new MxcCapabilityUnavailableError("Native extension supervisor needs the Windows directory");
  return { ...env, PATH: [winPath.join(systemRoot, "System32"), systemRoot, ...path.split(";").filter(Boolean)].join(";"),
    LOCALAPPDATA: stateDirectory, ELECTRON_RUN_AS_NODE: "1" };
}

export function mxcSupervisorEnvironment(base: Readonly<Record<string, string>> = buildSafeChildEnv(),
  stateDirectory: string = winPath.join(mxcStagingParent("win32"), "supervisor-state")): Record<string, string> {
  const env = composeMxcSupervisorEnvironment(base, stateDirectory);
  const devHost = getMxcDevHolderHost();
  if (devHost !== undefined) env[MXC_DEV_HOLDER_HOME_ENV] = devHost.home;
  mkdirSync(stateDirectory, { recursive: true });
  return env;
}

function resolveMxcExtensionSupervisor() {
  if (process.platform !== "win32") throw new MxcCapabilityUnavailableError("Native extension processes require Windows");
  const { isPackaged, resourcePath: hostResources } = getHostResources();
  const resourcePath = resolveMxcNativeResources();
  const nodeModules = join(resourcePath, "app.asar.unpacked", "node_modules");
  const entry = isPackaged
    ? join(resourcePath, "app.asar", "dist", "src", "main", "mxc-extension-supervisor.js")
    : getMxcDevHolderHost()?.supervisorEntry ?? join(hostResources, "..", "dist", "src", "main", "mxc-extension-supervisor.js");
  return { resourcePath, nodeModules, entry };
}

export function assertMxcExtensionSupervisorArtifacts(): void {
  const { entry, nodeModules } = resolveMxcExtensionSupervisor();
  if (!statSync(entry, { throwIfNoEntry: false })?.isFile() || !statSync(nodeModules, { throwIfNoEntry: false })?.isDirectory()) {
    throw new MxcCapabilityUnavailableError("Native extension supervisor is unavailable");
  }
}

interface StaticPayloadVerifiers {
  verifyMxcSdk: typeof verifyMxcSdk;
  verifyMxcSupervisorRuntime: typeof verifyMxcSupervisorRuntime;
}

const STATIC_PAYLOAD_VERIFIERS: StaticPayloadVerifiers = { verifyMxcSdk, verifyMxcSupervisorRuntime };

function assertMxcSupervisorPayloadStatic(deps: StaticPayloadVerifiers = STATIC_PAYLOAD_VERIFIERS): void {
  const env = composeMxcSupervisorEnvironment(buildSafeChildEnv(), winPath.join(mxcStagingParent("win32"), "supervisor-state"));
  assertMxcSupervisorRuntimeSupported();
  const { nodeModules, resourcePath } = resolveMxcExtensionSupervisor();
  const arch = process.arch as keyof typeof PINS.sdk.architectures;
  deps.verifyMxcSdk(nodeModules, arch, PINS, env, true);
  deps.verifyMxcSupervisorRuntime(mxcHolderExecutable(), resourcePath, arch);
}

declare const __AVE_MXC_DEV_HOLDER__: boolean;

/** Verify the fixed native layout before boot publishes the holder route. A development build that carries the
 * development holder stages and holds its own copy instead; a release build has no such route. */
export async function assertMxcHolderRuntime(): Promise<void> {
  if (typeof __AVE_MXC_DEV_HOLDER__ !== "undefined" && __AVE_MXC_DEV_HOLDER__ && !getHostResources().isPackaged) {
    const { prepareMxcDevHolder } = await import("./mxc-dev-holder.js");
    await prepareMxcDevHolder(getHostResources().isPackaged);
    resolveMxcHolderBootstrap();
    assertMxcSupervisorPayloadStatic();
    return;
  }
  const ffi = createRequire(import.meta.url)("koffi") as typeof Ffi;
  const installRoot = findMachineInstallRoot(ffi, hostExecutable());
  if (installRoot === undefined) throw new MxcCapabilityUnavailableError("Protected extension host is unavailable");
  assertMxcExtensionSupervisorArtifacts();
  const { resourcePath } = resolveMxcExtensionSupervisor();
  if (winPath.relative(winPath.join(installRoot, "resources"), resourcePath) !== "") throw new MxcImagePathUnverifiedError();
  await assertMxcInstallAcl(hostExecutable(), resourcePath);
  resolveMxcHolderBootstrap();
  assertMxcSupervisorPayloadStatic();
}

/** Check inputs that the native launch can measure without a lease, a directory hold or a release marker. */
export function assertMxcExtensionSupervisorPreflight(request: ContainerRequest, root: string, holderPaths: readonly string[],
  deps: StaticPayloadVerifiers = STATIC_PAYLOAD_VERIFIERS): void {
  assertMxcExtensionSupervisorArtifacts();
  assertMxcStartFrameEncodable(request);
  assertMxcSupervisorPayloadStatic(deps);
  const stateDirectory = winPath.join(mxcStagingParent("win32"), "supervisor-state");
  const state = statSync(stateDirectory, { throwIfNoEntry: false }) ?? lstatSync(stateDirectory, { throwIfNoEntry: false });
  if (state !== undefined && !state.isDirectory()) {
    throw Object.assign(new Error(`EEXIST: file already exists, mkdir '${stateDirectory}'`), { code: "EEXIST" });
  }
  assertMxcStartPathsMeasurable(root, supervisorReleasePaths(request, holderPaths));
}

export function supervisorReleasePaths(request: ContainerRequest, holderPaths: readonly string[]): string[] {
  const paths = [request.workingDirectory, ...(request.filesystem?.readwritePaths ?? []), ...(request.filesystem?.readonlyPaths ?? []),
    ...(request.filesystem?.deniedPaths ?? []), ...holderPaths];
  for (const [key, value] of Object.entries(request.environment ?? {})) {
    if (/^(?:HOME|TEMP|TMP|LOCALAPPDATA|USERPROFILE)$/iu.test(key)) paths.push(value);
  }
  return paths.filter((path): path is string => path !== undefined);
}

async function spawnPackaged(request: ContainerRequest, options: MxcNativeSpawnOptions, holder?: {
  cwdHold: HeldWindowsDirectory;
  dataHold?: HeldWindowsDirectory;
  approvedReadHolds?: readonly import("./windows-plugin-directory-read-hold.js").HeldPluginDirectoryReadRoot[];
  recordDirectoryReadSupervisor?: SupervisorPreparation["recordDirectoryReadSupervisor"];
  supervisorPins?: ReturnType<typeof createWindowsPinScope>;
  /** Denied paths of the request that only the person's saved rules close. They stay in the request; the ancestor check leaves them out. */
  closedBySavedRules?: readonly string[];
  beforeSpawn: () => void; beforeSupervisor: () => void; paths: readonly string[]; watchRelease: (revoke: () => void) => () => void;
} & MxcWorkerImagePin): Promise<OwnedMxcExtensionProcess> {
  const { resourcePath, nodeModules, entry } = resolveMxcExtensionSupervisor();
  // The supervisor needs only the runtime mode; the admitted container environment
  // is a separate sealed request and never inherits the supervisor's environment.
  assertMxcExtensionRequest(request);
  const filesystem = request.filesystem;
  // Check the exact emitted ranks at the shared launch boundary, before either entry can start a supervisor.
  const closedByRules = new Set(holder?.closedBySavedRules);
  assertMxcNoWritableDenyAncestorExposure({ readwrite: filesystem.readwritePaths, denied: filesystem.deniedPaths.filter(path => !closedByRules.has(path)) });
  const readRoot = holder === undefined ? requireMxcContainerStartRoot : requireExtensionRuntimeRoot;
  const root = readRoot();
  const cwdSource = holder?.cwdHold?.source;
  const dataHold = holder?.dataHold;
  const dataSource = dataHold?.source;
  if (holder?.approvedReadHolds?.length && !holder.recordDirectoryReadSupervisor) {
    throw new MxcProcessContractError("Missing directory read supervisor registration");
  }
  const assertDirectoryHold = () => {
    if (holder === undefined) return;
    if (dataHold !== undefined && (dataSource === undefined || !dataHold.isHeld())) {
      throw new MxcProcessContractError("Marketplace data directory hold is unavailable");
    }
    const canonical = holder.cwdHold?.facts.canonical;
    if (cwdSource === undefined || !holder.cwdHold.isHeld() || canonical == null
      || stripExtendedPathPrefix(canonical) !== request.workingDirectory) {
      throw new MxcProcessContractError("Extension working directory hold is unavailable");
    }
    for (const hold of holder.approvedReadHolds ?? []) hold.assertCurrent();
  };
  const checkSupervisor = () => {
    options.signal?.throwIfAborted();
    if (readRoot() !== root) throw new MxcProcessContractError("Container runtime root changed before supervisor start");
    assertDirectoryHold();
    holder?.beforeSupervisor();
  };
  const beforeSupervisor = () => {
    const pins = holder?.supervisorPins;
    if (pins) pins.run(checkSupervisor);
    else checkSupervisor();
  };
  const paths = supervisorReleasePaths(request, holder?.paths ?? []);
  const release = commitUnderAdmission(beforeSupervisor, () =>
    createMxcStartAuthorization(root, paths, cwdSource, dataSource,
      holder?.approvedReadHolds?.map(hold => ({ ...hold.source, canonicalPath: hold.directory.canonicalPath }))));
  try {
    const env = commitUnderAdmission(beforeSupervisor, () => mxcSupervisorEnvironment());
    if (holder?.supervisorPins) {
      beforeSupervisor();
      await holder.supervisorPins.close();
    }
    return await spawnWith(request, nodeModules, entry, (file, modules, generation) => spawnManaged(mxcHolderExecutable(), [file, modules, generation], {
      env, cwd: resourcePath, stdio: ["pipe", "pipe", "pipe", "pipe"],
    }, { label: "extension-native-supervisor" }), options.signal, options.onLifecycle, holder?.beforeSpawn, options.onOwned,
    { beforeSupervisor: checkSupervisor, beforeReady: assertDirectoryHold, release, watchRelease: holder?.watchRelease,
      ...(holder?.recordDirectoryReadSupervisor === undefined ? {} : {
        recordDirectoryReadSupervisor: holder.recordDirectoryReadSupervisor,
      }),
      ...workerImagePin(holder) });
  } finally { release.revoke(); }
}

/** Production native extension spawn. Its only sanctioned caller is `spawnMxcConfinedChild` (`confined-child.ts`),
 * whose `beforeSpawn` runs the row-2 admission at the native boundary: the start guard, the single-use receipt, the
 * co-holder nesting registry, the executable identity re-measure and HOME/temp placement. `beforeSpawn` is therefore
 * required: a call without it would create a container no admission ever authorized. A structural test pins the
 * caller set (`mxc-native-spawn-callers.test.ts`). onOwned retains cleanup ownership before startup begins, including
 * when startup rejects with unverified cleanup.
 */
export async function spawnMxcExtensionProcess(request: ContainerRequest, options: MxcNativeSpawnOptions & NonNullable<Parameters<typeof spawnPackaged>[2]>): Promise<OwnedMxcExtensionProcess> {
  if (typeof options?.beforeSpawn !== "function" || typeof options.beforeSupervisor !== "function") {
    throw new MxcProcessContractError("Native extension spawn requires row-2 admission at the spawn boundary; use spawnMxcConfinedChild");
  }
  const holder = requireMxcHolderRequest(request);
  if (options.managedPythonImage !== undefined && options.managedPythonImage !== holder.originalImage) {
    throw new ManagedPythonUnverifiedError();
  }
  if (options.pathRuntimeImage !== undefined && options.pathRuntimeImage !== holder.originalImage) {
    throw new MxcImagePathUnverifiedError();
  }
  return spawnPackaged(request, options, options);
}

/** Diagnostic-only: the packaged owned-process verification entry (`tools/mxc-probes/packaged-main.ts`), which is
 * bundled only into an explicit native verification build (`AVE_MXC_VERIFICATION_BUILD=1`, never published). It
 * measures the primitive itself, below holder admission, so it carries no admission receipt. No production module
 * may call it; the structural caller test enforces that.
 */
export async function spawnMxcExtensionProcessForDiagnostics(request: ContainerRequest, options: MxcNativeSpawnOptions = {}): Promise<OwnedMxcExtensionProcess> {
  return spawnPackaged(request, options, undefined);
}

export const _spawnMxcExtensionProcessForTest = spawnWith;
