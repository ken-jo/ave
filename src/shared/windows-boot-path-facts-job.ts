import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import type * as Ffi from "koffi";

/** The caller owns the lifetime of the helper even while the worker is blocked or gone. */
export function openWindowsBootPathFactsJob(): { name: string; close(): void } {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const kernel = ffi.load("kernel32.dll");
  const create = kernel.func("intptr_t __stdcall CreateJobObjectW(void *, str16)");
  const set = kernel.func("bool __stdcall SetInformationJobObject(intptr_t, int, const void *, uint32_t)");
  const terminate = kernel.func("bool __stdcall TerminateJobObject(intptr_t, uint32_t)");
  const close = kernel.func("bool __stdcall CloseHandle(intptr_t)");
  const lastError = kernel.func("uint32_t __stdcall GetLastError()");
  const limits = ffi.struct({
    processTime: "int64_t", jobTime: "int64_t", flags: "uint32_t",
    minSet: "size_t", maxSet: "size_t", active: "uint32_t", affinity: "uintptr_t",
    priority: "uint32_t", scheduling: "uint32_t", io: ffi.array("uint64_t", 6),
    memory: ffi.array("size_t", 4),
  });
  const name = `Local\\AveBootPathFacts-${randomBytes(16).toString("hex")}`;
  const job = create(null, name);
  const alreadyExists = lastError() === 183;
  if (!job) throw new Error("Could not create the Windows path facts lifetime job");
  const buffer = Buffer.alloc(ffi.sizeof(limits));
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION starts with two LARGE_INTEGERs and LimitFlags.
  buffer.writeUInt32LE(0x2000, 16);
  if (alreadyExists || !set(job, 9, buffer, buffer.length)) {
    close(job);
    throw new Error("Could not configure the Windows path facts lifetime job");
  }
  return {
    name,
    close() {
      // Termination also prevents a delayed helper from joining through a handle
      // it opened before we closed our own. The job handle is never inherited.
      try { terminate(job, 1); } finally { close(job); }
    },
  };
}
