import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { openReadOnlyFile } from "../../shared/ave-home-authority.js";
import { admitWindowsReparse, pinWindowsPathForRead } from "../../shared/windows-path-facts.js";
import { treeDigest } from "../resolve/tree-digest.js";
import type { ContentFile } from "./kinds.js";
import { hostPlatform } from "../../shared/platform.js";

const WINDOWS_JUNCTION_TAG = 0xa0000003;
const WINDOWS_SYMLINK_TAG = 0xa000000c;

export function digestOf(files: readonly ContentFile[]): string {
  return treeDigest(files.map((file) => ({ ...file, executable: file.executable === true })));
}

function assertInstalledDirectoryLayout(files: readonly ContentFile[], directories: ReadonlySet<string>): void {
  // The writer creates only file parents. The verified file paths therefore
  // define the layout even when the receipt predates folder evidence.
  const expected = new Set<string>();
  for (const { path } of files) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      const parent = path.slice(0, slash);
      if (expected.has(parent)) break;
      expected.add(parent);
    }
  }
  for (const path of directories) {
    if (!expected.delete(path)) throw new Error(`Unexpected installed directory: ${path}`);
  }
  for (const path of expected) throw new Error(`Missing installed directory: ${path}`);
}

export function installedExecutable(mode: number): boolean {
  return hostPlatform.mode.executable(mode);
}

export function installFileMode(file: ContentFile): number {
  return file.executable === true ? 0o700 : 0o600;
}

async function assertInstalledDirectory(dir: string): Promise<void> {
  if (process.platform !== "win32") {
    if (!(await lstat(dir)).isDirectory()) throw new Error("Installed package root is not a directory");
    return;
  }
  const facts = await pinWindowsPathForRead(resolve(dir));
  if (facts?.exists === true && (!facts.directory || facts.reparseTag === WINDOWS_JUNCTION_TAG || facts.reparseTag === WINDOWS_SYMLINK_TAG)) {
    throw new Error("Installed package root is not a directory");
  }
  if (facts?.exists !== true || facts.volumeSerialNumber === null || facts.fileIndex === null
    || admitWindowsReparse(facts) !== true) {
    throw new Error("Installed package root failed Windows path evidence");
  }
  const stat = await lstat(dir, { bigint: true });
  if (!stat.isDirectory() || stat.dev !== BigInt(facts.volumeSerialNumber) || stat.ino !== BigInt(facts.fileIndex)) {
    throw new Error("Installed package root changed after Windows path evidence");
  }
}

async function scanInstalledTree(dir: string): Promise<{ files: ContentFile[]; directories: Set<string> }> {
  const files: ContentFile[] = [];
  const directories = new Set<string>();
  const walk = async (current: string, prefix: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      const before = await lstat(full, { bigint: true });
      if (entry.isDirectory() && before.isDirectory()) {
        directories.add(path);
        await walk(full, path);
      } else if (entry.isFile() && before.isFile()) {
        const handle = await openReadOnlyFile(full);
        try {
          const opened = await handle.stat({ bigint: true });
          if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.mode !== before.mode) {
            throw new Error(`${path} changed before installed content verification`);
          }
          files.push({ path, data: await handle.readFile(), executable: (opened.mode & 0o111n) !== 0n });
        } finally {
          await handle.close();
        }
      } else throw new Error(`${path} is not a regular file or directory`);
      const after = await lstat(full, { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.mode !== before.mode) {
        throw new Error(`${path} changed during installed content verification`);
      }
    }
  };
  await walk(dir, "");
  return { files, directories };
}

export async function readInstalledFiles(dir: string): Promise<ContentFile[]> {
  if (!(await lstat(dir)).isDirectory()) throw new Error("Installed package root is not a directory");
  return (await scanInstalledTree(dir)).files;
}

export async function readVerifiedInstalledFiles(dir: string, expectedDigest: string, executablePaths?: readonly string[]): Promise<ContentFile[]> {
  await assertInstalledDirectory(dir);
  const { files, directories } = await scanInstalledTree(dir);
  const executable = executablePaths && new Set(executablePaths);
  for (const file of files) {
    if (process.platform === "win32") file.executable = executable?.has(file.path) ?? false;
    else if (executable && file.executable !== executable.has(file.path)) throw new Error("the installed files changed executable mode");
  }
  if (digestOf(files) !== expectedDigest) throw new Error("the installed files changed after install");
  assertInstalledDirectoryLayout(files, directories);
  return files;
}
