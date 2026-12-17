import type * as Ffi from "koffi";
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
const FILE_WRITE_RIGHTS = 0x500d0116;
const FOLDER_WRITE_RIGHTS = 0x500d0156;

/** True unless it is owned by SYSTEM, Administrators or TrustedInstaller and only they hold write or write-equivalent
 * rights on it, through an explicit or an inherited entry. An unrestricted DACL or an entry type this cannot read counts
 * as another writer. Deny entries grant nothing; an inherit-only entry (CREATOR OWNER's included) grants nothing here and
 * is judged on each checked child it reached. */
export function hasUntrustedInstallWriters(dacl: Pick<WindowsDacl, "owner" | "nullDacl" | "aces"> | null | undefined, folder: boolean): boolean {
  if (dacl === null || dacl === undefined || dacl.nullDacl) return true;
  return !TRUSTED_WRITERS.has(dacl.owner) || hasUntrustedAclWriters(dacl, folder, TRUSTED_WRITERS);
}

export function hasUntrustedAclWriters(dacl: Pick<WindowsDacl, "nullDacl" | "aces">, folder: boolean, trustedWriters: ReadonlySet<string>): boolean {
  if (dacl.nullDacl) return true;
  const rights = folder ? FOLDER_WRITE_RIGHTS : FILE_WRITE_RIGHTS;
  return dacl.aces.some(ace => {
    if (ace.type === 1 || ace.type === 6) return false;
    if (ace.type !== 0 && ace.type !== 5) return true;
    return (ace.flags & 0x08) === 0 && (ace.mask & rights) !== 0 && (ace.sid === null || !trustedWriters.has(ace.sid));
  });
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
