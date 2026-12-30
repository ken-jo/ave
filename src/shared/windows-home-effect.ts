import { createRequire } from "node:module";
import { win32 } from "node:path";
import type * as Ffi from "koffi";
import { isWindowsNativeHost } from "./windows-native-host.js";
import { createHeldDaclReader, type HeldDacl } from "./windows-paths/held-dacl.js";

export function strictHomeDacl(dacl: HeldDacl, sid: string): boolean {
  if (dacl.nullDacl || dacl.owner !== sid) return false;
  const allows = dacl.aces.filter(ace => ace.type === 0);
  const own = allows.filter(ace => ace.sid === sid);
  const others = allows.filter(ace => ace.sid !== sid);
  const [mine] = own;
  return own.length === 1 && mine !== undefined && mine.flags === 3 && mine.mask === 0x1f01ff
    && others.length <= 1 && others.every(ace => ace.sid === "S-1-5-18" && ace.flags === 3 && ace.mask === 0x1f01ff)
    && dacl.aces.every(ace => (ace.type === 0 || ace.type === 1) && ace.sid !== null && (ace.flags & ~0x1f) === 0);
}

type Handle = number | bigint;
function bind() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const kernel = ffi.load("kernel32.dll");
  const security = ffi.load("advapi32.dll");
  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)");
  const query = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const name = kernel.func("uint32_t __stdcall GetFinalPathNameByHandleW(intptr_t, void *, uint32_t, uint32_t)");
  const drive = kernel.func("uint32_t __stdcall GetDriveTypeW(str16)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const read = createHeldDaclReader(ffi, kernel, security, "home");

  function matches(handle: Handle, path: string): boolean {
    const tag = Buffer.alloc(8);
    if (!query(handle, 9, tag, tag.length) || (tag.readUInt32LE() & 0x410) !== 0x10) return false;
    const canonical = Buffer.alloc((path.length + 1) * 2);
    const length = name(handle, canonical, canonical.length / 2, 0);
    return length === path.length && canonical.toString("utf16le", 0, length * 2) === path;
  }

  return (home: string, rootIdentity: string, sid: string) => {
    const root = home.slice(0, 3);
    if (drive(root) !== 3) return undefined;
    const chain: { handle: Handle; path: string }[] = [];
    const release = () => {
      let failed = false;
      while (chain.length) {
        const entry = chain.pop();
        if (entry && !close(entry.handle)) failed = true;
      }
      if (failed) throw new Error("Could not close the held home directory");
    };
    let retained = false;
    try {
      let path = win32.toNamespacedPath(root);
      const parts = home.slice(3).split("\\");
      for (let index = -1; index < parts.length; index++) {
        if (index >= 0) path = win32.join(path, parts[index]);
        // FILE_LIST_DIRECTORY participates in share checks. Attributes alone allow rename.
        // READ_CONTROL only on the home. Share reads and child writes, never deletion.
        const handle: Handle = open(path, index === parts.length - 1 ? 0x20081 : 0x81, 3, null, 3, 0x02200000, 0);
        if (BigInt(handle) === -1n) return undefined;
        chain.push({ handle, path });
        if (!matches(handle, path)) return undefined;
      }
      const held = chain.at(-1);
      const id = Buffer.alloc(24);
      if (!held || !query(held.handle, 18, id, id.length)) return undefined;
      const identity = "0x" + id.readBigUInt64LE().toString(16).padStart(16, "0")
        + ":0x" + Buffer.from(id.subarray(8)).reverse().toString("hex");
      if (identity !== rootIdentity) return undefined;
      const descriptor = read(held.handle);
      if (!descriptor || !strictHomeDacl(descriptor, sid)) return undefined;
      if (!chain.every(entry => matches(entry.handle, entry.path))) return undefined;
      retained = true;
      return { close: release, dacl: descriptor };
    } finally {
      if (!retained) release();
    }
  };
}

let acquire: ReturnType<typeof bind> | undefined;

/** The caller supplies the identity and account sealed at boot. Only ABI bindings
 * survive the effect. Unsupported paths must go through the full helper. */
export function acquireWindowsHomeRoot(home: string, rootIdentity: string, sid: string) {
  if (!isWindowsNativeHost() || !/^[a-z]:\\/iu.test(home) || win32.normalize(home) !== home
    || home.slice(3).split("\\").some(part => !part || /[<>:"/|?*]|[. ]$/u.test(part)
      || [...part].some(character => character < " "))) return undefined;
  acquire ??= bind();
  return acquire(home, rootIdentity, sid);
}
