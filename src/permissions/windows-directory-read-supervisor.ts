import { createRequire } from "node:module";
import type * as Ffi from "koffi";
import type { DirectoryReadSupervisorIdentity } from "./plugin-directory-read-grant-types.js";

function observeSupervisor(pid: number): { creationTime: string; exited: boolean } | "absent" | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
    const ffi: typeof Ffi = requireNative("koffi");
    const kernel = ffi.load("kernel32.dll");
    const open = kernel.func("intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)");
    const lastError = kernel.func("uint32_t __stdcall GetLastError()");
    const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
    const times = kernel.func("int __stdcall GetProcessTimes(intptr_t, void *, void *, void *, void *)");
    const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)");
    const handle = open(0x101000, 0, pid); // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    if (!handle) return lastError() === 87 ? "absent" : undefined; // ERROR_INVALID_PARAMETER for an absent PID
    try {
      const creation = Buffer.alloc(8);
      if (!times(handle, creation, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) return undefined;
      const state = wait(handle, 0);
      if (state !== 0 && state !== 258) return undefined;
      return { creationTime: creation.readBigUInt64LE().toString(), exited: state === 0 };
    } finally {
      close(handle);
    }
  } catch {
    return undefined;
  }
}

export function liveDirectoryReadSupervisor(pid: number): DirectoryReadSupervisorIdentity | undefined {
  const observed = observeSupervisor(pid);
  if (!observed || observed === "absent" || observed.exited) return undefined;
  return { pid, creationTime: observed.creationTime };
}

const SYSTEM_BOOT_ENVIRONMENT_INFORMATION = 90;

/** Read the GUID for the current OS boot. Missing evidence cannot clear a fence. */
export function windowsDirectoryReadBootIdentifier(): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
    const ffi: typeof Ffi = requireNative("koffi");
    const query = ffi.load("ntdll.dll").func("int32_t __stdcall NtQuerySystemInformation(int, void *, uint32_t, void *)");
    // SYSTEM_BOOT_ENVIRONMENT_INFORMATION begins with a GUID, followed by firmware type and boot flags.
    const info = Buffer.alloc(32);
    const returned = Buffer.alloc(4);
    if (query(SYSTEM_BOOT_ENVIRONMENT_INFORMATION, info, info.length, returned) !== 0 || returned.readUInt32LE() < 16) {
      return undefined;
    }
    const guid = info.subarray(0, 16);
    if (guid.every(byte => byte === 0)) return undefined;
    return [
      guid.readUInt32LE().toString(16).padStart(8, "0"),
      guid.readUInt16LE(4).toString(16).padStart(4, "0"),
      guid.readUInt16LE(6).toString(16).padStart(4, "0"),
      guid.toString("hex", 8, 10),
      guid.toString("hex", 10, 16),
    ].join("-");
  } catch {
    return undefined;
  }
}
