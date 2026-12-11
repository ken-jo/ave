// The real HKCU\Environment `Path` store for the `ave` command install. Loaded only when the user clicks install or remove in
// Settings; tests use a fake UserPathStore and never load this module.
import { createRequire } from "node:module";
import type * as Ffi from "koffi";
import type { UserPathStore, UserPathType, UserPathValue } from "./user-path.js";

// (HKEY)(LONG)0x80000001: the predefined key is a sign-extended handle, 0xFFFFFFFF80000001 on 64-bit.
const HKEY_CURRENT_USER = -0x7fffffff;
const KEY_QUERY_VALUE = 0x0001;
const KEY_SET_VALUE = 0x0002;
const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const REG_SZ = 1;
const REG_EXPAND_SZ = 2;
const HWND_BROADCAST = 0xffff;
const WM_SETTINGCHANGE = 0x001a;
const SMTO_ABORTIFHUNG = 0x0002;
// The broadcast runs on the main thread and the timeout applies per window: hung windows are skipped and a slow one costs at
// most this long. Programs that miss it still see the new PATH on their next start.
const BROADCAST_TIMEOUT_MS = 200;

interface Registry {
  open(access: number): bigint;
  query(key: bigint, size: Buffer | null, type: Buffer | null, data: Buffer | null): number;
  set(key: bigint, type: number, data: Buffer): number;
  delete(key: bigint): number;
  close(key: bigint): void;
  broadcast(): boolean;
}

function bindRegistry(): Registry {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const advapi = ffi.load("advapi32.dll");
  const openKey = advapi.func("int32_t __stdcall RegOpenKeyExW(intptr_t, str16, uint32_t, uint32_t, void *)");
  const queryValue = advapi.func("int32_t __stdcall RegQueryValueExW(intptr_t, str16, void *, void *, void *, void *)");
  const setValue = advapi.func("int32_t __stdcall RegSetValueExW(intptr_t, str16, uint32_t, uint32_t, void *, uint32_t)");
  const deleteValue = advapi.func("int32_t __stdcall RegDeleteValueW(intptr_t, str16)");
  const closeKey = advapi.func("int32_t __stdcall RegCloseKey(intptr_t)");
  const sendMessage = ffi.load("user32.dll").func("intptr_t __stdcall SendMessageTimeoutW(intptr_t, uint32_t, uintptr_t, str16, uint32_t, uint32_t, void *)");
  return {
    open(access) {
      const handle = Buffer.alloc(8);
      const status = openKey(HKEY_CURRENT_USER, "Environment", 0, access, handle) as number;
      if (status !== ERROR_SUCCESS) throw new Error(`user environment key could not be opened (${status})`);
      return handle.readBigUInt64LE(0);
    },
    query: (key, size, type, data) => queryValue(key, "Path", null, type, data, size) as number,
    set: (key, type, data) => setValue(key, "Path", 0, type, data, data.length) as number,
    delete: (key) => deleteValue(key, "Path") as number,
    close: (key) => {
      closeKey(key);
    },
    broadcast: () => Number(sendMessage(HWND_BROADCAST, WM_SETTINGCHANGE, 0, "Environment", SMTO_ABORTIFHUNG, BROADCAST_TIMEOUT_MS, Buffer.alloc(8))) !== 0,
  };
}

function readPath(registry: Registry): UserPathValue {
  const key = registry.open(KEY_QUERY_VALUE);
  try {
    const size = Buffer.alloc(4);
    const type = Buffer.alloc(4);
    const probe = registry.query(key, size, type, null);
    if (probe === ERROR_FILE_NOT_FOUND) return { value: null };
    if (probe !== ERROR_SUCCESS) throw new Error(`user PATH could not be read (${probe})`);
    const data = Buffer.alloc(size.readUInt32LE(0));
    const status = registry.query(key, size, type, data);
    if (status !== ERROR_SUCCESS) throw new Error(`user PATH could not be read (${status})`);
    const kind = type.readUInt32LE(0);
    if (kind !== REG_SZ && kind !== REG_EXPAND_SZ) throw new Error(`user PATH has an unsupported type (${kind})`);
    const value = data.subarray(0, size.readUInt32LE(0)).toString("utf16le").replace(/\0+$/u, "");
    return { value, type: kind === REG_SZ ? "REG_SZ" : "REG_EXPAND_SZ" };
  } finally {
    registry.close(key);
  }
}

function writePath(registry: Registry, value: string, type: UserPathType): void {
  const key = registry.open(KEY_SET_VALUE);
  try {
    const status = registry.set(key, type === "REG_SZ" ? REG_SZ : REG_EXPAND_SZ, Buffer.from(`${value}\0`, "utf16le"));
    if (status !== ERROR_SUCCESS) throw new Error(`user PATH could not be written (${status})`);
  } finally {
    registry.close(key);
  }
}

function deletePath(registry: Registry): void {
  const key = registry.open(KEY_SET_VALUE);
  try {
    const status = registry.delete(key);
    if (status !== ERROR_SUCCESS && status !== ERROR_FILE_NOT_FOUND) throw new Error(`user PATH could not be deleted (${status})`);
  } finally {
    registry.close(key);
  }
}

export function createWindowsUserPathStore(): UserPathStore {
  let registry: Registry | null = null;
  const bound = () => (registry ??= bindRegistry());
  return {
    read: () => readPath(bound()),
    write: (value, type) => writePath(bound(), value, type),
    remove: () => deletePath(bound()),
    broadcast: () => bound().broadcast(),
  };
}
