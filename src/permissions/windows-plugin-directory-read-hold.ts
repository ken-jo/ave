import { createRequire } from "node:module";
import { win32 } from "node:path";
import type * as Ffi from "koffi";
import { WINDOWS_DRIVE_FIXED, windowsDriveType } from "../shared/windows-drive-type.js";
import type { WindowsDirectoryHandleSource } from "../shared/windows-path-facts.js";
import { proveMxcFixedVolume } from "./mxc-supervisor-image-hold.js";
import {
  PluginDirectoryReadGrantError,
  type PluginDirectoryReadGrantDirectory,
} from "./plugin-directory-read-grant-types.js";

export interface HeldPluginDirectoryReadRoot {
  readonly directory: PluginDirectoryReadGrantDirectory;
  readonly source: WindowsDirectoryHandleSource;
  assertCurrent(): void;
  holdEligibleChild(): Promise<void>;
  release(): void;
}

const VOLUME_NAME_GUID = 1;
const VOLUME_NAME_DOS = 0;
const DIRECTORY_ACCESS = 0x1 | 0x80 | 0x100000; // FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE
const DIRECTORY_SHARE = 0x1 | 0x2; // FILE_SHARE_READ | FILE_SHARE_WRITE
const DIRECTORY_FLAGS = 0x02000000 | 0x00200000; // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT

function directoryComponents(path: string): readonly string[] {
  if (!/^[a-z]:\\/iu.test(path)) throw new PluginDirectoryReadGrantError("plugin-read-root-not-fixed");
  const components = path.slice(3).split("\\");
  if (path.length === 3) throw new PluginDirectoryReadGrantError("plugin-read-root-protected");
  if (win32.normalize(path) !== path || components.some(part => !part || /[<>:"/|?*%[\]]/u.test(part)
    || [...part].some(character => character < " ") || /[. ]$/u.test(part))) {
    throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
  }
  return components;
}

/** Keep the exact directory and its ancestors open against rename and deletion. */
export function holdPluginDirectoryReadRoot(path: string): HeldPluginDirectoryReadRoot {
  const components = directoryComponents(path);
  const root = path.slice(0, 3);
  const unverified = () => new PluginDirectoryReadGrantError("plugin-read-root-unverified");
  const notFixed = () => new PluginDirectoryReadGrantError("plugin-read-root-not-fixed");
  if (process.platform !== "win32" || windowsDriveType(root) !== WINDOWS_DRIVE_FIXED) throw notFixed();
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  let ffi: typeof Ffi;
  let kernel: Ffi.LibraryHandle;
  try {
    ffi = requireNative("koffi");
    kernel = ffi.load("kernel32.dll");
  } catch (error) {
    throw new PluginDirectoryReadGrantError("plugin-read-root-unverified", { cause: error });
  }
  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
  const attributes = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const finalPath = kernel.func("uint32_t __stdcall GetFinalPathNameByHandleW(intptr_t, void *, uint32_t, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const handles: (number | bigint)[] = [];
  let releaseChild: (() => void) | undefined;
  const release = () => {
    try {
      releaseChild?.();
    } finally {
      releaseChild = undefined;
      for (const handle of handles.splice(0).reverse()) close(handle);
    }
  };
  const retain = (name: string): number | bigint => {
    // Listing access participates in sharing checks. Omitting delete sharing pins each component's name.
    const handle = open(name, DIRECTORY_ACCESS, DIRECTORY_SHARE, null, 3, DIRECTORY_FLAGS, null);
    if (!handle || handle === -1 || handle === -1n) throw unverified();
    handles.push(handle);
    return handle;
  };
  const identify = (handle: number | bigint): Buffer => {
    const id = Buffer.alloc(24);
    if (!attributes(handle, 18, id, id.length)) throw unverified();
    return id;
  };
  const ordinaryPath = (handle: number | bigint, _directory: boolean, volumeName = VOLUME_NAME_GUID): string => {
    const info = Buffer.alloc(8);
    if (!attributes(handle, 9, info, info.length)) throw unverified();
    const flags = info.readUInt32LE();
    if ((flags & 0x400) !== 0) throw new PluginDirectoryReadGrantError("plugin-read-root-reparse");
    if ((flags & 0x10) === 0) throw unverified();
    const name = Buffer.alloc(32768 * 2);
    const units = finalPath(handle, name, name.length / 2, volumeName);
    if (units === 0 || units >= name.length / 2) throw unverified();
    return name.toString("utf16le", 0, units * 2);
  };
  try {
    const volume = proveMxcFixedVolume(kernel, root, root, retain, ordinaryPath, identify, unverified, notFixed);
    const paths = [root];
    for (const component of components) paths.push(win32.join(paths[paths.length - 1], component));
    const chain = paths.map(name => {
      const handle = retain(name);
      volume.verify(handle, name, true);
      const identity = identify(handle);
      if (!identity.subarray(0, 8).equals(volume.anchorIdentity.subarray(0, 8))) throw unverified();
      if (name === root && !identity.equals(volume.anchorIdentity)) throw unverified();
      return { name, handle, identity };
    });
    const leaf = chain[chain.length - 1];
    const canonicalPath = ordinaryPath(leaf.handle, true, VOLUME_NAME_DOS).replace(/^\\\\\?\\/u, "");
    if (canonicalPath.toLowerCase() !== path.toLowerCase()) throw unverified();
    const directory = Object.freeze({
      canonicalPath,
      volumeIdentity: volume.volumeIdentity,
      directoryIdentity: leaf.identity.toString("hex"),
      ancestorIdentities: Object.freeze(chain.slice(0, -1).map(entry => entry.identity.toString("hex"))),
    });
    const getProcess = kernel.func("intptr_t __stdcall GetCurrentProcess()");
    const getTimes = kernel.func("int __stdcall GetProcessTimes(intptr_t, void *, void *, void *, void *)");
    const creationTime = Buffer.alloc(8);
    if (!getTimes(getProcess(), creationTime, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) throw unverified();
    return {
      directory,
      source: Object.freeze({
        pid: process.pid,
        creationTime: creationTime.readBigUInt64LE().toString(),
        handles: Object.freeze(handles.map(handle => String(handle))),
      }),
      async holdEligibleChild() {
        const { holdMxcApprovedReadChild } = await import("./mxc-supervisor-approved-child.js");
        if (handles.length === 0) throw unverified();
        releaseChild ??= holdMxcApprovedReadChild(ffi, kernel, BigInt(leaf.handle));
      },
      assertCurrent() {
        if (handles.length === 0) throw unverified();
        if (windowsDriveType(root) !== WINDOWS_DRIVE_FIXED) throw notFixed();
        const retained = handles.length;
        try {
          const currentVolume = proveMxcFixedVolume(kernel, root, root, retain, ordinaryPath, identify, unverified, notFixed);
          if (currentVolume.volumeIdentity !== volume.volumeIdentity || !currentVolume.anchorIdentity.equals(volume.anchorIdentity)) {
            throw new PluginDirectoryReadGrantError("plugin-read-root-changed");
          }
          const reopened = retain(path);
          currentVolume.verify(reopened, path, true);
          if (!identify(reopened).equals(leaf.identity)) throw new PluginDirectoryReadGrantError("plugin-read-root-changed");
        } finally {
          for (const handle of handles.splice(retained).reverse()) close(handle);
        }
        for (const { handle, identity, name } of chain) {
          volume.verify(handle, name, true);
          if (!identify(handle).equals(identity)) throw new PluginDirectoryReadGrantError("plugin-read-root-changed");
        }
      },
      release,
    };
  } catch (error) {
    release();
    if (error instanceof PluginDirectoryReadGrantError) throw error;
    throw new PluginDirectoryReadGrantError("plugin-read-root-unverified", { cause: error });
  }
}
