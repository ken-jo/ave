import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { join, parse, toNamespacedPath } from "node:path";
import type * as Ffi from "koffi";
import { t } from "../i18n/index.js";
import { WINDOWS_DRIVE_FIXED, windowsDriveType } from "../shared/windows-drive-type.js";

const DIRECTORY_ACCESS = 0x1 | 0x80 | 0x100000; // FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE
const DIRECTORY_SHARE = 0x1 | 0x2; // FILE_SHARE_READ | FILE_SHARE_WRITE
const DIRECTORY_FLAGS = 0x02000000 | 0x00200000; // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT

/** Listing access participates in sharing checks. Omitting delete sharing pins the opened directory's name. */
export function bindDirectoryOpen(kernel: Ffi.LibraryHandle): (name: string) => number | bigint | undefined {
  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
  return name => {
    const handle = open(name, DIRECTORY_ACCESS, DIRECTORY_SHARE, null, 3, DIRECTORY_FLAGS, null);
    return !handle || handle === -1 || handle === -1n ? undefined : handle;
  };
}

let bound: ((path: string) => (() => void) | undefined) | undefined;
function openDirectory(path: string): (() => void) | undefined {
  bound ??= (() => {
    const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
    const kernel = (requireNative("koffi") as typeof Ffi).load("kernel32.dll");
    const open = bindDirectoryOpen(kernel);
    const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
    return (name: string) => {
      const handle = open(toNamespacedPath(name));
      return handle === undefined ? undefined : () => { close(handle); };
    };
  })();
  return bound(path);
}

/** Hold the `.git` folder of each write root until the returned release, as the working directory is held. Git changes
 * entries inside it and keeps working. A folder that cannot be held refuses the launch on a fixed drive; other drives may not support this open. */
export function holdGitFolders(roots: readonly string[], open = openDirectory): () => void {
  const held: (() => void)[] = [];
  const release = (): void => { for (const close of held.splice(0)) close(); };
  for (const path of new Set(roots.map(root => join(root, ".git")))) {
    let close: (() => void) | undefined;
    try {
      if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
      close = open(path);
    } catch (error) {
      // A write root can be a single file. Any other failure is decided below, like a refused open.
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") continue;
    }
    if (close !== undefined) held.push(close);
    else if (windowsDriveType(parse(path).root) === WINDOWS_DRIVE_FIXED) {
      release();
      throw new Error(t("sandboxPolicy.windowsGitFolderInUse"));
    }
  }
  return release;
}
