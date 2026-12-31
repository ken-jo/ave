import { createRequire } from "node:module";
import type * as Ffi from "koffi";
import { windowsTokenInformation } from "../main/windows-process-token.js";
import { acquireWindowsLaunchDirectory } from "../shared/windows-home-effect.js";
import { windowsObjectKey } from "../shared/windows-path-facts.js";
import type { WindowsLaunchPathIdentity } from "./windows-extension-trust.js";

function bindAccount() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const stringify = ffi.load("advapi32.dll").func("int __stdcall ConvertSidToStringSidW(const void *, _Out_ void **)");
  const free = ffi.load("kernel32.dll").func("void * __stdcall LocalFree(void *)");
  const information = windowsTokenInformation();
  return () => {
    // GetCurrentProcessToken() is a pseudo-handle, not a token obtained at review time.
    const elevation = Buffer.alloc(4);
    const length = Buffer.alloc(4);
    const user = Buffer.alloc(512);
    if (!information(-4, 20, elevation, elevation.length, length) || length.readUInt32LE() !== elevation.length
      || !information(-4, 1, user, user.length, length) || length.readUInt32LE() > user.length) return undefined;
    const text = [null];
    if (!stringify(ffi.decode(user, "void *"), text) || !text[0]) return undefined;
    try {
      return { currentUserSid: ffi.decode.string16(text[0]), elevated: elevation.readUInt32LE() !== 0 };
    } finally { free(text[0]); }
  };
}

let account: ReturnType<typeof bindAccount> | undefined;

/** Recheck the process token while holding the freshly admitted cwd and its ancestors. */
export function readWindowsLaunchAccount(cwd: WindowsLaunchPathIdentity) {
  const directory = acquireWindowsLaunchDirectory(cwd.path, windowsObjectKey(cwd));
  if (!directory) return undefined;
  try {
    account ??= bindAccount();
    const current = account();
    return directory.matches() ? current : undefined;
  } finally { directory.close(); }
}
