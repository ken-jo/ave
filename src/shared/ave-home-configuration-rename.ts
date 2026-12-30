import { createRequire } from "node:module";
import { win32 } from "node:path";
import type * as Ffi from "koffi";
import { acquireWindowsHomeRoot } from "./windows-home-effect.js";
import { windowsHandleMetadata } from "./verified-file-identity.js";

/** Only existing owner settings and policy documents can use the unconditional commit.
 * The request carries observations, never authority to skip the worker's checks. */
export interface WindowsConfigurationRename {
  readonly home: string;
  readonly homeIdentity: string;
  readonly configIdentity: string;
  readonly targetIdentity: string;
  readonly rootClock: string;
  readonly directoryClock: string;
  readonly sid: string;
  readonly stagePath: string;
  readonly target: string;
  readonly expected: { readonly dev: bigint; readonly ino: bigint; readonly birthtimeNs: bigint };
  readonly content: string;
  readonly claim: Int32Array;
  readonly deadline: number;
}

function bind() {
  const load = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = load("koffi");
  const kernel = ffi.load("kernel32.dll");
  return {
    open: kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)"),
    close: kernel.func("int __stdcall CloseHandle(intptr_t)"),
    info: kernel.func("int __stdcall GetFileInformationByHandle(intptr_t, void *)"),
    read: kernel.func("int __stdcall ReadFile(intptr_t, void *, uint32_t, void *, void *)"),
    setFileInformationByHandle: kernel.func("int __stdcall SetFileInformationByHandle(intptr_t, int, const void *, uint32_t)"),
    lastError: kernel.func("uint32_t __stdcall GetLastError()"),
  };
}

let native: ReturnType<typeof bind> | undefined;

function refused(): never { throw new Error("Windows configuration rename is not current"); }

function verifyName(path: string, identity: string, directory: boolean, clock?: string): void {
  const named = windowsHandleMetadata(path, true);
  if (!named?.changeTime || (named.attributes & 0x410) !== (directory ? 0x10 : 0)) refused();
  const key = `${named.volumeSerial}:${named.fileId}`;
  if (directory ? key !== identity || named.changeTime !== clock
    : named.nlink !== 1n || `${key}:${named.changeTime}` !== identity) refused();
}

/** Recheck the sealed home and the protected config directory on non-delete-shared
 * handles. Read and rename the same exclusive staging handle, never its name. */
export function commitConfigurationRename(input: WindowsConfigurationRename): void {
  const { home, target, stagePath, claim, expected } = input;
  const directory = win32.join(home, "config");
  const name = win32.basename(target);
  if ((name !== "settings.json" && name !== "policy.json") || target !== win32.join(directory, name)
    || stagePath !== win32.join(directory, win32.basename(stagePath)) || !win32.basename(stagePath).startsWith(`.${name}.`)
    || !/^\.\w+\.json\.\d+\.[0-9a-f-]{36}\.tmp$/u.test(win32.basename(stagePath))
    || !(claim.buffer instanceof SharedArrayBuffer) || claim.length !== 1 || Atomics.load(claim, 0) !== 0
    || !Number.isFinite(input.deadline) || performance.now() >= input.deadline) refused();
  const root = acquireWindowsHomeRoot(home, input.homeIdentity, input.sid);
  if (!root) refused();
  try {
    const config = acquireWindowsHomeRoot(directory, input.configIdentity, input.sid);
    if (!config) refused();
    try {
      native ??= bind();
      const api = native;
      // GENERIC_READ | DELETE, only share reads, OPEN_EXISTING, OPEN_REPARSE_POINT.
      const handle = api.open(win32.toNamespacedPath(stagePath), 0x80010000, 1, null, 3, 0x00200000, 0);
      if (BigInt(handle) === -1n) refused();
      try {
        // BY_HANDLE_FILE_INFORMATION. Keep ownership in Win32 until CloseHandle:
        // importing the handle into Node's descriptor table loses worker tracking.
        const stat = Buffer.alloc(52);
        const content = Buffer.from(input.content);
        if (!api.info(handle, stat) || (stat.readUInt32LE() & 0x410) !== 0 || stat.readUInt32LE(40) !== 1
          || BigInt(stat.readUInt32LE(28)) !== expected.dev
          || ((BigInt(stat.readUInt32LE(44)) << 32n) | BigInt(stat.readUInt32LE(48))) !== expected.ino
          || (stat.readBigUInt64LE(4) - 116444736000000000n) * 100n !== expected.birthtimeNs
          || stat.readUInt32LE(32) !== 0 || stat.readUInt32LE(36) !== content.length) refused();
        const observed = Buffer.alloc(content.length);
        const count = Buffer.alloc(4);
        if (!api.read(handle, observed, observed.length, count, null) || count.readUInt32LE() !== content.length
          || !observed.equals(content)) refused();
        // FILE_RENAME_INFO layout on Windows x64 and arm64: null RootDirectory,
        // absolute UTF-16 destination, byte count excluding the terminating NUL.
        const bytes = Buffer.from(target, "utf16le");
        const info = Buffer.alloc(20 + bytes.length + 2);
        info.writeUInt32LE(1);
        info.writeUInt32LE(bytes.length, 16);
        bytes.copy(info, 20);
        verifyName(home, input.homeIdentity, true, input.rootClock);
        verifyName(directory, input.configIdentity, true, input.directoryClock);
        verifyName(target, input.targetIdentity, false);
        if (performance.now() >= input.deadline || Atomics.compareExchange(claim, 0, 0, 1) !== 0) refused();
        if (!api.setFileInformationByHandle(handle, 3, info, info.length)) {
          const status = api.lastError();
          Atomics.store(claim, 0, 4);
          throw Object.assign(new Error(`Windows configuration rename failed (${status})`), {
            code: status === 32 || status === 33 ? "EBUSY" : status === 5 ? "EACCES" : "EIO",
          });
        }
        Atomics.store(claim, 0, 3);
      } finally { api.close(handle); }
    } finally { config.close(); }
  } finally { root.close(); }
}
