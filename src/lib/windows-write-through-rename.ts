import { createRequire } from "node:module";
import { toNamespacedPath } from "node:path";
import type * as Ffi from "koffi";

const MOVEFILE_REPLACE_EXISTING = 0x1;
const MOVEFILE_WRITE_THROUGH = 0x8;
const ERROR_ACCESS_DENIED = 5;
const ERROR_SHARING_VIOLATION = 32;
const ERROR_LOCK_VIOLATION = 33;

function bindRename() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const kernel = ffi.load("kernel32.dll");
  const move = kernel.func("int __stdcall MoveFileExW(str16, str16, uint32_t)");
  const lastError = kernel.func("uint32_t __stdcall GetLastError()");
  return (from: string, to: string) => {
    if (move(toNamespacedPath(from), toNamespacedPath(to), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return;
    const status = lastError();
    const code = status === ERROR_ACCESS_DENIED ? "EACCES"
      : status === ERROR_SHARING_VIOLATION || status === ERROR_LOCK_VIOLATION ? "EBUSY" : undefined;
    throw Object.assign(new Error(`Could not commit Windows file replacement (Windows error ${status})`), { code });
  };
}

let rename: ReturnType<typeof bindRename> | undefined;

/** Replace an adjacent staged file and wait for the move to reach disk. */
export function renameWindowsFileThrough(from: string, to: string): void {
  rename ??= bindRename();
  rename(from, to);
}
