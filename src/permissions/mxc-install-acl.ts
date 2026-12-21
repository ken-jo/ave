import type * as Ffi from "koffi";
import { createRequire } from "node:module";
import { win32 as winPath } from "node:path";
import { MxcImagePathUnverifiedError, MxcInstallAclWeakError } from "./mxc-extension-errors.js";
import { admitWindowsReparse, readWindowsDacls, type WindowsDacl } from "../shared/windows-path-facts.js";

// The per-machine install's own writers: SYSTEM, Administrators and TrustedInstaller. A standard user, the installing
// user included, cannot write the payload under Program Files, including its executable and resources.
const TRUSTED_WRITERS: ReadonlySet<string> = new Set([
  "S-1-5-18", "S-1-5-32-544", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
]);
// Write and write-equivalent rights, generic forms included: write data or add file, append or add subdirectory, write
// extended attributes, write attributes, delete, WRITE_DAC, WRITE_OWNER, and on a folder delete-child.
export const FILE_WRITE_RIGHTS = 0x500d0116;
export const FOLDER_WRITE_RIGHTS = 0x500d0156;

/** True unless it is owned by SYSTEM, Administrators or TrustedInstaller and only they hold write or write-equivalent
 * rights on it, through an explicit or an inherited entry. An unrestricted DACL or an entry type this cannot read counts
 * as another writer. Deny entries grant nothing; an inherit-only entry (CREATOR OWNER's included) grants nothing here and
 * is judged on each checked child it reached. */
export function hasUntrustedInstallWriters(dacl: Pick<WindowsDacl, "owner" | "nullDacl" | "aces"> | null | undefined, folder: boolean): boolean {
  return hasUntrustedWriters(dacl, folder ? FOLDER_WRITE_RIGHTS : FILE_WRITE_RIGHTS, TRUSTED_WRITERS);
}

/** The same rule over a caller's trusted set and rights mask: the owner must be trusted and no other SID may hold `rights`. */
export function hasUntrustedWriters(dacl: Pick<WindowsDacl, "owner" | "nullDacl" | "aces"> | null | undefined, rights: number,
  trustedWriters: ReadonlySet<string>): boolean {
  if (dacl === null || dacl === undefined || dacl.nullDacl) return true;
  return !trustedWriters.has(dacl.owner) || untrustedAclWriter(dacl, rights, trustedWriters) !== undefined;
}

export function hasUntrustedAclWriters(dacl: Pick<WindowsDacl, "nullDacl" | "aces">, folder: boolean, trustedWriters: ReadonlySet<string>): boolean {
  return dacl.nullDacl || untrustedAclWriter(dacl, folder ? FOLDER_WRITE_RIGHTS : FILE_WRITE_RIGHTS, trustedWriters) !== undefined;
}

/** The first entry that grants `rights` to a SID outside `trustedWriters`: its SID, or "unknown" for an unreadable entry. */
export function untrustedAclWriter(dacl: Pick<WindowsDacl, "aces">, rights: number, trustedWriters: ReadonlySet<string>): string | undefined {
  const ace = dacl.aces.find(ace => {
    if (ace.type === 1 || ace.type === 6) return false;
    if (ace.type !== 0 && ace.type !== 5) return true;
    return (ace.flags & 0x08) === 0 && (ace.mask & rights) !== 0 && (ace.sid === null || !trustedWriters.has(ace.sid));
  });
  return ace === undefined ? undefined : ace.sid ?? "unknown";
}

/** Verify the executable, its resources, and the parent that can replace the resources directory. */
export function assertMxcInstallAcl(executablePath: string, resourcesPath: string): void {
  const [executable] = readWindowsDacls([executablePath], { access: true });
  const [resources] = readWindowsDacls([resourcesPath], { parent: true, access: true });
  if (executable?.exists !== true || executable.directory || admitWindowsReparse(executable, "evidence") !== true
    || resources?.exists !== true || !resources.directory || admitWindowsReparse(resources, "evidence") !== true
    || hasUntrustedInstallWriters(executable.dacl, false) || hasUntrustedInstallWriters(resources.dacl, true)
    || hasUntrustedInstallWriters(resources.parent, true)) throw new MxcInstallAclWeakError();
}

const MACHINE_PROGRAM_FILES_ID = Buffer.from("b6635e90bfc14e49b29c65b732d3d21a", "hex");

export function findCurrentMachineInstallRoot(): string | undefined {
  const ffi: typeof Ffi = createRequire(import.meta.url)("koffi");
  return findMachineInstallRoot(ffi, process.execPath);
}

export function findMachineInstallRoot(ffi: typeof Ffi, executable: string, system?: string): string | undefined {
  if (system === undefined) {
    const kernel = ffi.load("kernel32.dll");
    const directory = Buffer.alloc(32768 * 2);
    const length = kernel.func("uint32_t __stdcall GetSystemDirectoryW(void *, uint32_t)")(directory, 32768);
    if (!length || length >= 32768) throw new MxcImagePathUnverifiedError();
    system = directory.toString("utf16le", 0, length * 2);
  }
  const knownFolder = ffi.load(winPath.join(system, "shell32.dll")).func("int32_t __stdcall SHGetKnownFolderPath(const void *, uint32_t, void *, _Out_ void **)");
  const free = ffi.load(winPath.join(system, "ole32.dll")).func("void __stdcall CoTaskMemFree(void *)");
  const output = [null];
  try {
    if (knownFolder(MACHINE_PROGRAM_FILES_ID, 0x4000, null, output) !== 0 || !output[0]) {
      throw new MxcImagePathUnverifiedError();
    }
    const programFiles = ffi.decode.string16(output[0]);
    if (!/^[a-z]:\\/iu.test(programFiles)) throw new MxcImagePathUnverifiedError();
    const relative = winPath.relative(programFiles, winPath.dirname(executable));
    if (!relative || relative === ".." || relative.startsWith("..\\") || winPath.isAbsolute(relative)) return undefined;
    return winPath.join(programFiles, relative);
  } finally {
    if (output[0]) free(output[0]);
  }
}
