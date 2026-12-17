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

/** The supervisor owns the lifetime job and retains the directory handles until cleanup or process exit. */
export function directoryReadSupervisorReleased(identity: DirectoryReadSupervisorIdentity): boolean {
  const observed = observeSupervisor(identity.pid);
  return observed === "absent" || (observed !== undefined && (observed.exited || observed.creationTime !== identity.creationTime));
}
