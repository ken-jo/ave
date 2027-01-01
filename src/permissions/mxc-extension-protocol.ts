import { isAbsolute, win32 as winPath } from "node:path";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { isWindowsPathAtOrUnder } from "../shared/windows-paths/containment.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { isMxcBootstrapWin32Status, MxcProcessContractError, type MxcBootstrapRefusedError, type MxcLaunchRejection } from "./mxc-extension-errors.js";
import { assertMxcExtensionRequest } from "./mxc-extension-request.js";
import { parseMxcHolderCommand } from "./mxc-holder-command.js";
import type { MxcHeldImageEntry } from "./mxc-supervisor-image-hold.js";

import { isMxcApprovedReadHoldRefusal, type MxcApprovedReadHoldRefusal } from "./plugin-directory-read-grant-types.js";

export const MXC_FRAME_MAX_BYTES = 64 * 1024;

/** Exactly the four fields of a native creation call's failure, each in the SDK's own format. */
export function isMxcLaunchRejection(value: unknown): value is MxcLaunchRejection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const launch = value as Record<string, unknown>;
  return Object.keys(launch).length === 4
    && typeof launch.code === "string" && /^[a-z_]{1,64}$/.test(launch.code) && launch.code !== "backend_unavailable"
    && typeof launch.operation === "string" && /^[!-~]{1,128}$/.test(launch.operation)
    && typeof launch.nativeCode === "string" && /^(0x[0-9a-fA-F]{1,16}|-?[0-9]{1,20})$/.test(launch.nativeCode)
    && Number.isSafeInteger(launch.ffiStatus) && launch.ffiStatus !== 0;
}
export const MXC_STREAM_CHUNK_BYTES = 32 * 1024;

/** Contract fields 1-5: what a holder's own start observed, carried on its ready frame. Nothing else is start evidence. */
export const MXC_START_EVIDENCE_FIELDS = ["installedPayloadVerified", "baseContainerReady", "exactRequestAccepted",
  "uiEnabledRuntimeStarted", "ancestorQueriesSupported"] as const;
export type MxcExtensionStartEvidence = Readonly<Record<typeof MXC_START_EVIDENCE_FIELDS[number], boolean>>;

/** What one start reported on its ready frame: the request it started and what it observed. */
export interface MxcExtensionStartRecord { readonly requestDigest: string; readonly evidence: MxcExtensionStartEvidence }

/** Names one exact request, held proxy endpoint included, so start evidence cannot stand in for another holder's start. */
export function mxcRequestDigest(request: ContainerRequest): string {
  return createHash("sha256").update(canonicalStringify(request)).digest("hex");
}

type StreamFrame = { type: "stdin" | "stdout" | "stderr"; data: string };
type ControlFrame = { type: "stdin-end" | "stop" | "spawning" };
type CreatingFrame = { type: "creating"; imageChain?: readonly MxcHeldImageEntry[]; originalImageChain?: readonly MxcHeldImageEntry[] };
type WindowsExtensionReleaseFrame = { type: "spawn-authorized"; releasePath?: string; releaseDigest?: string; command?: MxcReleasedCommand };
type StoppedFrame = { type: "stopped"; spawnPendingAtCancellation: boolean };
type NativeCreatedFrame = { type: "native-created"; id: number; processHandle: string };
type NativeObservedFrame = { type: "native-observed"; id: number };
export interface MxcSealedDependencyPin {
  readonly root: string;
  readonly image: string;
  readonly treeDigest: string;
  readonly executables: readonly string[];
}

export function isMxcSealedDependencyPin(value: unknown, image: string | undefined): value is MxcSealedDependencyPin {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 4 || !image) return false;
  const pin = value as MxcSealedDependencyPin;
  return pin.image === image && typeof pin.root === "string" && winPath.normalize(pin.root) === pin.root
    && /^[a-zA-Z]:\\.*\\runtime\\plugin-deps\\[a-z0-9][a-z0-9._-]{0,127}\\[a-z][a-z0-9_]{0,31}\\[a-f0-9]{64}$/u.test(pin.root)
    && typeof pin.treeDigest === "string" && /^[a-f0-9]{64}$/u.test(pin.treeDigest)
    && Array.isArray(pin.executables) && pin.executables.length <= 32
    && pin.executables.every(path => typeof path === "string"
      && path.split("/").every(part => part && !/[<>:"\\|?*]|[. ]$/u.test(part)))
    && pin.executables.some(path => winPath.join(pin.root, path) === image);
}

export interface MxcWorkerImagePin {
  sealedDependency?: MxcSealedDependencyPin;
  managedPythonImage?: string;
  managedPythonImageSha256?: string;
  /** `node` or `bun` from the host's PATH. It has no protected install; the mapped image ID is still checked. */
  pathRuntimeImage?: string;
}
type StartFrame = { type: "start"; request: ContainerRequest } & MxcWorkerImagePin;
/** The staged cwd's realpath and its stat dev and inode, as decimal strings: the bigints a JSON frame can carry. */
/** What a waiting shell runs, and its time limit from the release on (0 for none). */
export interface MxcReleasedCommand { readonly commandLine: string; readonly timeoutMs: number }
/** The longest command a release carries; a longer one starts a shell of its own. */
const MXC_RELEASED_COMMAND_MAX_BYTES = 32 * 1024;
type MxcShellCwdIdentity = { realpath: string; dev: string; ino: string };
type ShellStartFrame = { type: "shell-start"; requestPath: string; requestSha256: string; cwdIdentity: MxcShellCwdIdentity; awaitsCommand?: true };
/** The workload checked its inherited cwd and waits for the host's grant (`spawn-authorized`) before user code runs. */
type ShellCwdVerifiedFrame = { type: "shell-cwd-verified" };
type ShellReadyFrame = { type: "shell-ready"; id: number };
type ReadyFrame = { type: "ready"; id: number; nodeVersion: string; nativeModules: string[]; nativeModuleCount: number; nativeModulesTruncated: boolean; ownerHandle: string;
  requestDigest: string; startEvidence: MxcExtensionStartEvidence };
type ExitFrame = { type: "exit"; exitCode: number; timedOut: boolean };
type FailureFrame = { type: "error"; message: string } & (
  { code: "contract" | "integrity" | "capability-unavailable" | "cleanup-unverified" | "supervisor-lost" | "cwd-changed"; backendLoss?: "extension" | "common" }
  | { code: "image-path-unverified" }
  | { code: "install-acl-weak" }
  | { code: "managed-python-unverified" }
  | { code: "dependency-seal-mismatch" }
  | { code: MxcApprovedReadHoldRefusal; backendLoss?: never }
  | { code: "start-refused"; sdkCode?: string }
  | { code: "launch-rejected"; launch: MxcLaunchRejection }
  | Pick<MxcBootstrapRefusedError, "code" | "win32Status">
);
export type MxcStreamFrame = (StreamFrame | ControlFrame | CreatingFrame | WindowsExtensionReleaseFrame | StoppedFrame | NativeCreatedFrame | NativeObservedFrame | StartFrame | ReadyFrame | ShellStartFrame | ShellCwdVerifiedFrame | ShellReadyFrame | ExitFrame | FailureFrame) & {
  version: 1;
  generation: string;
  sequence: number;
};

export type MxcFrameProtocol = "shell" | "windows-extension";

function overlapsDependency(path: string, root: string): boolean {
  return isWindowsPathAtOrUnder(path, root) || isWindowsPathAtOrUnder(root, path);
}

export function isReleasableCommand(commandLine: string): boolean {
  return commandLine.length > 0 && !commandLine.includes("\0") && Buffer.byteLength(JSON.stringify(commandLine)) <= MXC_RELEASED_COMMAND_MAX_BYTES;
}

function validateReleasedCommand(value: unknown): void {
  const command = value as Partial<MxcReleasedCommand> | null;
  if (!command || typeof command !== "object" || Object.keys(command).length !== 2
    || typeof command.commandLine !== "string" || !isReleasableCommand(command.commandLine)
    || typeof command.timeoutMs !== "number" || !Number.isSafeInteger(command.timeoutMs) || command.timeoutMs < 0 || command.timeoutMs > 0x7fffffff) {
    throw new MxcProcessContractError("Invalid released shell command");
  }
}

function validateFrame(value: unknown, generation: string, sequence: number, protocol: MxcFrameProtocol): asserts value is MxcStreamFrame {
  const fail = (): never => { throw new MxcProcessContractError("Invalid supervisor frame"); };
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  if (!/^[a-f0-9]{64}$/.test(generation) || !Number.isSafeInteger(sequence) || sequence < 0) fail();
  const frame = value as Record<string, unknown>;
  if (frame.version !== 1 || frame.generation !== generation || frame.sequence !== sequence) fail();
  let fields: string[];
  switch (frame.type) {
    case "stdin": case "stdout": case "stderr":
      if (typeof frame.data !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(frame.data)
        || Buffer.byteLength(frame.data, "base64") > MXC_STREAM_CHUNK_BYTES) fail();
      fields = ["data"];
      break;
    case "stdin-end": case "stop": case "spawning": fields = []; break;
    case "creating": {
      fields = [];
      if (protocol !== "windows-extension") break;
      const validChain = (chain: unknown): boolean => Array.isArray(chain) && chain.length >= 2
        && !chain.some(entry => !entry || typeof entry !== "object" || Object.keys(entry).length !== 2
          || typeof entry.path !== "string" || !/^[a-z]:\\/iu.test(entry.path) || entry.path.includes("\0")
          || typeof entry.identity !== "string" || !/^[a-f0-9]{48}$/u.test(entry.identity));
      if (!validChain(frame.imageChain) || (frame.originalImageChain !== undefined && !validChain(frame.originalImageChain))) fail();
      fields = ["imageChain", "originalImageChain"];
      break;
    }
    case "spawn-authorized":
      fields = ["command"];
      if (protocol !== "windows-extension") {
        if (Object.hasOwn(frame, "command")) validateReleasedCommand(frame.command);
        break;
      }
      if (frame.releasePath !== undefined || frame.releaseDigest !== undefined) {
        if (typeof frame.releasePath !== "string" || frame.releasePath.length > 32768 || frame.releasePath.includes("\0")
          || typeof frame.releaseDigest !== "string" || !/^[a-f0-9]{64}$/u.test(frame.releaseDigest)) fail();
      }
      fields = ["releasePath", "releaseDigest"];
      break;
    case "native-created":
      if (typeof frame.processHandle !== "string" || !/^[1-9][0-9]{0,19}$/.test(frame.processHandle)
        || BigInt(frame.processHandle) >= 18446744073709551615n) fail();
      // Both receipts carry the actual 32-bit native PID.
      if (!Number.isSafeInteger(frame.id) || (frame.id as number) <= 0 || (frame.id as number) > 0xffffffff) fail();
      fields = ["id", "processHandle"];
      break;
    case "native-observed":
      if (!Number.isSafeInteger(frame.id) || (frame.id as number) <= 0 || (frame.id as number) > 0xffffffff) fail();
      fields = ["id"];
      break;
    case "stopped":
      if (typeof frame.spawnPendingAtCancellation !== "boolean") fail();
      fields = ["spawnPendingAtCancellation"];
      break;
    case "start":
      assertMxcExtensionRequest(frame.request);
      if (frame.request.containment?.type === "processcontainer" && frame.request.containment.config?.filesystem?.enumeratePaths?.length
        && !Object.hasOwn(frame, "pathRuntimeImage")) fail();
      fields = ["request"];
      if (Object.hasOwn(frame, "sealedDependency")) {
        const pin = frame.sealedDependency;
        if (protocol !== "windows-extension" || Object.hasOwn(frame, "managedPythonImage")
          || !isMxcSealedDependencyPin(pin, parseMxcHolderCommand(frame.request.command)?.originalImage)
          || !frame.request.filesystem.readonlyPaths.some(path => winPath.relative(path, pin.root) === "")
          || frame.request.filesystem.readwritePaths.some(path => overlapsDependency(path, pin.root))) fail();
        fields.push("sealedDependency");
      }
      if (Object.hasOwn(frame, "managedPythonImage")) {
        const inner = parseMxcHolderCommand(frame.request.command)?.originalImage;
        if (protocol !== "windows-extension" || inner === undefined || frame.managedPythonImage !== inner
          || typeof frame.managedPythonImageSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(frame.managedPythonImageSha256)) fail();
        fields.push("managedPythonImage", "managedPythonImageSha256");
      }
      if (Object.hasOwn(frame, "pathRuntimeImage")) {
        const holder = parseMxcHolderCommand(frame.request.command);
        const image = holder?.originalImage;
        if (protocol !== "windows-extension" || image === undefined || frame.pathRuntimeImage !== image || holder?.ownerApprovedMcp
          || !/\\(?:node|bun)\.exe$/iu.test(image)
          || Object.hasOwn(frame, "sealedDependency") || Object.hasOwn(frame, "managedPythonImage")
          || !frame.request.filesystem.readonlyPaths.some(path => winPath.relative(path, winPath.dirname(image)) === "")
          || frame.request.filesystem.readwritePaths.some(path => overlapsDependency(path, winPath.dirname(image)))) fail();
        fields.push("pathRuntimeImage");
      }
      break;
    case "shell-start":
      if (typeof frame.requestPath !== "string" || frame.requestPath.length > 32768
        || !isAbsolute(frame.requestPath) || frame.requestPath.includes("\0")
        || typeof frame.requestSha256 !== "string" || !/^[a-f0-9]{64}$/.test(frame.requestSha256)) fail();
      validateShellCwdIdentity(frame.cwdIdentity);
      if (Object.hasOwn(frame, "awaitsCommand") && frame.awaitsCommand !== true) fail();
      fields = ["requestPath", "requestSha256", "cwdIdentity", "awaitsCommand"];
      break;
    case "shell-cwd-verified": fields = []; break;
    case "shell-ready":
      if (!Number.isSafeInteger(frame.id) || (frame.id as number) <= 0 || (frame.id as number) > 0xffffffff) fail();
      fields = ["id"];
      break;
    case "ready":
      if (!Number.isSafeInteger(frame.id) || (frame.id as number) <= 0 || typeof frame.nodeVersion !== "string" || frame.nodeVersion.length > 64
        || !Array.isArray(frame.nativeModules) || frame.nativeModules.length > 256
        || frame.nativeModules.some((entry) => typeof entry !== "string" || entry.length > 32768)
        || !Number.isSafeInteger(frame.nativeModuleCount) || (frame.nativeModuleCount as number) < frame.nativeModules.length
        || frame.nativeModulesTruncated !== ((frame.nativeModuleCount as number) > frame.nativeModules.length)
        || typeof frame.ownerHandle !== "string" || !/^[1-9][0-9]{0,19}$/.test(frame.ownerHandle)
        || BigInt(frame.ownerHandle) > 18446744073709551615n) fail();
      // Explicit start evidence: exactly fields 1-5 as booleans. A frame without them, or one claiming any other field, is refused.
      if (typeof frame.requestDigest !== "string" || !/^[a-f0-9]{64}$/.test(frame.requestDigest)
        || !frame.startEvidence || typeof frame.startEvidence !== "object" || Array.isArray(frame.startEvidence)
        || Object.keys(frame.startEvidence).length !== MXC_START_EVIDENCE_FIELDS.length
        || MXC_START_EVIDENCE_FIELDS.some((field) => typeof (frame.startEvidence as Record<string, unknown>)[field] !== "boolean")) fail();
      fields = ["id", "nodeVersion", "nativeModules", "nativeModuleCount", "nativeModulesTruncated", "ownerHandle", "requestDigest", "startEvidence"];
      break;
    case "exit":
      if (!Number.isInteger(frame.exitCode) || typeof frame.timedOut !== "boolean") fail();
      fields = ["exitCode", "timedOut"];
      break;
    case "error": {
      const code = frame.code;
      if (typeof code !== "string"
        || (!["contract", "integrity", "capability-unavailable", "cleanup-unverified", "supervisor-lost", "start-refused", "cwd-changed", "launch-rejected", "image-path-unverified", "install-acl-weak", "managed-python-unverified", "dependency-seal-mismatch", "bootstrap-refused"].includes(code) && !isMxcApprovedReadHoldRefusal(code))
        || typeof frame.message !== "string" || frame.message.length > 1024) fail();
      fields = ["code", "message"];
      if (code === "launch-rejected") {
        if (protocol !== "windows-extension" || !isMxcLaunchRejection(frame.launch)) fail();
        fields.push("launch");
      } else if (code === "bootstrap-refused") {
        if (protocol !== "windows-extension" || !isMxcBootstrapWin32Status(frame.win32Status)) fail();
        fields.push("win32Status");
      } else if (code === "image-path-unverified" || code === "install-acl-weak" || code === "managed-python-unverified"
        || code === "dependency-seal-mismatch"
        || isMxcApprovedReadHoldRefusal(code)) {
        if (protocol !== "windows-extension") fail();
      } else if (code === "start-refused") {
        if (Object.hasOwn(frame, "sdkCode") && (typeof frame.sdkCode !== "string" || !/^[a-z_]{1,64}$/.test(frame.sdkCode))) fail();
        fields.push("sdkCode");
      } else if (protocol === "windows-extension") {
        if (frame.backendLoss !== undefined && frame.backendLoss !== "extension" && frame.backendLoss !== "common") fail();
        fields.push("backendLoss");
      }
      break;
    }
    default: return fail();
  }
  const allowed = new Set(["version", "generation", "sequence", "type", ...fields]);
  if (Object.keys(frame).some((key) => !allowed.has(key))) fail();
}

function validateShellCwdIdentity(value: unknown): void {
  const fail = (): never => { throw new MxcProcessContractError("Invalid supervisor frame"); };
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const identity = value as Record<string, unknown>;
  if (Object.keys(identity).length !== 3 || typeof identity.realpath !== "string" || identity.realpath.length > 32768
    || !isAbsolute(identity.realpath) || identity.realpath.includes("\0")
    || typeof identity.dev !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/u.test(identity.dev)
    || typeof identity.ino !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/u.test(identity.ino)) fail();
}

type ChannelDirection = "host" | "supervisor";
const MAC_BYTES = 32;
function authenticate(body: Buffer, key: Buffer, direction: ChannelDirection): Buffer {
  if (key.length !== MAC_BYTES) throw new MxcProcessContractError("Invalid supervisor channel key");
  return createHmac("sha256", key).update(direction).update(body).digest();
}

export function encodeMxcFrame(frame: MxcStreamFrame, key: Buffer, direction: ChannelDirection, protocol: MxcFrameProtocol = "shell"): Buffer {
  validateFrame(frame, frame.generation, frame.sequence, protocol);
  const body = Buffer.from(JSON.stringify(frame));
  if (body.length + MAC_BYTES > MXC_FRAME_MAX_BYTES) throw new MxcProcessContractError("Supervisor frame exceeds limit");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length + MAC_BYTES);
  return Buffer.concat([header, body, authenticate(body, key, direction)]);
}

export function assertMxcStartFrameEncodable(request: ContainerRequest): void {
  encodeMxcFrame({ version: 1, generation: "0".repeat(64), sequence: 0, type: "start", request },
    Buffer.alloc(32), "host", "windows-extension");
}

/** Consume frames synchronously; the transport must await downstream drain before reading again. */
export class MxcFrameDecoder {
  private header = Buffer.alloc(4);
  private headerBytes = 0;
  private body = Buffer.alloc(0);
  private bodyBytes = 0;
  private sequence = 0;
  private failed = false;

  constructor(private readonly generation: string, private readonly key: Buffer, private readonly direction: ChannelDirection,
    private readonly protocol: MxcFrameProtocol = "shell") {
    if (key.length !== MAC_BYTES) throw new MxcProcessContractError("Invalid supervisor channel key");
    if (!/^[a-f0-9]{64}$/.test(generation)) throw new MxcProcessContractError("Invalid supervisor generation");
  }

  *read(chunk: Buffer): Generator<MxcStreamFrame> {
    if (this.failed) throw new MxcProcessContractError("Supervisor decoder is closed");
    try {
      let offset = 0;
      while (offset < chunk.length) {
        if (this.headerBytes < 4) {
          const count = Math.min(4 - this.headerBytes, chunk.length - offset);
          chunk.copy(this.header, this.headerBytes, offset, offset + count);
          this.headerBytes += count;
          offset += count;
          if (this.headerBytes !== 4) continue;
          const size = this.header.readUInt32BE();
          if (size <= MAC_BYTES || size > MXC_FRAME_MAX_BYTES) throw new MxcProcessContractError("Supervisor frame exceeds limit");
          this.body = Buffer.alloc(size);
        }
        const count = Math.min(this.body.length - this.bodyBytes, chunk.length - offset);
        chunk.copy(this.body, this.bodyBytes, offset, offset + count);
        this.bodyBytes += count;
        offset += count;
        if (this.bodyBytes !== this.body.length) continue;
        const body = this.body.subarray(0, -MAC_BYTES);
        if (!timingSafeEqual(this.body.subarray(-MAC_BYTES), authenticate(body, this.key, this.direction))) {
          throw new MxcProcessContractError("Supervisor authentication failed");
        }
        const frame: unknown = JSON.parse(body.toString("utf8"));
        validateFrame(frame, this.generation, this.sequence, this.protocol);
        this.sequence += 1;
        this.headerBytes = 0;
        this.bodyBytes = 0;
        this.body = Buffer.alloc(0);
        yield frame;
      }
    } catch (cause) {
      this.failed = true;
      if (cause instanceof MxcProcessContractError) throw cause;
      throw new MxcProcessContractError("Malformed supervisor frame", { cause });
    }
  }

  end(): void {
    if (this.failed || this.headerBytes || this.bodyBytes) throw new MxcProcessContractError("Truncated supervisor stream");
    this.failed = true;
  }
}


/** Bound selected-first diagnostics only; the caller must first audit the entire snapshot. */
export function mxcModuleDiagnostics(modules: readonly string[]): Pick<ReadyFrame, "nativeModules" | "nativeModuleCount" | "nativeModulesTruncated"> {
  const nativeModules: string[] = [];
  let bytes = 2;
  const selected = (file: string): boolean => ["mxc_ffi.dll", "wslcsdk.dll", "koffi.node"].includes(winPath.basename(file).toLowerCase());
  const ordered = [...modules.filter(selected), ...modules.filter((file) => !selected(file))];
  for (const file of ordered) {
    const size = Buffer.byteLength(JSON.stringify(file)) + 1;
    if (nativeModules.length >= 256 || bytes + size > 16 * 1024) break;
    nativeModules.push(file); bytes += size;
  }
  return { nativeModules, nativeModuleCount: modules.length, nativeModulesTruncated: nativeModules.length < modules.length };
}
