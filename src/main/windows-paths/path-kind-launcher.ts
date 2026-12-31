import { execFile } from "node:child_process";
import { accessSync, readFileSync, statSync } from "node:fs";
import { access } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { lockWindowsExecutable, lockWindowsExecutableAsync, WindowsExecutableError } from "../../../scripts/lib/windows-locked-executable.mjs";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import { decodeWindowsNativeReply, runWindowsNative } from "../../shared/windows-native-host.js";
import { RESTART, WindowsPathKindHelperMissingError, windowsPathKindHelperUnavailable } from "../../shared/windows-paths/path-kind-errors.js";
import { windowsQueryCore } from "./query-core.js";
import { getHostResources } from "../host-resources.js";
import { execProcessSync, spawnProcessSync } from "../../shared/sync-process.js";

export { isWindowsPathKindHelperUnavailable, WindowsPathKindHelperMissingError, windowsPathKindHelperUnavailable } from "../../shared/windows-paths/path-kind-errors.js";

// The signing-stable image digest of the helper built with this bundle; packaging requires the shipped helper to match.
declare const __AVE_WINDOWS_PATH_KIND_SHA256__: string | null;
declare const __AVE_WINDOWS_OWNER_CLAIM_SHA256__: string | null;

// The helper's one answer about a drive: the OS has no mapping for it (native/windows-path-kind/README.md).
const EXIT_NO_MAPPING = 1;

// What to do when the helper is broken: it ships with Ave, so the install is incomplete.
const REPAIR = "Reinstall Ave; in a development checkout, build it with bun run build:windows-path-kind.";

const WINDOWS_SERVICING_KEY = String.raw`HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion`;

export function queryWindowsServicingValue(name: "DisplayVersion" | "CurrentBuildNumber" | "UBR"): string {
  return execProcessSync(win32SystemBinary("reg.exe"), ["query", WINDOWS_SERVICING_KEY, "/v", name, "/reg:64"], {
    timeout: TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs,
  }).toString("utf8");
}

/** Where the helper ships inside the host resources folder `resourcePath`; it may be missing from an incomplete install. */
export function windowsPathKindHelperIn(resourcePath: string): string {
  return join(resourcePath, "windows-path-kind", process.arch, "ave-path-kind.exe");
}

export function resolveWindowsPathKindHelper(resourcePath = getHostResources().resourcePath): string {
  const binary = windowsPathKindHelperIn(resourcePath);
  try {
    accessSync(binary);
  } catch (error) {
    throw helperOpenFailure(error);
  }
  verifyWindowsPathKindHelper(resourcePath);
  return binary;
}

let windowsOemCodePage: Promise<number | undefined> | undefined;

export function queryWindowsOemCodePage(): Promise<number | undefined> {
  windowsOemCodePage ??= readWindowsOemCodePage().catch(() => undefined);
  return windowsOemCodePage;
}

async function readWindowsOemCodePage(): Promise<number> {
  runWindowsNative(() => undefined);
  const owner = windowsQueryCore();
  if (owner) {
    const ms = TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs;
    return Number(await owner.query("oemCodePage", undefined, ms, () => helperTimeout("The Windows OEM code page query", ms)));
  }
  const binary = windowsPathKindHelperIn(getHostResources().resourcePath);
  const signal = AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs);
  const executable = pinned() ? await lockWindowsExecutableAsync(binary, () => signal.throwIfAborted()) : undefined;
  try {
    if (executable === undefined) await access(binary);
    else assertBuiltHelper(executable.bytes);
    return new Promise((resolve, reject) => {
      execFile(executable?.path ?? binary, ["--oem-code-page"], {
        encoding: "utf8", windowsHide: true, signal, maxBuffer: 1024,
      }, (error, stdout) => error ? reject(error) : resolve(Number(stdout.trim())));
    });
  } finally {
    executable?.close();
  }
}

/**
 * Dispatch synchronously while the file and its parents are held. An async child is opened before spawn returns.
 * Do not start child processes from a worker thread on Windows: such a child can inherit this call's pipe, and the synchronous call
 * then waits until that child ends.
 */
export function withWindowsPathKindHelper<T>(launch: (helper: string, identify?: () => string) => T, resourcePath = getHostResources().resourcePath): T {
  if (!pinned()) {
    const helper = resolveWindowsPathKindHelper(resourcePath);
    return launch(helper, () => {
      const { dev, ino, ctimeNs } = statSync(helper, { bigint: true });
      return `${dev}:${ino}:${ctimeNs}`;
    });
  }
  return withPinnedWindowsHelper(windowsPathKindHelperIn(resourcePath), __AVE_WINDOWS_PATH_KIND_SHA256__, launch, true);
}

/**
 * Hold a fresh image lock until `launch` settles. Open it off-thread by default. Drive inspections
 * can synchronously reopen a matching idle pin without extending the previous lock's lifetime.
 * `signal` abandons a lock that has not returned; a lock that completes later is closed at once.
 */
export async function withWindowsPathKindHelperAsync<T>(launch: (helper: string, identify?: () => string) => Promise<T>, signal: AbortSignal,
  resourcePath = getHostResources().resourcePath, mode: "async" | "overlap-idle" = "async"): Promise<T> {
  signal.throwIfAborted();
  if (!pinned()) return withWindowsPathKindHelper(launch, resourcePath);
  const binary = windowsPathKindHelperIn(resourcePath);
  const previous = pathKindPin;
  if (mode === "overlap-idle" && previous?.idle && previous.binary === binary && previous.digest === __AVE_WINDOWS_PATH_KIND_SHA256__) {
    // The drive query already owns a verified image. Take a separate, fresh lock on every
    // component while the old image is still held. Only identical locked images omit a rehash.
    let current: ReturnType<typeof lockWindowsExecutable>;
    try { current = lockWindowsExecutable(binary, previous); }
    catch (error) { throw helperOpenFailure(error); }
    try {
      if (current.bytes !== undefined) assertBuiltHelper(current.bytes);
      signal.throwIfAborted();
      return await launch(current.path, current.identity);
    } finally { current.close(); }
  }
  const locking = lockWindowsExecutableAsync(binary, () => signal.throwIfAborted());
  const abandoned = new Promise<never>((_, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  let executable: Awaited<typeof locking>;
  try {
    executable = await Promise.race([locking, abandoned]);
  } catch (error) {
    void locking.then(late => late.close(), () => {});
    if (signal.aborted) throw signal.reason;
    throw helperOpenFailure(error);
  }
  try {
    assertBuiltHelper(executable.bytes);
    return await launch(executable.path, executable.identity);
  } finally {
    executable.close();
  }
}

declare const __AVE_WINDOWS_PATH_FACTS_SHA256__: string | null;

/** A bundled host must lock the exact library and every parent until the loader has mapped the verified image. */
export function withWindowsFactsLibrary<T>(helper: string, load: (path: string) => T): T {
  const binary = join(dirname(helper), "ave_path_facts.dll");
  if (typeof __AVE_WINDOWS_PATH_FACTS_SHA256__ === "undefined" && !pinned()) return load(binary);
  if (typeof __AVE_WINDOWS_PATH_FACTS_SHA256__ !== "string") throw windowsPathKindHelperUnavailable("Missing Windows path library digest");
  return withPinnedWindowsHelper(binary, __AVE_WINDOWS_PATH_FACTS_SHA256__, load);
}

export function withWindowsOwnerClaimHelper<T>(launch: (helper: string) => T): T {
  const binary = join(getHostResources().resourcePath, "windows-path-kind", process.arch, "ave-owner-claim.exe");
  if (typeof __AVE_WINDOWS_OWNER_CLAIM_SHA256__ === "undefined") return launch(binary);
  return withPinnedWindowsHelper(binary, __AVE_WINDOWS_OWNER_CLAIM_SHA256__, launch);
}

type HelperPin = Pick<ReturnType<typeof lockWindowsExecutable>, "path" | "identity" | "close"> & {
  binary: string;
  digest: string | null;
  idle?: boolean;
  systemDirectory?: string;
};
let pathKindPin: HelperPin | undefined;

function retirePathKindPin(): void {
  // A nested acquisition may displace an active pin. Its dispatch still owns the entire chain.
  if (pathKindPin?.idle) pathKindPin.close();
  pathKindPin = undefined;
}

export const _releaseWindowsHelperPinsForTest = retirePathKindPin;

function withPinnedWindowsHelper<T>(binary: string, digest: string | null, launch: (helper: string, identify?: () => string) => T, retain = false): T {
  const pin = retain ? pathKindPin : undefined;
  const previous = pin?.binary === binary && pin.digest === digest ? pin : undefined;
  let executable: ReturnType<typeof lockWindowsExecutable>;
  try {
    // Overlap the two image locks so a verified file is never writable during handoff.
    executable = previous ? lockWindowsExecutable(binary, previous) : lockWindowsExecutable(binary);
  } catch (error) {
    throw helperOpenFailure(error);
  } finally {
    if (pin) retirePathKindPin();
  }
  try {
    const { path, identity, close, bytes } = executable;
    if (bytes !== undefined || !previous) assertBuiltHelper(bytes, digest);
    if (retain) {
      pathKindPin = { binary, digest, path, identity, close,
        systemDirectory: bytes === undefined ? previous?.systemDirectory : undefined };
    }
    return launch(path, identity);
  } finally {
    // Holding a directory without write sharing blocks unrelated atomic renames inside it.
    if (pathKindPin?.close === executable.close) {
      executable.releaseParents();
      pathKindPin.idle = true;
    } else executable.close();
  }
}

// Unbundled source modules under unit tests carry no pin.
const pinned = (): boolean => typeof __AVE_WINDOWS_PATH_KIND_SHA256__ !== "undefined";

function assertBuiltHelper(bytes: Buffer | undefined, expected = __AVE_WINDOWS_PATH_KIND_SHA256__): void {
  let digest: string | undefined;
  try {
    digest = bytes && windowsPeImageDigest(bytes);
  } catch {
    digest = undefined;
  }
  if (digest === undefined || digest !== expected) {
    throw windowsPathKindHelperUnavailable(`Windows folder classifier does not match this build of Ave. ${REPAIR}`);
  }
}

/** Packaged, system-directory and checkout helpers alike must carry the image this bundle was built with. */
export function verifyWindowsPathKindHelper(resourcePath: string): void {
  if (!pinned()) return;
  let bytes: Buffer;
  try {
    bytes = readFileSync(windowsPathKindHelperIn(resourcePath));
  } catch (error) {
    throw helperOpenFailure(error);
  }
  assertBuiltHelper(bytes);
}

function helperOpenFailure(error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") return new WindowsPathKindHelperMissingError();
  const detail = error instanceof WindowsExecutableError ? ` ${error.message}.` : typeof code === "string" ? ` (${code}).` : ".";
  return windowsPathKindHelperUnavailable(`Windows folder classifier could not be opened${detail} ${RESTART}`);
}

/** A child killed at its deadline: the sync spawns report ETIMEDOUT; `execFile` sets `killed` with no code (an output overrun has one). */
export function isWindowsPathKindHelperTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, killed } = error as { code?: unknown; killed?: unknown };
  return code === "ETIMEDOUT" || (killed === true && (code === null || code === undefined));
}

function helperTimeout(what: string, ms: number): NodeJS.ErrnoException {
  return windowsPathKindHelperUnavailable(`${what} did not answer within ${ms} ms`, "ETIMEDOUT");
}

export async function queryWindowsDocumentsDirectory(signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return withWindowsPathKindHelper(helper => new Promise((resolve, reject) => {
    execFile(helper, ["--documents-directory"], {
      windowsHide: true, timeout: TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs, encoding: "buffer", maxBuffer: 128 * 1024, signal,
    }, (error, stdout) => {
      try {
        signal?.throwIfAborted();
        if (error && isWindowsPathKindHelperTimeout(error)) throw helperTimeout("The Windows Documents lookup", TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs);
        if (error) throw error;
        resolve(decodeWindowsNativeReply(stdout).replace(/\r?\n$/u, ""));
      } catch (cause) {
        reject(cause);
      }
    });
  }));
}

// QueryDosDeviceW opens nothing on the drive; no-mapping is a classification, while helper failure is a broken-install error.
// See multi-source-git-marketplace.md 짠18.4.1 for the path contract.
export async function queryDosDevice(drive: string): Promise<string | null> {
  if (process.platform !== "win32") throw new Error("the folder classifier requires Windows");
  if (!/^[A-Za-z]:$/u.test(drive)) throw new Error(`not a drive letter: ${drive}`);
  const owner = windowsQueryCore();
  if (owner) {
    const ms = TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs;
    return owner.query("dosDevice", drive, ms, () => helperTimeout(`the Windows folder classifier for ${drive}`, ms));
  }
  return withWindowsPathKindHelper(helper => new Promise((resolve, reject) => {
    execFile(helper, [drive], { windowsHide: true, timeout: TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs, encoding: "buffer" }, (error, stdout, stderr) => {
      try {
        // A slow start is no broken install: a restart, not a reinstall, recovers it. Partial output is not read.
        if (error && isWindowsPathKindHelperTimeout(error)) {
          reject(helperTimeout(`the Windows folder classifier for ${drive}`, TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs));
          return;
        }
        const reply = decodeWindowsNativeReply(stdout);
        const diagnostics = decodeWindowsNativeReply(stderr);
        if (error) {
          // A numeric code is the helper's exit status; a string one (ENOENT, EACCES) is a launch failure.
          if (error.code === EXIT_NO_MAPPING && !error.killed) {
            resolve(null);
            return;
          }
          // The spawn error's message and fields name the install path, so only its code is kept.
          if (typeof error.code === "string") {
            reject(windowsPathKindHelperUnavailable(`the Windows folder classifier for ${drive} could not start (${error.code}). ${RESTART}`));
            return;
          }
          const detail = diagnostics.trim();
          reject(new Error(`the Windows folder classifier failed for ${drive}${detail ? `: ${detail}` : ` (exit ${error.code ?? error.signal ?? "unknown"})`}. ${REPAIR}`));
          return;
        }
        const mapping = reply.replace(/\r?\n$/u, "");
        if (mapping.length === 0 || /[\r\n]/u.test(mapping)) {
          reject(new Error(`the Windows folder classifier answered ${JSON.stringify(reply)} for ${drive}, not one mapping. ${REPAIR}`));
          return;
        }
        resolve(mapping);
      } catch (cause) {
        reject(cause);
      }
    });
  }));
}

// The helper asks the OS directly; environment variables cannot choose a system verifier.
export async function queryWindowsSystemDirectory(timeout: number = TOOL_TIMEOUT_POLICY.globalCeilingMs, deadline?: number): Promise<string> {
  if (process.platform !== "win32") throw new Error("Windows system directory query requires Windows");
  const { resourcePath } = getHostResources();
  const isPinned = pinned();
  const timeoutAt = isPinned ? performance.now() + timeout : Infinity;
  const expiresAt = Math.min(timeoutAt, deadline ?? Infinity);
  const expired = () => deadline !== undefined && deadline <= timeoutAt
    ? new DOMException("Windows system directory query timed out", "TimeoutError")
    : helperTimeout("The Windows system directory query", timeout);
  const remaining = () => {
    const ms = Math.min(timeout, expiresAt - performance.now());
    if (ms <= 0) throw expired();
    return Math.ceil(ms);
  };
  const budget = remaining();
  const owner = windowsQueryCore();
  if (owner) {
    const directory = await owner.query("systemDirectory", undefined, budget, expired);
    if (directory === null) throw new Error("Windows system directory unavailable");
    return validateWindowsSystemDirectory(directory);
  }
  const launch = (helper: string, childTimeout: number) => new Promise<string>((resolve, reject) => {
    execFile(helper, ["--system-directory"], {
      ...windowsSystemDirectorySpawnOptions(helper), timeout: childTimeout, encoding: "buffer",
    }, (error, stdout, stderr) => {
      if (error && isWindowsPathKindHelperTimeout(error)) {
        reject(helperTimeout("The Windows system directory query", timeout));
        return;
      }
      if (error || stderr.length > 0) {
        reject(new Error(`Windows system directory query failed. ${REPAIR}`, { cause: error ?? undefined }));
        return;
      }
      try {
        resolve(parseWindowsSystemDirectory(stdout));
      } catch (cause) {
        reject(cause);
      }
    });
  });
  const helper = windowsPathKindHelperIn(resourcePath);
  if (isPinned) {
    const cancellation = new AbortController();
    const checkDeadline = () => {
      cancellation.signal.throwIfAborted();
      return remaining();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const preparationTimeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = expired();
        cancellation.abort(error);
        reject(error);
      }, budget);
    });
    const prepareAndLaunch = async () => {
      const executable = await lockWindowsExecutableAsync(helper, checkDeadline).catch((error: unknown) => {
        checkDeadline();
        throw helperOpenFailure(error);
      });
      try {
        checkDeadline();
        assertBuiltHelper(executable.bytes);
        const spawnTimeout = checkDeadline();
        clearTimeout(timer);
        return launch(executable.path, spawnTimeout);
      } finally {
        executable.close();
      }
    };
    try {
      return await Promise.race([prepareAndLaunch(), preparationTimeout]);
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    await access(helper);
  } catch (error) {
    throw helperOpenFailure(error);
  }
  return launch(helper, remaining());
}

export function queryWindowsSystemDirectorySync(): string {
  if (process.platform !== "win32") throw new Error("Windows system directory query requires Windows");
  return withWindowsPathKindHelper(helper => {
    // Only the OS directory is boot-stable. The caller still proves the command image at each use.
    const pin = pinned() && pathKindPin?.path === helper ? pathKindPin : undefined;
    if (pin?.systemDirectory) return pin.systemDirectory;
    const options = windowsSystemDirectorySpawnOptions(helper);
    const result = spawnProcessSync(helper, ["--system-directory"], options);
    if (isWindowsPathKindHelperTimeout(result.error)) throw helperTimeout("The Windows system directory query", options.timeout);
    if (result.error || result.status !== 0 || result.stderr.length > 0) {
      throw new Error(`Windows system directory query failed. ${REPAIR}`, { cause: result.error });
    }
    const path = parseWindowsSystemDirectory(result.stdout);
    if (pin) pin.systemDirectory = path;
    return path;
  });
}

export function windowsSystemDirectorySpawnOptions(helper: string) {
  return {
    cwd: dirname(helper), windowsHide: true, shell: false,
    // Explicit values block parent defaults injected during child creation. NODE_OPTIONS is left alone: the helper is native and Ave never runs under Node's --permission model.
    env: {
      HOMEDRIVE: "", HOMEPATH: "", LOGONSERVER: "", PATH: "", SYSTEMDRIVE: "", SYSTEMROOT: "",
      TEMP: "", USERDOMAIN: "", USERNAME: "", USERPROFILE: "", WINDIR: "", NODE_V8_COVERAGE: "",
    },
    timeout: TOOL_TIMEOUT_POLICY.projectGitQueryMs, maxBuffer: 128 * 1024,
  };
}

function parseWindowsSystemDirectory(stdout: Uint8Array): string {
  const directory = decodeWindowsNativeReply(stdout).replace(/\r?\n$/u, "");
  return validateWindowsSystemDirectory(directory);
}

function validateWindowsSystemDirectory(directory: string): string {
  const root = win32.dirname(directory);
  if (directory.length > 32767 || !/^[a-z]:\\/iu.test(directory)
    || /[\u0000-\u001f\u007f<>"|?*]/u.test(directory) || directory.slice(2).includes(":")
    || win32.normalize(directory) !== directory || root === win32.parse(directory).root
    || root.length > 512) {
    throw new Error(`Windows system directory query returned an invalid path. ${REPAIR}`);
  }
  return directory;
}
