import { win32 as winPath } from "node:path";
import type * as Ffi from "koffi";
import { MxcImagePathUnverifiedError, MxcInstallAclWeakError } from "./mxc-extension-errors.js";
import { mxcReleaseGateWritableByOthers } from "./mxc-install-acl.js";
import type { MxcImageDacl } from "./mxc-supervisor-image-dacl.js";

export interface MxcHeldSupervisorImage {
  command: string;
  release(): void;
}

const VOLUME_PATH = /^\\\\\?\\Volume\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}\\/iu;

/** Hold the exact image name passed to the native launcher and each ancestor below the volume root. */
export function holdMxcSupervisorImage(
  kernel: Ffi.LibraryHandle,
  command: string,
  installRoot: string,
  readDacl: (handle: number | bigint) => MxcImageDacl | undefined,
): MxcHeldSupervisorImage {
  const match = /^(?:"([^"]+)"|([^" \t]+))(?=[ \t]|$)/u.exec(command);
  const image = match?.[1] ?? match?.[2];
  if (!match || !image || !/^[a-z]:\\/iu.test(image) || !/\.(?:exe|com)$/iu.test(image)) {
    throw new MxcImagePathUnverifiedError();
  }
  const relative = winPath.relative(installRoot, image);
  if (!/^[a-z]:\\/iu.test(installRoot) || !relative || relative === ".." || relative.startsWith("..\\") || winPath.isAbsolute(relative)) {
    throw new MxcImagePathUnverifiedError();
  }
  const root = image.slice(0, 3);
  const components = image.slice(root.length).split("\\");
  if (components.some(part => !part || /[<>:"/|?*]/u.test(part) || /[. ]$/u.test(part) || [...part].some(character => character < " "))) {
    throw new MxcImagePathUnverifiedError();
  }

  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
  const attributes = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const finalPath = kernel.func("uint32_t __stdcall GetFinalPathNameByHandleW(intptr_t, void *, uint32_t, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const driveType = kernel.func("uint32_t __stdcall GetDriveTypeW(str16)");
  if (driveType(root) !== 3) throw new MxcImagePathUnverifiedError();

  const handles: { handle: number | bigint; entry: string; directory: boolean }[] = [];
  const opened: (number | bigint)[] = [];
  const release = (): void => {
    for (const handle of opened.splice(0).reverse()) close(handle);
  };
  const retain = (entry: string, directory: boolean): number | bigint => {
    // Read sharing permits the loader to open the file. Withhold write and delete sharing.
    const handle = open(entry, directory ? 0x20001 : 0x80000000, 1, null, 3, 0x02200000, null);
    if (!handle || handle === -1 || handle === -1n) throw new MxcImagePathUnverifiedError();
    opened.push(handle);
    return handle;
  };
  const fileIdentity = (handle: number | bigint): Buffer => {
    const info = Buffer.alloc(24); // FILE_ID_INFO: volume serial followed by the 128-bit file ID
    if (!attributes(handle, 18, info, info.length)) throw new MxcImagePathUnverifiedError();
    return info;
  };
  try {
    let entry = root;
    const info = Buffer.alloc(8);
    const name = Buffer.alloc(32768 * 2);
    const ordinaryVolumePath = (handle: number | bigint, directory: boolean): string => {
      if (!attributes(handle, 9, info, info.length)) throw new MxcImagePathUnverifiedError();
      const flags = info.readUInt32LE();
      if ((flags & 0x400) !== 0 || ((flags & 0x10) !== 0) !== directory) throw new MxcImagePathUnverifiedError();
      const units = finalPath(handle, name, name.length / 2, 1); // normalized, VOLUME_NAME_GUID
      if (units === 0 || units >= name.length / 2) throw new MxcImagePathUnverifiedError();
      return name.toString("utf16le", 0, units * 2);
    };
    // The install spelling comes from the per-machine known folder. Open it
    // through the system's DOS device map independently of the caller's map.
    const verifiedRoot = retain(`\\\\?\\GLOBALROOT\\GLOBAL??\\${installRoot}`, true);
    const verifiedRootPath = ordinaryVolumePath(verifiedRoot, true);
    const volume = VOLUME_PATH.exec(verifiedRootPath)?.[0];
    if (!volume || verifiedRootPath.slice(volume.length).toLowerCase() !== installRoot.slice(3).toLowerCase()) {
      throw new MxcImagePathUnverifiedError();
    }
    const verifiedRootId = fileIdentity(verifiedRoot);
    const assertOrdinary = (held: typeof handles[number]): void => {
      const expected = volume + held.entry.slice(3);
      if (ordinaryVolumePath(held.handle, held.directory).toLowerCase() !== expected.toLowerCase()) {
        throw new MxcImagePathUnverifiedError();
      }
    };
    for (const [index, component] of components.entries()) {
      entry = winPath.join(entry, component);
      const directory = index < components.length - 1;
      const handle = retain(entry, directory);
      const held = { handle, entry, directory };
      handles.push(held);
      assertOrdinary(held);
      const identity = fileIdentity(handle);
      if (!identity.subarray(0, 8).equals(verifiedRootId.subarray(0, 8))
        || (entry.toLowerCase() === installRoot.toLowerCase() && !identity.equals(verifiedRootId))) {
        throw new MxcImagePathUnverifiedError();
      }
    }
    if (!handles.some(held => held.entry.toLowerCase() === installRoot.toLowerCase())) throw new MxcImagePathUnverifiedError();
    // Protect the install root's reachability through its own parents as well as the image below it.
    // An attribute-only writer can change reparse metadata even while another handle withholds write sharing.
    for (const held of [...handles].reverse()) {
      if (mxcReleaseGateWritableByOthers(readDacl(held.handle), held.directory)) throw new MxcInstallAclWeakError();
    }
    for (const held of handles) assertOrdinary(held);
    const heldImage = handles[handles.length - 1];
    const sdkPath = ordinaryVolumePath(heldImage.handle, false);
    const sdkImage = retain(sdkPath, false);
    if (ordinaryVolumePath(sdkImage, false).toLowerCase() !== sdkPath.toLowerCase()
      || !fileIdentity(sdkImage).equals(fileIdentity(heldImage.handle))) throw new MxcImagePathUnverifiedError();
    return { command: `"${sdkPath}"${command.slice(match[0].length)}`, release };
  } catch (error) {
    release();
    throw error;
  }
}
