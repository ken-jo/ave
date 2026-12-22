import { readdirSync } from "node:fs";
import { win32 } from "node:path";
import type * as Ffi from "koffi";
import { treeDigest } from "../marketplace/resolve/tree-digest.js";
import { DependencySealMismatchError, MxcImagePathUnverifiedError, MxcInstallAclWeakError } from "./mxc-extension-errors.js";
import type { MxcSealedDependencyPin } from "./mxc-extension-protocol.js";
import { FILE_WRITE_RIGHTS, FOLDER_WRITE_RIGHTS, hasUntrustedWriters } from "./mxc-install-acl.js";
import type { MxcImageDacl } from "./mxc-supervisor-image-dacl.js";
import { mxcImageFileQueries, proveMxcFixedVolume, readMxcImageSha256, type MxcHeldImageEntry } from "./mxc-supervisor-image-hold.js";

/** The authenticated start frame binds the installed path to the inner command. Report its identity for
 * admission, then read the sealed bytes only after authorization. No open file crosses either boundary. */
export function inspectMxcSealedDependency(
  kernel: Ffi.LibraryHandle,
  pin: MxcSealedDependencyPin,
  readDacl: (handle: number | bigint) => MxcImageDacl | undefined,
  trustedWriters: ReadonlySet<string>,
) {
  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const attributes = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const { fileIdentity, ordinaryPath } = mxcImageFileQueries(kernel);
  const drive = win32.parse(pin.image).root;
  const openEntry = (path: string, directory: boolean): number | bigint => {
    // Open the reparse point itself. Share read, write and delete even during the check.
    const handle = open(path, directory ? 0x20001 : 0x80000000, 7, null, 3, 0x02200000, null);
    if (!handle || handle === -1 || handle === -1n) throw new MxcImagePathUnverifiedError();
    return handle;
  };
  const checkVolume = () => {
    let anchor: number | bigint | undefined;
    try {
      return proveMxcFixedVolume(kernel, drive, drive, path => {
        anchor = openEntry(path, true);
        return anchor;
      }, ordinaryPath, fileIdentity, () => new MxcImagePathUnverifiedError());
    } finally {
      if (anchor !== undefined) close(anchor);
    }
  };
  const inspect = <T>(volume: ReturnType<typeof checkVolume>, path: string, directory: boolean, read: (handle: number | bigint) => T): T => {
    const handle = openEntry(path, directory);
    try {
      volume.verify(handle, path, directory);
      if (hasUntrustedWriters(readDacl(handle), directory ? FOLDER_WRITE_RIGHTS : FILE_WRITE_RIGHTS, trustedWriters)) {
        throw new MxcInstallAclWeakError();
      }
      return read(handle);
    } finally { close(handle); }
  };
  const measureChain = (volume: ReturnType<typeof checkVolume>) => {
    const chain: MxcHeldImageEntry[] = [];
    let path = drive;
    for (const part of pin.image.slice(drive.length).split("\\")) {
      path = win32.join(path, part);
      const id = inspect(volume, path, path !== pin.image, fileIdentity);
      if (!id.subarray(0, 8).equals(volume.anchorIdentity.subarray(0, 8))) throw new MxcImagePathUnverifiedError();
      chain.push({ path, identity: id.toString("hex") });
    }
    return chain;
  };
  const chain = measureChain(checkVolume());
  const verifyBeforeLaunch = () => {
    const volume = checkVolume();
    // Keep both identity checks binding, but let a completed digest mismatch explain a content change.
    let identityChanged = measureChain(volume).some((entry, index) => entry.identity !== chain[index].identity);
    const files: { path: string; executable: boolean; sha256: string }[] = [];
    // Preserve the store's read-only and single-link checks on the same handles used for hashing.
    const tagInfo = Buffer.alloc(8);
    const standardInfo = Buffer.alloc(24);
    const walk = (directory: string, prefix: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = prefix + entry.name;
        const absolute = win32.join(directory, entry.name);
        inspect(volume, absolute, entry.isDirectory(), handle => {
          if (entry.isDirectory()) return;
          if (!attributes(handle, 9, tagInfo, tagInfo.length) || !attributes(handle, 1, standardInfo, standardInfo.length)) {
            throw new MxcImagePathUnverifiedError();
          }
          if ((tagInfo.readUInt32LE() & 1) === 0 || standardInfo.readUInt32LE(16) !== 1) throw new DependencySealMismatchError();
          if (path !== ".ave-seal.json") {
            if (absolute === pin.image && fileIdentity(handle).toString("hex") !== chain.at(-1)?.identity) {
              identityChanged = true;
            }
            files.push({ path, executable: pin.executables.includes(path), sha256: readMxcImageSha256(kernel, handle) });
          }
        });
        if (entry.isDirectory()) walk(absolute, `${path}/`);
      }
    };
    walk(pin.root, "");
    if (!files.some(file => file.executable && win32.join(pin.root, file.path) === pin.image)
      || treeDigest(files) !== pin.treeDigest) throw new DependencySealMismatchError();
    if (identityChanged) throw new MxcImagePathUnverifiedError();
  };
  return { chain, verifyBeforeLaunch };
}
