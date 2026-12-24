import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createLogger } from "../lib/logger.js";
import type { DocumentEngineVerificationTiming, VerifiedDocumentEngineInstallation } from "../main/document-engine-installation.js";
import { createPrivateTempDirectory, assertCodexLocations } from "../main/codex-executable-location.js";
import {
  abandonManagedLaunch, createManagedResources, forceKillManagedChildProcess, ManagedExitUnconfirmedError, observeManagedProcessGroup,
  recordManagedPaths, releaseManagedResources, spawnGatedManagedProcess, confirmOrphanedManagedProcessesExited, type ConfirmedExit, type ManagedResources,
} from "../main/managed-child-processes.js";
import { buildSandboxedChildEnv } from "../tools/safe-env.js";
import { PREVIEW_DOCUMENT_LIMITS } from "../shared/preview-document.js";
import { readPreviewDocumentInput } from "../tools/preview-document-input.js";
import { TableDocumentError } from "../tools/table-document-error.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { type AbortableDeadlineOutcome, runWithAbortableDeadline, sleep } from "../shared/abortable-deadline.js";
import { DOCUMENT_ENGINE_IMPORTER } from "../shared/document-engine-importer.js";

type ConversionFormat = "docx" | "odt" | "pptx" | "xlsx" | "ods" | "hwp" | "hwpx";
export interface ConvertedObservationDocument { pdf: Buffer; recalculated?: Buffer; structured?: Buffer }

let verifyLogger: ReturnType<typeof createLogger> | undefined;

interface SpawnTiming {
  verification: DocumentEngineVerificationTiming;
  verifyBeforeSpawnMs?: number;
  identityMs?: number;
  launchedAt?: number;
}

interface EngineJob {
  signal: AbortSignal;
  pauseConversionDeadline(): void;
  resumeConversionDeadline(): void;
}

function logSpawnTiming(role: "resident" | "readiness" | "conversion" | "importer", timing: SpawnTiming,
  durationKey: "startupMs" | "conversionMs" | "processMs"): void {
  const { verification, verifyBeforeSpawnMs, identityMs, launchedAt } = timing;
  const duration = launchedAt === undefined ? undefined : performance.now() - launchedAt;
  try {
    verifyLogger ??= createLogger("document-engine-verify", true);
    verifyLogger.info(JSON.stringify({ role, ...verification, verifyBeforeSpawnMs, identityMs, [durationKey]: duration }));
  } catch {
    // Logging must preserve the spawn's result, including any original failure.
  }
}

const ENGINE_PROCESS_LIMITS = Object.freeze({
  sessions: 16, queuedJobs: 4, queuedBytes: 40 * 1024 * 1024,
  temporaryBytes: 256 * 1024 * 1024, temporaryEntries: 4096,
  diagnosticBytes: 64 * 1024, pollMs: 100, treePollMs: 250,
});

interface ExportTarget { extension: "pdf" | "odt" | "xlsx" | "ods"; filter: string }

/** Host-selected export per admitted format; the request never carries a caller-chosen filter. */
const EXPORTS: Readonly<Record<ConversionFormat, readonly ExportTarget[]>> = Object.freeze({
  docx: [{ extension: "pdf", filter: "writer_pdf_Export" }],
  odt: [{ extension: "pdf", filter: "writer_pdf_Export" }],
  pptx: [{ extension: "pdf", filter: "impress_pdf_Export" }],
  xlsx: [{ extension: "xlsx", filter: "Calc MS Excel 2007 XML" }],
  ods: [{ extension: "ods", filter: "calc8" }],
  hwp: [{ extension: "pdf", filter: "writer_pdf_Export" }, { extension: "odt", filter: "writer8" }],
  hwpx: [{ extension: "pdf", filter: "writer_pdf_Export" }, { extension: "odt", filter: "writer8" }],
});

/** Host-authored text document used as the resident's frame holder and as its readiness probe; never admitted user bytes. */
const HOST_TEXT_DOCUMENT = `<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.text"><office:body><office:text><text:p>Ave</text:p></office:text></office:body></office:document>
`;


/**
 * The private profile. With the app now unconfined, these settings are what keeps a document's own references (linked
 * sections, external data, remote images) from reading files or the network. Each barrier holds alone (measured with
 * 26.8.3.1 on macOS, pinned by `libreoffice-document-reads.native.test.ts`): `DisableActiveContent`, the empty trusted
 * location list, and link updates set to never. The two link settings number their choices differently: Calc's 1 and
 * Writer's 0 both mean never (Writer's 2 is always).
 */
const PROFILE_SETTINGS = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting">
<prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
<prop oor:name="DisableActiveContent" oor:op="fuse"><value>true</value></prop>
<prop oor:name="SecureURL" oor:op="fuse"><value/></prop>
<prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>
</item>
<item oor:path="/org.openoffice.Office.Calc/Content/Update">
<prop oor:name="Link" oor:op="fuse"><value>1</value></prop>
</item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update">
<prop oor:name="Link" oor:op="fuse"><value>0</value></prop>
</item>
<item oor:path="/org.openoffice.Office.Calc/Formula/Load">
<prop oor:name="OOXMLRecalcMode" oor:op="fuse"><value>0</value></prop>
<prop oor:name="ODFRecalcMode" oor:op="fuse"><value>0</value></prop>
</item>
<item oor:path="/org.openoffice.Office.Common/Misc">
<prop oor:name="FirstRun" oor:op="fuse"><value>false</value></prop>
</item>
</oor:items>
`;

const RUNTIME_PREFIX = "avd-";
const RUNTIME_OWNER = "owner.json";
const RUNTIME_OWNER_KIND = "ave-document-engine-runtime";

let profileSettingsForTest: ((settings: string) => string) | undefined;

/** @internal native tests only: weakens the private profile of sessions started afterwards, to prove each barrier. */
export function _setDocumentEngineProfileSettingsForTest(edit: ((settings: string) => string) | undefined): void {
  profileSettingsForTest = edit;
}

function runtimeTempRoot(): string {
  // POSIX uses the world-shared temp; privacy comes from createPrivateTempDirectory (mkdtemp + owner
  // claim + 0700), not the root. On win32 the absolute-path analogue is the system temp directory.
  if (process.platform === "win32") return tmpdir();
  return process.platform === "darwin" ? "/private/tmp" : "/tmp";
}

/**
 * Where the resident's single-instance pipe appears on POSIX. The office binds it under `/tmp` whenever that is
 * writable, which it is for the unconfined app, and uses `OSL_SOCKET_PATH` only otherwise (measured with 26.8.3.1 on
 * macOS): `/tmp/OSL_PIPE_<uid>_SingleOfficeIPC_<hash>`, the hash being the MD5 of the profile URL in UTF-16LE, printed
 * byte by byte without zero padding. The fresh private profile makes the name this session's own.
 */
export function libreOfficeInstancePipePath(profile: string): string | undefined {
  if (process.platform === "win32") return undefined;
  const digest = createHash("md5").update(Buffer.from(pathToFileURL(profile).href, "utf16le")).digest();
  const hash = [...digest].map(byte => byte.toString(16)).join("");
  return join(runtimeTempRoot(), `OSL_PIPE_${ownUid()}_SingleOfficeIPC_${hash}`);
}

function ownUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw failure("Document engine user identity is unavailable.");
  return uid;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function readRuntimeOwner(directory: string): Promise<number | undefined> {
  let handle;
  try { handle = await open(join(directory, RUNTIME_OWNER), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch { return undefined; }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 256 || info.uid !== process.getuid?.()) return undefined;
    const raw: unknown = JSON.parse(await handle.readFile("utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const owner = raw as Record<string, unknown>;
    return owner.kind === RUNTIME_OWNER_KIND && Number.isSafeInteger(owner.pid) && (owner.pid as number) > 0 ? owner.pid as number : undefined;
  } catch { return undefined; }
  finally { await handle.close(); }
}

const execFileAsync = promisify(execFile);

function profileArgument(directory: string): string {
  return `-env:UserInstallation=${pathToFileURL(join(directory, "output", "profile")).href}`;
}

/** This user's processes started with the runtime's unique private profile: the orphaned resident and its clients. */
async function processesUsingRuntime(directory: string, uid: number): Promise<number[]> {
  const argument = profileArgument(directory);
  const pids: number[] = [];
  if (process.platform === "linux") {
    for (const name of await readdir("/proc")) {
      if (!/^\d+$/u.test(name)) continue;
      let argv: string[];
      try {
        if ((await lstat(`/proc/${name}`)).uid !== uid) continue;
        argv = (await readFile(`/proc/${name}/cmdline`, "utf8")).split("\0");
      } catch (error) {
        // The process ended during the scan.
        if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ESRCH") continue;
        throw error;
      }
      if (argv.includes(argument)) pids.push(Number(name));
    }
    return pids;
  }
  const { stdout } = await execFileAsync("/bin/ps", ["-axww", "-o", "pid=,uid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    if (match && Number(match[2]) === uid && match[3]!.split(" ").includes(argument)) pids.push(Number(match[1]));
  }
  return pids;
}

/**
 * Boot hygiene: an Ave crash or kill leaves its private input copies and profile behind; the launch gate ends its
 * programs. For a runtime directory whose recorded Ave owner process no longer exists, leave its directory and pipe alone
 * while any process is still using the unique profile. A directory is touched only when it is a
 * real 0700 directory of this user under the runtime prefix with a valid owner record; live owners, this process,
 * links and unmarked directories are left alone.
 */
export async function sweepStaleDocumentEngineRuntimes(root = runtimeTempRoot()): Promise<string[]> {
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  const removed: string[] = [];
  for (const name of (await readdir(root)).filter((entry) => entry.startsWith(RUNTIME_PREFIX)).sort()) {
    const directory = join(root, name);
    const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info || !info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o777) !== 0o700) continue;
    const pid = await readRuntimeOwner(directory);
    if (pid === undefined || pid === process.pid || processAlive(pid)) continue;
    const pids = (await processesUsingRuntime(directory, uid)).filter((pid) => pid !== process.pid);
    const resources = createManagedResources();
    const receipt = confirmOrphanedManagedProcessesExited(pids, resources);
    if (!receipt || (await readdir(directory)).some(entry => entry.startsWith(".offline-scan-"))) continue;
    recordManagedPaths(resources, { path: directory, recursive: true });
    // A departed resident's pipe stays in the shared temp; only the one named for this directory's profile, if it is
    // this user's socket, goes with it.
    const pipe = libreOfficeInstancePipePath(join(directory, "output", "profile"));
    const pipeInfo = pipe === undefined ? undefined : await lstat(pipe).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (pipe !== undefined && pipeInfo?.isSocket() === true && pipeInfo.uid === uid) recordManagedPaths(resources, { path: pipe });
    await releaseManagedResources(resources, receipt);
    removed.push(directory);
  }
  return removed;
}

interface RunningProcess {
  /** The managed process group's observer: its wait and its exit receipt. */
  exit: ReturnType<typeof observeManagedProcessGroup>;
  ended: boolean;
  /** Diagnostic text since the last job boundary; the resident's window restarts for each forwarded job. */
  output: string;
  diagnosticBytes: number;
  failure?: Error;
  resources: ManagedResources;
  noteExit: (receipt: ConfirmedExit) => void;
  drain?: Promise<ConfirmedExit | undefined>;
}

/** A handle the engine releases with the latest receipt from beneath it. */
interface EngineScope {
  readonly resources: ManagedResources;
  lastExit?: ConfirmedExit;
}

interface SessionRuntime extends EngineScope {
  directory: string;
  input: string;
  output: string;
  profile: string;
  ipc: string;
  env: NodeJS.ProcessEnv;
  resident?: RunningProcess;
  children: Set<RunningProcess>;
  importerReady: boolean;
  unconfirmedExit?: TableDocumentError;
  javaHome?: string;
}

interface EngineSession {
  id: string;
  installation: VerifiedDocumentEngineInstallation;
  controller: AbortController;
  tail: Promise<void>;
  queuedJobs: number;
  queuedBytes: number;
  runtime?: SessionRuntime;
  failure?: Error;
  closing?: Promise<void>;
}

function failure(message: string): TableDocumentError { return new TableDocumentError("engine-failed", message); }

function verificationTimedOut(): TableDocumentError {
  return new TableDocumentError("engine-verification-timeout", "Document engine launch verification timed out.");
}

function terminationUnconfirmed(): TableDocumentError {
  return new TableDocumentError("engine-termination-unverified", "Document engine termination was not confirmed.");
}

/** A failed importer process is reported as an unavailable importer runtime, retaining the process diagnostic. */
function importerUnavailable(signal: AbortSignal, message: string): (error: unknown) => never {
  return (error) => {
    signal.throwIfAborted();
    if (!(error instanceof TableDocumentError) || error.code !== "engine-failed") throw error;
    const unavailable = new TableDocumentError("engine-runtime-unavailable", message);
    Object.defineProperty(unavailable, "cause", { value: error });
    throw unavailable;
  };
}
function aborted(signal: AbortSignal): void { signal.throwIfAborted(); }

function childEnvironment(output: string): NodeJS.ProcessEnv {
  return {
    ...buildSandboxedChildEnv({}), ...(process.platform === "win32" ? {} : { PATH: "/usr/bin:/bin" }), HOME: output,
    TMPDIR: output, TMP: output, TEMP: output, PWD: output, XDG_CACHE_HOME: join(output, "cache"),
    XDG_CONFIG_HOME: join(output, "config"), XDG_DATA_HOME: join(output, "data"),
    SAL_USE_VCLPLUGIN: "svp", SAL_DISABLE_OPENCL: "1", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8",
  };
}

/** One private profile and writer queue per host session; conversion never receives a source path. */
export class LibreOfficeSessionPool {
  private readonly sessions = new Map<string, EngineSession>();
  private disposed = false;

  async convert(installation: VerifiedDocumentEngineInstallation, sessionId: string, bytes: Buffer,
    format: ConversionFormat, signal: AbortSignal): Promise<ConvertedObservationDocument> {
    aborted(signal);
    if (!["docx", "odt", "pptx", "xlsx", "ods", "hwp", "hwpx"].includes(format)) {
      throw new Error("Invalid document engine request.");
    }
    if (bytes.length === 0) throw new TableDocumentError("corrupt-document", "Document engine input is empty.");
    if (bytes.length > PREVIEW_DOCUMENT_LIMITS.maxFileBytes) {
      throw new TableDocumentError("too-large", "Document engine input exceeds its byte limit.");
    }
    return this.enqueue(installation, sessionId, bytes,
      (session, runtime, accepted, job) => this.convertOne(session, runtime, accepted, format, job), signal);
  }

  async prepare(installation: VerifiedDocumentEngineInstallation, sessionId: string, format: ConversionFormat, signal: AbortSignal): Promise<void> {
    if (!["docx", "odt", "pptx", "xlsx", "ods", "hwp", "hwpx"].includes(format)) throw new Error("Invalid document engine preparation.");
    return this.enqueue(installation, sessionId, Buffer.alloc(0), async (session, runtime, _accepted, job) => {
      if (format === "hwp" || format === "hwpx") await this.ensureImporter(session, runtime, job);
    }, signal);
  }

  private async enqueue<T>(installation: VerifiedDocumentEngineInstallation, sessionId: string, bytes: Buffer,
    operation: (session: EngineSession, runtime: SessionRuntime, accepted: Buffer, job: EngineJob) => Promise<T>, signal: AbortSignal): Promise<T> {
    aborted(signal);
    if (this.disposed) throw new Error("Document engine pool is disposed.");
    if (!sessionId || sessionId.length > 256) throw new Error("Invalid document engine session.");
    let session = this.sessions.get(sessionId);
    if (!session) {
      if (this.sessions.size >= ENGINE_PROCESS_LIMITS.sessions) throw new TableDocumentError("busy", "Document engine session limit exceeded.");
      session = { id: sessionId, installation, controller: new AbortController(), tail: Promise.resolve(), queuedJobs: 0, queuedBytes: 0 };
      this.sessions.set(sessionId, session);
    }
    if (session.installation.root !== installation.root || session.installation.version !== installation.version) {
      throw new Error("Document engine installation changed during a session.");
    }
    if (session.failure) throw session.failure;
    if (session.closing) throw failure("Document engine session is closing.");
    if (session.queuedJobs >= ENGINE_PROCESS_LIMITS.queuedJobs || session.queuedBytes + bytes.length > ENGINE_PROCESS_LIMITS.queuedBytes) {
      throw new TableDocumentError("busy", "Document engine queue limit exceeded.");
    }
    const accepted = Buffer.from(bytes);
    session.queuedJobs += 1;
    session.queuedBytes += accepted.length;
    const owner = session;
    let started = false;
    let reservationReleased = false;
    let queuedFailure: Error | undefined;
    const releaseReservation = (): void => {
      if (reservationReleased) return;
      reservationReleased = true;
      accepted.fill(0);
      owner.queuedJobs -= 1;
      owner.queuedBytes -= accepted.length;
    };
    let rejectQueued!: (error: Error) => void;
    const queueInterrupted = new Promise<never>((_resolve, reject) => { rejectQueued = reject; });
    const cancelQueued = (error: Error): void => {
      if (started || queuedFailure) return;
      queuedFailure = error;
      releaseReservation();
      rejectQueued(error);
    };
    const onQueuedAbort = (): void => cancelQueued(signal.reason instanceof Error ? signal.reason : failure("Document engine queued request was cancelled."));
    signal.addEventListener("abort", onQueuedAbort, { once: true });
    const queueTimer = setTimeout(() => cancelQueued(new TableDocumentError("parse-timeout", "Document engine queue wait timed out.")),
      TOOL_TIMEOUT_POLICY.documentEngineConversionMs);
    const run = owner.tail.then(async () => {
      started = true;
      clearTimeout(queueTimer);
      signal.removeEventListener("abort", onQueuedAbort);
      if (queuedFailure) throw queuedFailure;
      aborted(signal);
      aborted(owner.controller.signal);
      if (owner.failure) throw owner.failure;
      const controller = new AbortController();
      const onCallerAbort = (): void => controller.abort(signal.reason);
      const onSessionAbort = (): void => controller.abort(owner.controller.signal.reason);
      signal.addEventListener("abort", onCallerAbort, { once: true });
      owner.controller.signal.addEventListener("abort", onSessionAbort, { once: true });
      const expireConversionDeadline = (): void =>
        controller.abort(new TableDocumentError("parse-timeout", "Document engine conversion timed out."));
      let remainingMs: number = TOOL_TIMEOUT_POLICY.documentEngineConversionMs;
      let expiresAt: number;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Keep one budget across setup and exports. Each spawn suspends it only while verifying its inputs.
      const job: EngineJob = {
        signal: controller.signal,
        pauseConversionDeadline() {
          clearTimeout(timer);
          remainingMs = expiresAt - performance.now();
          if (remainingMs <= 0) expireConversionDeadline();
        },
        resumeConversionDeadline() {
          if (controller.signal.aborted) return;
          expiresAt = performance.now() + remainingMs;
          timer = setTimeout(expireConversionDeadline, Math.ceil(remainingMs));
        },
      };
      job.resumeConversionDeadline();
      if (signal.aborted) onCallerAbort();
      if (owner.controller.signal.aborted) onSessionAbort();
      try {
        owner.runtime ??= await this.createRuntime(owner, job);
        return await operation(owner, owner.runtime, accepted, job);
      } catch (error) {
        await this.stopRuntime(owner.runtime);
        const unconfirmedExit = owner.runtime?.unconfirmedExit;
        const cause = unconfirmedExit ?? (error instanceof Error ? error : failure("Document engine conversion failed."));
        const recoverable = !unconfirmedExit && !owner.failure && (signal.aborted
          || (cause instanceof TableDocumentError && cause.code === "engine-runtime-unavailable"));
        if (!recoverable && !owner.controller.signal.aborted) {
          owner.failure ??= cause;
          owner.controller.abort(cause);
        }
        if (recoverable && owner.runtime) {
          await this.removeRuntime(owner.runtime);
          owner.runtime = undefined;
        }
        throw cause;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onCallerAbort);
        owner.controller.signal.removeEventListener("abort", onSessionAbort);
      }
    }).finally(() => {
      clearTimeout(queueTimer);
      signal.removeEventListener("abort", onQueuedAbort);
      releaseReservation();
    });
    owner.tail = run.then(() => {}, () => {});
    if (signal.aborted) onQueuedAbort();
    return Promise.race([run, queueInterrupted]);
  }

  isReusable(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session?.runtime?.resident?.ended === false && !session.failure && !session.closing;
  }

  /** A failed or ended instance, or one of an installation admitted anew since, never serves the next document. */
  async replaceStale(sessionId: string, installation: VerifiedDocumentEngineInstallation): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session && (session.failure || session.closing || session.runtime?.resident?.ended || session.installation !== installation)) {
      await this.releaseSession(sessionId);
    }
  }

  async releaseSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.closing ??= (async () => {
      session.controller.abort(failure("Document engine session was released."));
      const [firstDrain] = await Promise.allSettled([this.stopRuntime(session.runtime)] as const);
      await session.tail;
      await this.stopRuntime(session.runtime);
      if (session.runtime?.unconfirmedExit) throw session.runtime.unconfirmedExit;
      if (firstDrain.status === "rejected") throw firstDrain.reason;
      if (session.runtime) await this.removeRuntime(session.runtime);
      if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
    })();
    return session.closing;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.sessions.keys()].map(id => this.releaseSession(id)));
  }

  private async createRuntime(session: EngineSession, job: EngineJob): Promise<SessionRuntime> {
    const { signal } = job;
    signal.throwIfAborted();
    session.installation.assertCurrent();
    const directory = await createPrivateTempDirectory(join(runtimeTempRoot(), RUNTIME_PREFIX));
    const output = join(directory, "output");
    const input = join(directory, "input");
    const profile = join(output, "profile");
    const ipc = join(output, "ipc");
    const resources = createManagedResources();
    recordManagedPaths(resources, { path: directory, recursive: true });
    const runtime: SessionRuntime = {
      directory, input, output, profile, ipc, env: { ...childEnvironment(output), OSL_SOCKET_PATH: ipc },
      children: new Set(), resources, importerReady: false,
    };
    // Publish ownership before any child starts, so cancellation can always drain it.
    session.runtime = runtime;
    try {
      // Ownership record for boot hygiene; outside the confined process's writable output directory.
      await writeFile(join(directory, RUNTIME_OWNER), JSON.stringify({ kind: RUNTIME_OWNER_KIND, pid: process.pid }), { flag: "wx", mode: 0o600 });
      await mkdir(input, { mode: 0o700 });
      await mkdir(join(profile, "user"), { recursive: true, mode: 0o700 });
      await mkdir(ipc, { mode: 0o700 });
      await writeFile(join(profile, "user", "registrymodifications.xcu"), profileSettingsForTest?.(PROFILE_SETTINGS) ?? PROFILE_SETTINGS,
        { flag: "wx", mode: 0o600 });
      aborted(signal);
      await this.startResident(session, runtime, job);
      return runtime;
    } catch (error) {
      await this.stopRuntime(runtime);
      if (!runtime.unconfirmedExit) await this.removeRuntime(runtime);
      throw runtime.unconfirmedExit ?? error;
    }
  }

  private baseArguments(runtime: SessionRuntime): string[] {
    return [`-env:UserInstallation=${pathToFileURL(runtime.profile).href}`, `-env:OSL_SOCKET_PATH=${runtime.ipc}`,
      "--headless", "--norestore", "--nodefault", "--nofirststartwizard", "--nologo"];
  }

  /**
   * The resident owns the session profile and its private single-instance pipe. It opens no UNO acceptor:
   * conversion clients forward fixed command lines through that pipe, and the resident performs the work.
   */
  private async startResident(session: EngineSession, runtime: SessionRuntime, job: EngineJob): Promise<void> {
    const { signal } = job;
    // A fresh holder per start: a previous instance's lock file must never stand in for this instance's frame.
    // It belongs to this resident's handle, so the resident's own exit receipt removes it.
    const holderDirectory = join(runtime.output, "holder");
    const residentResources = createManagedResources(runtime.resources);
    recordManagedPaths(residentResources, { path: holderDirectory, recursive: true });
    const holder = join(holderDirectory, `${randomUUID()}.fodt`);
    const pipe = libreOfficeInstancePipePath(runtime.profile);
    try {
      // The name is derived from this session's fresh profile; an entry already there is not this resident's, so it is
      // refused by name and never recorded, and the abandon below leaves it alone.
      if (pipe !== undefined && await lstat(pipe).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      })) throw failure("Document engine instance pipe name is already in use.");
      // Only now is the name this resident's: the pipe it leaves behind (a killed office does not unlink it) is removed
      // with its receipt.
      if (pipe !== undefined) recordManagedPaths(residentResources, { path: pipe });
      await mkdir(holderDirectory, { mode: 0o700 });
      await writeFile(holder, HOST_TEXT_DOCUMENT, { flag: "wx", mode: 0o600 });
    } catch (error) {
      await abandonManagedLaunch(residentResources);
      throw error;
    }
    const timing: SpawnTiming = { verification: {} };
    let resident: RunningProcess;
    try {
      resident = await this.spawn(session, runtime, session.installation.executable,
        [...this.baseArguments(runtime), holder], job, timing, runtime, residentResources);
      runtime.resident = resident;
      await this.awaitInstanceReady(runtime, resident, holder, signal);
    } finally {
      logSpawnTiming("resident", timing, "startupMs");
    }
    await this.probeReadiness(session, runtime, job);
    if (resident.ended) throw resident.failure ?? failure("Document engine exited before it was ready.");
  }

  /**
   * The office terminates when a forwarded request completes while it has no frame, and its own command-line open is
   * asynchronous. Forwarding therefore waits for the holder document's lock file, written while that document loads
   * into its frame, and for the private single-instance pipe: a client started without the pipe would become a second
   * office on this profile instead of forwarding.
   */
  private async awaitInstanceReady(runtime: SessionRuntime, resident: RunningProcess, holder: string, signal: AbortSignal): Promise<void> {
    const lock = join(dirname(holder), `.~lock.${basename(holder)}#`);
    const expires = Date.now() + TOOL_TIMEOUT_POLICY.documentEngineStartupMs;
    for (;;) {
      aborted(signal);
      if (resident.ended) throw resident.failure ?? failure("Document engine exited before it was ready.");
      const pipe = await this.hasInstancePipe(runtime);
      const framed = await lstat(lock).then(entry => entry.isFile(), (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (pipe && framed) return;
      if (Date.now() >= expires) throw new TableDocumentError("parse-timeout", "Document engine startup timed out.");
      await sleep(ENGINE_PROCESS_LIMITS.pollMs, signal);
    }
  }

  private async hasInstancePipe(runtime: SessionRuntime): Promise<boolean> {
    const shared = libreOfficeInstancePipePath(runtime.profile);
    if (shared !== undefined) {
      return lstat(shared).then(entry => entry.isSocket() && entry.uid === ownUid(), (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
    }
    const ipc = runtime.ipc;
    for (const name of await readdir(ipc)) {
      if (name.startsWith("OSL_PIPE_") && (await lstat(join(ipc, name))).isSocket()) return true;
    }
    return false;
  }

  private async probeReadiness(session: EngineSession, runtime: SessionRuntime, job: EngineJob): Promise<void> {
    const id = randomUUID();
    const source = join(runtime.input, `${id}.fodt`);
    const output = join(runtime.output, id);
    await mkdir(output, { mode: 0o700 });
    const request: EngineScope = { resources: createManagedResources(runtime.resources) };
    recordManagedPaths(request.resources, { path: source }, { path: output, recursive: true });
    let completed = false;
    try {
      await writeFile(source, HOST_TEXT_DOCUMENT, { flag: "wx", mode: 0o400 });
      const pdf = await this.dispatch(session, runtime, source, output, { extension: "pdf", filter: "writer_pdf_Export" }, undefined, job, request, "readiness");
      if (!pdf.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw failure("Document engine readiness probe did not produce a PDF document.");
      completed = true;
    } catch (error) {
      await this.stopRuntime(runtime);
      throw runtime.unconfirmedExit ?? error;
    } finally {
      await this.releaseRequest(runtime, request, completed);
    }
  }

  /** A completed request is released by its last client's receipt; a failed one, after stopRuntime, by the runtime's latest receipt. */
  private async releaseRequest(runtime: SessionRuntime, request: EngineScope, completed: boolean): Promise<void> {
    if (runtime.unconfirmedExit) return;
    const receipt = completed ? request.lastExit : request.lastExit && runtime.lastExit;
    await (receipt ? releaseManagedResources(request.resources, receipt) : abandonManagedLaunch(request.resources))
      .catch((error: unknown) => { if (!(error instanceof ManagedExitUnconfirmedError)) throw error; });
  }

  /**
   * Forward one fixed conversion to the resident and return its output. The forwarding client exits 0 even when
   * the resident's conversion failed, so success requires the resident's own receipt line and the expected file.
   */
  private async dispatch(session: EngineSession, runtime: SessionRuntime, source: string, outputDirectory: string,
    target: ExportTarget, inputFilter: string | undefined, job: EngineJob, request: EngineScope,
    role: "readiness" | "conversion"): Promise<Buffer> {
    const { signal } = job;
    const resident = runtime.resident;
    if (!resident || resident.ended) throw failure("Document engine resident is unavailable.");
    resident.output = "";
    resident.diagnosticBytes = 0;
    const stem = basename(source).replace(/\.[^.]+$/u, "");
    const destination = join(outputDirectory, `${stem}.${target.extension}`);
    const timing: SpawnTiming = { verification: {} };
    try {
      const client = await this.run(session, runtime, session.installation.executable, [...this.baseArguments(runtime),
        ...(inputFilter ? [`--infilter=${inputFilter}`] : []),
        "--convert-to", `${target.extension}:${target.filter}`, "--outdir", outputDirectory, source], job, timing, request);
      const receipt = (text: string): boolean => text.split("\n").some(line => line.startsWith(`convert ${source}`)
        && line.endsWith(` -> ${destination} using filter : ${target.filter}`));
      if (receipt(client.output)) throw failure("Document engine conversion bypassed the session instance.");
      const expires = Date.now() + TOOL_TIMEOUT_POLICY.documentEngineReceiptMs;
      while (!receipt(resident.output)) {
        if (resident.ended) throw resident.failure ?? failure("Document engine resident exited during a conversion.");
        if (Date.now() >= expires) {
          const missing = failure("Document engine session instance did not acknowledge the conversion.");
          Object.defineProperty(missing, "cause", { value: { resident: resident.output, client: client.output } });
          throw missing;
        }
        await sleep(ENGINE_PROCESS_LIMITS.pollMs, signal);
      }
      if (/^Error:/mu.test(resident.output)) {
        const rejected = failure("Document engine rejected the conversion.");
        Object.defineProperty(rejected, "cause", { value: { resident: resident.output } });
        throw rejected;
      }
      return await this.readConvertedOutput(destination, signal);
    } finally {
      logSpawnTiming(role, timing, "conversionMs");
    }
  }

  private async spawn(session: EngineSession, runtime: SessionRuntime, command: string,
    args: readonly string[], job: EngineJob, timing: SpawnTiming, scope: EngineScope = runtime,
    resources = createManagedResources(scope.resources)): Promise<RunningProcess> {
    const { signal } = job;
    const noteExit = (receipt: ConfirmedExit): void => {
      scope.lastExit = receipt;
      runtime.lastExit = receipt;
    };
    let running: RunningProcess | undefined;
    const track = (exit: RunningProcess["exit"], kill: (reason: string) => void): { process: RunningProcess; collect: (chunk: Buffer) => void } => {
      const process: RunningProcess = { exit, ended: false, output: "", diagnosticBytes: 0, resources, noteExit };
      running = process;
      runtime.children.add(process);
      const collect = (chunk: Buffer): void => {
        process.diagnosticBytes += chunk.length;
        if (process.diagnosticBytes > ENGINE_PROCESS_LIMITS.diagnosticBytes) {
          process.failure = failure("Document engine diagnostic output exceeds its limit.");
          kill("document engine diagnostic limit");
          return;
        }
        process.output += chunk.toString("utf8");
      };
      return { process, collect };
    };
    const ended = (process: RunningProcess, code: number | null, childSignal: NodeJS.Signals | null): void => {
      process.ended = true;
      if (runtime.resident === process && !session.controller.signal.aborted) {
        session.failure ??= process.failure ?? failure(`Document engine resident process exited unexpectedly (code=${String(code)}, signal=${String(childSignal)}).`);
        session.controller.abort(session.failure);
      }
    };
    try {
      aborted(signal);
      job.pauseConversionDeadline();
      const verificationStartedAt = performance.now();
      const deadlineMs = TOOL_TIMEOUT_POLICY.documentEngineLaunchVerificationMs;
      const elapsedDeadline = new AbortController();
      const classifyVerification = (outcome?: AbortableDeadlineOutcome<void>): void => {
        aborted(signal);
        const timerError = outcome?.ok === false && outcome.reason === "deadline" ? outcome.error : undefined;
        if (timerError || performance.now() - verificationStartedAt >= deadlineMs) {
          if (!elapsedDeadline.signal.aborted) elapsedDeadline.abort(timerError ?? verificationTimedOut());
          aborted(elapsedDeadline.signal);
        }
        if (outcome?.ok === false) throw outcome.error;
      };
      try {
        const outcome = await runWithAbortableDeadline(async deadlineSignal => {
          const verificationSignal = AbortSignal.any([deadlineSignal, elapsedDeadline.signal]);
          try {
            await session.installation.verifyBeforeSpawn(verificationSignal, timing.verification);
          } finally {
            timing.verifyBeforeSpawnMs ??= performance.now() - verificationStartedAt;
          }
          aborted(verificationSignal);
          classifyVerification();
          const identityStartedAt = performance.now();
          try {
            session.installation.assertCurrent();
          } finally {
            timing.identityMs = performance.now() - identityStartedAt;
          }
        }, { deadlineMs, callerAbortSignal: signal, createDeadlineError: verificationTimedOut });
        classifyVerification(outcome);
      } finally {
        timing.verifyBeforeSpawnMs ??= performance.now() - verificationStartedAt;
        job.resumeConversionDeadline();
      }
      timing.launchedAt = performance.now();
      // The gate's watcher ends the office when Ave is killed.
      await spawnGatedManagedProcess(command, args, {
        env: runtime.env, cwd: runtime.output, stdio: ["ignore", "pipe", "pipe"], detached: true, shell: false,
      }, { label: "document-engine", assertStillValid: () => { aborted(signal); session.installation.assertCurrent(); }, onSpawn: child => {
        const { process, collect } = track(observeManagedProcessGroup(child, resources), (reason) => { void forceKillManagedChildProcess(child, reason); });
        child.stdout?.on("data", collect);
        child.stderr?.on("data", collect);
        child.once("error", () => {
          process.failure = failure("Document engine process failed to start.");
          if (child.pid === undefined) process.ended = true;
        });
        child.once("close", (code, childSignal) => ended(process, code, childSignal));
      } });
    } catch (error) {
      if (running) await this.finishProcess(runtime, running, "document engine launch failed");
      else await abandonManagedLaunch(resources);
      throw runtime.unconfirmedExit ?? error;
    }
    if (!running) {
      runtime.unconfirmedExit ??= terminationUnconfirmed();
      throw runtime.unconfirmedExit;
    }
    return running;
  }

  private async run(session: EngineSession, runtime: SessionRuntime, command: string,
    args: readonly string[], job: EngineJob, timing: SpawnTiming, scope: EngineScope = runtime): Promise<RunningProcess> {
    const { signal } = job;
    const process = await this.spawn(session, runtime, command, args, job, timing, scope);
    let proof: ConfirmedExit | undefined;
    const result = await process.exit.wait(signal)
      .finally(async () => { proof = await this.finishProcess(runtime, process); })
      .catch((error: unknown) => { throw runtime.unconfirmedExit ?? error; });
    if (runtime.unconfirmedExit) throw runtime.unconfirmedExit;
    aborted(signal);
    if (process.failure) throw process.failure;
    if (result.error || result.code !== 0 || result.signal !== null) {
      const failed = failure(`Document engine conversion process failed (code=${String(result.code)}, signal=${String(result.signal)}).`);
      Object.defineProperty(failed, "cause", { value: { exitCode: result.code, terminationSignal: result.signal,
        diagnostic: process.output, ...(result.error ? { error: result.error } : {}) } });
      throw failed;
    }
    if (!proof) throw terminationUnconfirmed();
    return process;
  }

  private async convertOne(session: EngineSession, runtime: SessionRuntime, bytes: Buffer,
    format: ConversionFormat, job: EngineJob): Promise<ConvertedObservationDocument> {
    const { signal } = job;
    if (!runtime.resident || runtime.resident.ended) throw failure("Document engine resident is unavailable.");
    if (format === "hwp" || format === "hwpx") await this.ensureImporter(session, runtime, job);
    const id = randomUUID();
    const source = join(runtime.input, `${id}.${format}`);
    const output = join(runtime.output, id);
    await mkdir(output, { mode: 0o700 });
    const handle = await open(source, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o400);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    const request: EngineScope = { resources: createManagedResources(runtime.resources) };
    recordManagedPaths(request.resources, { path: source }, { path: output, recursive: true });
    let completed = false;
    let monitoring = true;
    let monitorFailure: Error | undefined;
    const monitor = (async (): Promise<void> => {
      while (monitoring && !signal.aborted) {
        await this.assertTemporaryBudget(runtime.output);
        await sleep(ENGINE_PROCESS_LIMITS.treePollMs, signal);
      }
    })().catch(error => {
      if (!signal.aborted && monitoring) {
        monitorFailure = error instanceof Error ? error : failure("Document engine temporary output failed validation.");
        session.failure = monitorFailure;
        session.controller.abort(monitorFailure);
      }
    });
    try {
      // Spreadsheet caches are recomputed on load by the profile's always-recalculate policy, then exported.
      const inputFilter = format === "hwp" || format === "hwpx" ? DOCUMENT_ENGINE_IMPORTER.filter : undefined;
      const outputs: Buffer[] = [];
      for (const target of EXPORTS[format]) {
        outputs.push(await this.dispatch(session, runtime, source, output, target, inputFilter, job, request, "conversion"));
      }
      let result: ConvertedObservationDocument;
      if (format === "xlsx" || format === "ods") {
        result = { pdf: Buffer.alloc(0), recalculated: outputs[0] };
      } else {
        const pdf = outputs[0]!;
        if (!pdf.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw failure("Document engine did not produce a PDF document.");
        result = { pdf };
        if (format === "hwp" || format === "hwpx") result.structured = outputs[1];
      }
      if (monitorFailure) throw monitorFailure;
      await this.assertTemporaryBudget(runtime.output);
      if (!bytes.equals(await readPreviewDocumentInput(source, signal))) throw failure("Document engine altered its read-only input.");
      aborted(signal);
      completed = true;
      return result;
    } catch (error) {
      await this.stopRuntime(runtime);
      throw runtime.unconfirmedExit ?? error;
    } finally {
      monitoring = false;
      await monitor;
      await this.releaseRequest(runtime, request, completed);
    }
  }

  private async readConvertedOutput(path: string, signal: AbortSignal): Promise<Buffer> {
    return readPreviewDocumentInput(path, signal).catch((cause: unknown) => {
      signal.throwIfAborted();
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      const missing = failure("Document engine did not produce the expected output.");
      Object.defineProperty(missing, "cause", { value: cause });
      throw missing;
    });
  }

  private async runImporter(session: EngineSession, runtime: SessionRuntime, command: string,
    args: readonly string[], job: EngineJob): Promise<RunningProcess> {
    const timing: SpawnTiming = { verification: {} };
    try {
      return await this.run(session, runtime, command, args, job, timing);
    } finally {
      logSpawnTiming("importer", timing, "processMs");
    }
  }

  private async ensureImporter(session: EngineSession, runtime: SessionRuntime, job: EngineJob): Promise<void> {
    const { signal } = job;
    if (runtime.importerReady) return;
    const javaHome = await this.findJavaHome(signal);
    runtime.javaHome = javaHome;
    runtime.env = { ...runtime.env, JAVA_HOME: javaHome, JRE_HOME: javaHome,
      UNO_JAVA_JFW_JREHOME: pathToFileURL(javaHome).href };
    // A profile's extension registry is never changed while its resident is using it.
    await this.stopRuntime(runtime);
    if (runtime.unconfirmedExit) throw runtime.unconfirmedExit;
    const java = await this.runImporter(session, runtime, join(javaHome, "bin", "java"), ["-version"], job)
      .catch(importerUnavailable(signal, "The isolated Java runtime could not start."));
    const version = /(?:openjdk|java)\s+(?:version\s+)?"?(\d+)/u.exec(java.output)?.[1];
    if (!version || Number(version) < 11) {
      throw new TableDocumentError("engine-runtime-unavailable", "The isolated Java runtime does not satisfy the required version.");
    }
    const extension = await readPreviewDocumentInput(session.installation.extensionPath, signal, 1024 * 1024);
    if (createHash("sha256").update(extension).digest("hex") !== session.installation.extensionSha256) {
      throw new TableDocumentError("engine-integrity-failed", "Document importer integrity verification failed.");
    }
    const importer = join(runtime.input, "importer.oxt");
    await writeFile(importer, extension, { flag: "wx", mode: 0o400 });
    // Registration failure belongs to the optional importer runtime; other formats in this session stay usable.
    await this.runImporter(session, runtime, session.installation.unopkg,
      [`-env:UserInstallation=${pathToFileURL(runtime.profile).href}`, `-env:OSL_SOCKET_PATH=${runtime.ipc}`,
        "add", "--force", importer], job)
      .catch(importerUnavailable(signal, "Document importer registration failed in the private profile."));
    const registered = await this.runImporter(session, runtime, session.installation.unopkg,
      [`-env:UserInstallation=${pathToFileURL(runtime.profile).href}`, `-env:OSL_SOCKET_PATH=${runtime.ipc}`, "list"], job)
      .catch(importerUnavailable(signal, "Document importer registration failed in the private profile."));
    if (!registered.output.includes("H2Orestart")) throw new TableDocumentError("engine-runtime-unavailable", "Document importer did not register in the private profile.");
    await this.startResident(session, runtime, job);
    runtime.importerReady = true;
  }

  private async findJavaHome(signal: AbortSignal): Promise<string> {
    const candidates: string[] = [];
    const roots = process.platform === "darwin" ? ["/Library/Java/JavaVirtualMachines"] : ["/usr/lib/jvm", "/usr/java"];
    for (const root of roots) {
      let entries;
      try { entries = await readdir(root, { withFileTypes: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      if (entries.length > 32) throw new TableDocumentError("engine-runtime-unavailable", "System Java discovery exceeds its limit.");
      for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        candidates.push(join(root, entry.name, ...(process.platform === "darwin" ? ["Contents", "Home"] : [])));
      }
    }
    const rejected: unknown[] = [];
    for (const candidate of candidates) {
      aborted(signal);
      const home = await realpath(candidate).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!home) continue;
      const release = await lstat(join(home, "release")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!release) continue;
      if (!release.isFile() || release.isSymbolicLink() || release.size > 16_384) continue;
      const metadata = await readFile(join(home, "release"), "utf8");
      const major = /^JAVA_VERSION="(?:1\.)?(\d+)/mu.exec(metadata)?.[1];
      if (!major || Number(major) < 11) continue;
      // Discovery picks the first admitted runtime in sorted order; a user-writable link is never trusted by location.
      try {
        await assertCodexLocations([{ path: home, kind: "directory", routeKind: "native" },
          { path: join(home, "bin", "java"), kind: "executable", routeKind: "native" }]);
      } catch (cause) {
        rejected.push(cause);
        continue;
      }
      return home;
    }
    if (rejected.length > 0) {
      const unavailable = new TableDocumentError("engine-runtime-unavailable", "The system Java runtime did not pass executable admission.");
      Object.defineProperty(unavailable, "cause", { value: new AggregateError(rejected) });
      throw unavailable;
    }
    throw new TableDocumentError("engine-runtime-unavailable", "A trusted system Java runtime version 11 or newer is required for this document format.");
  }

  private async assertTemporaryBudget(root: string): Promise<void> {
    let bytes = 0;
    let entries = 0;
    const directories = [root];
    while (directories.length) {
      const directory = directories.pop()!;
      for (const name of await readdir(directory)) {
        if (++entries > ENGINE_PROCESS_LIMITS.temporaryEntries) throw failure("Document engine temporary entry limit exceeded.");
        const path = join(directory, name);
        const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (!entry) continue;
        if (!entry.isSymbolicLink() && !entry.isFile() && !entry.isDirectory() && !entry.isSocket()) {
          throw failure(`Document engine produced an unsupported temporary entry: ${path.slice(root.length + 1, root.length + 257)}.`);
        }
        // Cache links consume an entry and bytes but are never traversed; deliverables still use no-follow reads.
        if (entry.isDirectory()) directories.push(path);
        else bytes += entry.size;
        if (bytes > ENGINE_PROCESS_LIMITS.temporaryBytes) throw new TableDocumentError("parse-limit", "Document engine temporary byte limit exceeded.");
      }
    }
  }

  private async removeRuntime(runtime: SessionRuntime): Promise<void> {
    await (runtime.lastExit ? releaseManagedResources(runtime.resources, runtime.lastExit) : abandonManagedLaunch(runtime.resources))
      .catch((error: unknown) => { throw error instanceof ManagedExitUnconfirmedError ? terminationUnconfirmed() : error; });
  }

  private async stopRuntime(runtime: SessionRuntime | undefined): Promise<void> {
    if (!runtime) return;
    const processes = [...runtime.children];
    runtime.resident = undefined;
    const verdicts = await Promise.allSettled(processes.map(process => this.finishProcess(runtime, process)));
    if (runtime.unconfirmedExit) return;
    const rejected = verdicts.find(verdict => verdict.status === "rejected");
    if (rejected) throw rejected.reason;
  }

  private finishProcess(runtime: SessionRuntime, running: RunningProcess, reason = "document engine cleanup"): Promise<ConfirmedExit | undefined> {
    running.drain ??= (async () => {
      const proof = await running.exit.confirmExit(reason);
      if (!proof) {
        runtime.unconfirmedExit ??= terminationUnconfirmed();
        return undefined;
      }
      running.noteExit(proof);
      await releaseManagedResources(running.resources, proof);
      runtime.children.delete(running);
      return proof;
    })();
    return running.drain;
  }
}
