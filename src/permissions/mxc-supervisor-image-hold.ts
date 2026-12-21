import { readdirSync } from "node:fs";
import { treeDigest } from "../marketplace/resolve/tree-digest.js";
import { isMxcSealedDependencyPin, type MxcSealedDependencyPin } from "./mxc-extension-protocol.js";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { win32 as winPath } from "node:path";
import type * as Ffi from "koffi";
import { WINDOWS_DRIVE_FIXED } from "../shared/windows-drive-type.js";
import { MxcImagePathUnverifiedError, MxcInstallAclWeakError } from "./mxc-extension-errors.js";
import { FILE_WRITE_RIGHTS, FOLDER_WRITE_RIGHTS, hasUntrustedInstallWriters, hasUntrustedWriters } from "./mxc-install-acl.js";
import type { MxcImageDacl } from "./mxc-supervisor-image-dacl.js";

const WINDOWS_SYSTEM_SID = "S-1-5-18";
const WINDOWS_ADMINISTRATORS_SID = "S-1-5-32-544";

/** The user this supervisor runs as, from its own process token. */
function tokenUserSid(ffi: typeof Ffi, kernel: Ffi.LibraryHandle, advapi: Ffi.LibraryHandle): string {
  const current = kernel.func("void * __stdcall GetCurrentProcess()");
  const openToken = advapi.func("bool __stdcall OpenProcessToken(void *, uint32_t, _Out_ void **)");
  const information = advapi.func("bool __stdcall GetTokenInformation(void *, int, void *, uint32_t, _Out_ uint32_t *)");
  const stringify = advapi.func("bool __stdcall ConvertSidToStringSidW(const void *, _Out_ void **)");
  const free = kernel.func("void * __stdcall LocalFree(void *)");
  const close = kernel.func("bool __stdcall CloseHandle(void *)");
  const token = [null];
  if (!openToken(current(), 0x8, token) || !token[0]) throw new MxcImagePathUnverifiedError();
  const buffer = Buffer.alloc(512);
  try {
    if (!information(token[0], 1, buffer, buffer.length, [0])) throw new MxcImagePathUnverifiedError();
  } finally { close(token[0]); }
  const text = [null];
  if (!stringify(ffi.decode(buffer, "void *"), text) || !text[0]) throw new MxcImagePathUnverifiedError();
  try { return ffi.decode.string16(text[0]); } finally { free(text[0]); }
}

export function mxcRuntimeWriters(ffi: typeof Ffi, kernel: Ffi.LibraryHandle, advapi: Ffi.LibraryHandle): ReadonlySet<string> {
  return new Set([tokenUserSid(ffi, kernel, advapi), WINDOWS_SYSTEM_SID, WINDOWS_ADMINISTRATORS_SID]);
}

export interface MxcHeldSupervisorImage {
  command: string;
  chain: readonly MxcHeldImageEntry[];
  release(): void;
}

export interface MxcHeldImageEntry {
  path: string;
  identity: string;
}

const VOLUME_PATH = /^\\\\\?\\Volume\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}\\/iu;
const NATIVE_VOLUME_PATH = /^\\Device\\HarddiskVolume\d+\\/iu;
const VOLUME_NAME_GUID = 1;
const VOLUME_NAME_NT = 2;
const GLOBAL_ROOT = "\\\\.\\GLOBALROOT";
const SYSTEM_DEVICE_MAP = "\\\\?\\GLOBALROOT\\GLOBAL??\\";

type NativeHandle = number | bigint;

/** Use the managed-image hold for a shell image with an already issued identity and digest. */
export function holdVerifiedWindowsImage(path: string, identity: string, digest: string | undefined): () => void {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const root = winPath.parse(path).root;
  return holdMxcSupervisorImage(ffi.load("kernel32.dll"), `"${path}"`, root, () => undefined, root, path, digest, identity).release;
}

/** Prove paths against the system device map and the handle's two independent volume names. */
export function proveMxcFixedVolume(
  kernel: Ffi.LibraryHandle,
  root: string,
  anchor: string,
  retainAnchor: (path: string) => NativeHandle,
  ordinaryPath: (handle: NativeHandle, directory: boolean, volumeName?: number) => string,
  fileIdentity: (handle: NativeHandle) => Buffer,
  refused: () => Error,
  notFixed: () => Error = refused,
): {
  volumeIdentity: string;
  anchorIdentity: Buffer;
  verify(handle: NativeHandle, path: string, directory: boolean): string;
} {
  const driveType = kernel.func("uint32_t __stdcall GetDriveTypeW(str16)");
  if (driveType(root) !== WINDOWS_DRIVE_FIXED) throw notFixed();
  const verifiedRoot = retainAnchor(SYSTEM_DEVICE_MAP + anchor);
  const verifiedRootPath = ordinaryPath(verifiedRoot, true);
  const volume = VOLUME_PATH.exec(verifiedRootPath)?.[0];
  const nativeRootPath = ordinaryPath(verifiedRoot, true, VOLUME_NAME_NT);
  const nativeVolume = NATIVE_VOLUME_PATH.exec(nativeRootPath)?.[0];
  const anchorSuffix = anchor.slice(3).toLowerCase();
  if (!volume || verifiedRootPath.slice(volume.length).toLowerCase() !== anchorSuffix
    || !nativeVolume || nativeRootPath.slice(nativeVolume.length).toLowerCase() !== anchorSuffix) {
    throw refused();
  }
  const anchorIdentity = fileIdentity(verifiedRoot);
  return {
    volumeIdentity: volume.toLowerCase(),
    anchorIdentity,
    verify(handle, path, directory) {
      const suffix = path.slice(3);
      const nativePath = ordinaryPath(handle, directory, VOLUME_NAME_NT);
      if (ordinaryPath(handle, directory).toLowerCase() !== (volume + suffix).toLowerCase()
        || nativePath.toLowerCase() !== (nativeVolume + suffix).toLowerCase()) {
        throw refused();
      }
      return nativePath;
    },
  };
}

/** Find the boot-defined drive alias and prove it names the kernel's system root. */
export function mxcBootDrive(kernel: Ffi.LibraryHandle): string {
  const systemDirectory = Buffer.alloc(32768 * 2);
  const units = kernel.func("uint32_t __stdcall GetSystemWindowsDirectoryW(void *, uint32_t)")(systemDirectory, systemDirectory.length / 2);
  if (!units || units >= systemDirectory.length / 2) throw new MxcImagePathUnverifiedError();
  const directory = systemDirectory.toString("utf16le", 0, units * 2);
  if (!/^[a-z]:\\/iu.test(directory)) throw new MxcImagePathUnverifiedError();
  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
  const query = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const identify = (path: string): Buffer => {
    const handle = open(path, 0x80, 7, null, 3, 0x02200000, null);
    if (!handle || handle === -1 || handle === -1n) throw new MxcImagePathUnverifiedError();
    try {
      const id = Buffer.alloc(24);
      if (!query(handle, 18, id, id.length)) throw new MxcImagePathUnverifiedError();
      return id;
    } finally { close(handle); }
  };
  const boot = identify("\\\\?\\GLOBALROOT\\SystemRoot");
  if (!identify(SYSTEM_DEVICE_MAP + directory).equals(boot) || !identify(directory).equals(boot)) {
    throw new MxcImagePathUnverifiedError();
  }
  return directory.slice(0, 3);
}

function heldImageDigest(kernel: Ffi.LibraryHandle, handle: NativeHandle): string {
  const read = kernel.func("int __stdcall ReadFile(intptr_t, void *, uint32_t, void *, void *)");
  const hash = createHash("sha256");
  const bytes = Buffer.alloc(64 * 1024);
  const bytesRead = Buffer.alloc(4);
  for (;;) {
    if (!read(handle, bytes, bytes.length, bytesRead, null)) throw new MxcImagePathUnverifiedError();
    const count = bytesRead.readUInt32LE();
    if (count === 0) break;
    if (count > bytes.length) throw new MxcImagePathUnverifiedError();
    hash.update(bytes.subarray(0, count));
  }
  return hash.digest("hex");
}

function assertHeldImageDigest(kernel: Ffi.LibraryHandle, handle: NativeHandle, expected: string): void {
  if (heldImageDigest(kernel, handle) !== expected) throw new MxcImagePathUnverifiedError();
}

/** Use the same file modes and paths as the seal. Hash through read-only shared handles and keep them all,
 * including delayed loads. Only the executable chain goes back to the host as image identity evidence. */
function holdDependencyTree(pin: MxcSealedDependencyPin, hold: (path: string, directory: boolean) => NativeHandle,
  kernel: Ffi.LibraryHandle): void {
  const files: { path: string; executable: boolean; sha256: string }[] = [];
  const walk = (directory: string, prefix: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = prefix + entry.name;
      const absolute = winPath.join(directory, entry.name);
      const handle = hold(absolute, entry.isDirectory());
      if (entry.isDirectory()) walk(absolute, `${path}/`);
      else if (path !== ".ave-seal.json") {
        files.push({ path, executable: pin.executables.includes(path), sha256: heldImageDigest(kernel, handle) });
      }
    }
  };
  walk(pin.root, "");
  if (!files.some(file => file.executable && winPath.join(pin.root, file.path) === pin.image)
    || treeDigest(files) !== pin.treeDigest) throw new MxcImagePathUnverifiedError();
}

/** Hold the exact image name passed to the native launcher and each ancestor below the volume root. */
export function holdMxcSupervisorImage(
  kernel: Ffi.LibraryHandle,
  command: string,
  installRoot: string,
  readDacl: (handle: number | bigint) => MxcImageDacl | undefined,
  bootDrive: string,
  managedPythonImage?: string,
  managedPythonImageSha256?: string,
  expectedImageIdentity?: string,
  /** A development build's staged copy: the anchor is the staged root, its chain may also be written by the user who
   * staged it, and the held image must have the pinned digest. Its only caller is `mxc-dev-staged-image.ts`. */
  devStaged?: { readonly imageSha256: string; readonly trustedWriters: ReadonlySet<string> },
): MxcHeldSupervisorImage {
  return holdImage(kernel, command, installRoot, readDacl, bootDrive,
    { managedPythonImage, managedPythonImageSha256, expectedImageIdentity, devStaged });
}

type SealedDependency = MxcSealedDependencyPin & { readonly trustedWriters: ReadonlySet<string> };

export function holdMxcSealedDependencyImage(
  kernel: Ffi.LibraryHandle,
  command: string,
  installRoot: string,
  readDacl: (handle: number | bigint) => MxcImageDacl | undefined,
  bootDrive: string,
  dependency: SealedDependency,
): MxcHeldSupervisorImage {
  return holdImage(kernel, command, installRoot, readDacl, bootDrive, { dependency });
}

function holdImage(
  kernel: Ffi.LibraryHandle,
  command: string,
  installRoot: string,
  readDacl: (handle: number | bigint) => MxcImageDacl | undefined,
  bootDrive: string,
  options: {
    managedPythonImage?: string;
    managedPythonImageSha256?: string;
    expectedImageIdentity?: string;
    devStaged?: { readonly imageSha256: string; readonly trustedWriters: ReadonlySet<string> };
    dependency?: SealedDependency;
  },
): MxcHeldSupervisorImage {
  const { managedPythonImage, managedPythonImageSha256, expectedImageIdentity, devStaged, dependency } = options;
  if (devStaged !== undefined && managedPythonImage !== undefined) throw new MxcImagePathUnverifiedError();
  const match = /^(?:"([^"]+)"|([^" \t]+))(?=[ \t]|$)/u.exec(command);
  const image = match?.[1] ?? match?.[2];
  if (!match || !image || !/^[a-z]:\\/iu.test(image) || !/\.(?:exe|com)$/iu.test(image)) {
    throw new MxcImagePathUnverifiedError();
  }
  if (dependency && !isMxcSealedDependencyPin({
    image: dependency.image, root: dependency.root, treeDigest: dependency.treeDigest, executables: dependency.executables,
  }, image)) throw new MxcImagePathUnverifiedError();
  const managedImage = dependency?.image ?? managedPythonImage;
  const relative = winPath.relative(installRoot, image);
  if (!/^[a-z]:\\/iu.test(installRoot) || (managedImage === undefined
    ? !relative || relative === ".." || relative.startsWith("..\\") || winPath.isAbsolute(relative)
    : image !== managedImage)) {
    throw new MxcImagePathUnverifiedError();
  }
  const root = image.slice(0, 3);
  if (managedImage === undefined
    && (root.toLowerCase() !== bootDrive.toLowerCase() || root.toLowerCase() !== installRoot.slice(0, 3).toLowerCase())) {
    throw new MxcImagePathUnverifiedError();
  }
  const components = image.slice(root.length).split("\\");
  if (components.some(part => !part || /[<>:"/|?*]/u.test(part) || /[. ]$/u.test(part) || [...part].some(character => character < " "))) {
    throw new MxcImagePathUnverifiedError();
  }

  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
  const attributes = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const finalPath = kernel.func("uint32_t __stdcall GetFinalPathNameByHandleW(intptr_t, void *, uint32_t, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const handles: { handle: number | bigint; entry: string; directory: boolean; identity: Buffer }[] = [];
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
    const ordinaryPath = (handle: number | bigint, directory: boolean, volumeName = VOLUME_NAME_GUID): string => {
      if (!attributes(handle, 9, info, info.length)) throw new MxcImagePathUnverifiedError();
      const flags = info.readUInt32LE();
      if ((flags & 0x400) !== 0 || ((flags & 0x10) !== 0) !== directory) throw new MxcImagePathUnverifiedError();
      const units = finalPath(handle, name, name.length / 2, volumeName);
      if (units === 0 || units >= name.length / 2) throw new MxcImagePathUnverifiedError();
      return name.toString("utf16le", 0, units * 2);
    };
    // Anchor the install directory or managed image drive through the system's
    // DOS device map independently of the caller's map.
    const anchor = managedImage === undefined ? installRoot : root;
    const volume = proveMxcFixedVolume(kernel, root, anchor, path => retain(path, true), ordinaryPath,
      fileIdentity, () => new MxcImagePathUnverifiedError());
    const verifiedRootId = volume.anchorIdentity;
    const verifyOrdinary = (held: typeof handles[number]): string => volume.verify(held.handle, held.entry, held.directory);
    for (const [index, component] of components.entries()) {
      entry = winPath.join(entry, component);
      const directory = index < components.length - 1;
      const handle = retain(entry, directory);
      const identity = fileIdentity(handle);
      const held = { handle, entry, directory, identity };
      handles.push(held);
      verifyOrdinary(held);
      if (!identity.subarray(0, 8).equals(verifiedRootId.subarray(0, 8))
        || (managedImage === undefined && entry.toLowerCase() === installRoot.toLowerCase()
          && !identity.equals(verifiedRootId))) {
        throw new MxcImagePathUnverifiedError();
      }
    }
    if (dependency) {
      const chain = new Map(handles.map(held => [held.entry, held]));
      const check = (handle: NativeHandle, directory: boolean) => {
        if (hasUntrustedWriters(readDacl(handle), directory ? FOLDER_WRITE_RIGHTS : FILE_WRITE_RIGHTS,
          dependency.trustedWriters)) throw new MxcInstallAclWeakError();
      };
      for (const held of handles) check(held.handle, held.directory);
      holdDependencyTree(dependency, (path, directory) => {
        const handle = chain.get(path)?.handle ?? retain(path, directory);
        volume.verify(handle, path, directory);
        check(handle, directory);
        return handle;
      }, kernel);
      for (const held of handles) verifyOrdinary(held);
      return { command, chain: handles.map(held => ({ path: held.entry, identity: held.identity.toString("hex") })), release };
    }
    if (managedPythonImage !== undefined) {
      for (const held of handles) verifyOrdinary(held);
      const leaf = handles[handles.length - 1];
      if (expectedImageIdentity !== undefined) {
        const fileId = BigInt(`0x${Buffer.from(leaf.identity.subarray(8)).reverse().toString("hex")}`);
        if (expectedImageIdentity !== `file:${leaf.identity.readBigUInt64LE(0)}:${fileId}`) throw new MxcImagePathUnverifiedError();
      }
      if (managedPythonImageSha256 === undefined) throw new MxcImagePathUnverifiedError();
      assertHeldImageDigest(kernel, leaf.handle, managedPythonImageSha256);
      return {
        command,
        chain: handles.map(held => ({ path: held.entry, identity: held.identity.toString("hex") })),
        release,
      };
    }
    if (!handles.some(held => held.entry.toLowerCase() === installRoot.toLowerCase())) throw new MxcImagePathUnverifiedError();
    // Protect the install root's reachability through its own parents as well as the image below it.
    // An attribute-only writer can change reparse metadata even while another handle withholds write sharing.
    for (const held of [...handles].reverse()) {
      const weak = devStaged === undefined ? hasUntrustedInstallWriters(readDacl(held.handle), held.directory)
        : hasUntrustedWriters(readDacl(held.handle), held.directory ? FOLDER_WRITE_RIGHTS : FILE_WRITE_RIGHTS, devStaged.trustedWriters);
      if (weak) throw new MxcInstallAclWeakError();
    }
    const heldImage = handles[handles.length - 1];
    if (devStaged !== undefined) assertHeldImageDigest(kernel, heldImage.handle, devStaged.imageSha256);
    for (const held of handles.slice(0, -1)) verifyOrdinary(held);
    // For both SDK calls, Ave retains ordinary ancestors and the leaf with read-only sharing,
    // checks the install chain and ACLs, derives the native path and volume from the held leaf,
    // and checks the exact-token reopen against its identity. These checks cover Ave's opens.
    // If an SDK lookup uses the caller's effective logon device map, a medium-integrity peer
    // in the same logon session that can affect that map could shadow GLOBALROOT. Other logon
    // sessions and accounts have distinct maps. Low-integrity and AppContainer processes cannot
    // shadow it for a non-sandboxed caller's lookup. Both native lookup contexts and shadowability
    // on supported builds remain unverified. The Windows extension policy contract records
    // the owner acceptance and the object-bound and suspended-launch closure criteria.
    const sdkPath = GLOBAL_ROOT + verifyOrdinary(heldImage);
    const sdkImage = retain(sdkPath, false);
    verifyOrdinary({ ...heldImage, handle: sdkImage });
    if (!fileIdentity(sdkImage).equals(heldImage.identity)) throw new MxcImagePathUnverifiedError();
    return {
      command: `"${sdkPath}"${command.slice(match[0].length)}`,
      chain: handles.map(held => ({ path: held.entry, identity: held.identity.toString("hex") })),
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}
