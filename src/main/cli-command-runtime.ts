// The real dependencies of the `ave` command install. Built only when Settings asks; the registry binding is imported only here,
// only on Windows, and only at that moment.
import { chmodSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import type { CliCommandDeps, CliCommandFs } from "./cli-command-install.js";
import { writeUtf8FileAtomicWithRetry } from "../lib/atomic-file.js";
import type { UserPathRecordFile } from "./user-path.js";
import { mainDir } from "./main-paths.js";

export const nodeCliCommandFs: CliCommandFs = {
  readText(path) {
    try {
      return readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  writeText(path, text, mode) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode });
    chmodSync(path, mode);
  },
  remove(path) {
    rmSync(path, { force: true });
  },
  isDirectory(path) {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  },
  removeEmptyDir(path) {
    rmdirSync(path);
  },
};

function expandEnvironment(value: string): string {
  return value.replace(/%([^%]+)%/gu, (match, name: string) => process.env[name] ?? match);
}

function shimDir(): string {
  if (process.platform === "win32") return process.env.LOCALAPPDATA ? win32.join(process.env.LOCALAPPDATA, "Ave", "bin") : "";
  if (process.platform === "darwin") return join(homedir(), ".local", "bin");
  return "";
}

// The PATH belongs to the Windows account, so its record sits beside the account's command folder, not in a profile.
function pathRecordFile(): UserPathRecordFile | undefined {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) return undefined;
  const path = win32.join(process.env.LOCALAPPDATA, "Ave", "cli-command-path.json");
  return {
    readText: () => nodeCliCommandFs.readText(path),
    writeText(text) {
      mkdirSync(dirname(path), { recursive: true });
      return writeUtf8FileAtomicWithRetry(path, text);
    },
    remove: () => nodeCliCommandFs.remove(path),
  };
}

export async function desktopCliCommandDeps(): Promise<CliCommandDeps> {
  const userPath = process.platform === "win32"
    ? (await import("./windows-user-path.js")).createWindowsUserPathStore()
    : undefined;
  return {
    platform: process.platform,
    execPath: process.execPath,
    cliEntryPath: join(mainDir, "ave-cli.js"),
    shimDir: shimDir(),
    fs: nodeCliCommandFs,
    userPath,
    pathRecord: pathRecordFile(),
    expand: expandEnvironment,
  };
}
