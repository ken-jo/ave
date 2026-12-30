import { createRequire } from "node:module";
import { toUSVString } from "node:util";
import type * as Ffi from "koffi";
import { windowsPathKindHelperUnavailable } from "./path-kind-errors.js";

function bind() {
  const load = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = load("koffi");
  const kernel = ffi.load("kernel32.dll");
  return {
    query: kernel.func("uint32_t __stdcall QueryDosDeviceW(str16, void *, uint32_t)"),
    lastError: kernel.func("uint32_t __stdcall GetLastError()"),
  };
}

let native: ReturnType<typeof bind> | undefined;

/** Immediate admission only, under the caller's verified image lock. This reads the
 * logon's object namespace without opening the drive or contacting a redirector.
 * Match dos_device_mapping in native/windows-path-kind, including the first name
 * in MULTI_SZ and its bounded growth on ERROR_INSUFFICIENT_BUFFER. */
export function queryWindowsDriveMapping(drive: string, deadline: number): string | null {
  if (!/^[A-Z]:$/u.test(drive)) throw new Error("Invalid Windows drive");
  let api: ReturnType<typeof bind>;
  try { api = native ??= bind(); }
  catch { throw windowsPathKindHelperUnavailable("Windows drive mapping API is unavailable"); }
  const checkTime = () => {
    if (!(performance.now() < deadline)) {
      throw windowsPathKindHelperUnavailable(`the Windows folder classifier for ${drive} gave no answer (ETIMEDOUT)`, "ETIMEDOUT");
    }
  };
  for (let capacity = 1024; capacity <= 1 << 20; capacity *= 4) {
    checkTime();
    const data = new Uint16Array(capacity);
    const used = api.query(drive, data, capacity);
    const error = used === 0 ? api.lastError() : 0;
    checkTime();
    if (used === 0) {
      if (error === 122) continue;
      return null;
    }
    const end = data.indexOf(0);
    if (end === 0) return null;
    if (end < 0 || end >= used || used > capacity) throw new Error("Invalid Windows drive mapping");
    const mapping = toUSVString(Buffer.from(data.buffer, 0, end * 2).toString("utf16le"));
    if (/[\r\n]/u.test(mapping)) throw new Error(`The Windows drive classifier gave no mapping for ${drive}`);
    checkTime();
    return mapping;
  }
  return null;
}
