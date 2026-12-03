import { lstat, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { admitWindowsReparse, pinWindowsPaths } from "../../shared/windows-path-facts.js";
import { treeDigest } from "../resolve/tree-digest.js";
import type { ContentFile } from "./kinds.js";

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
  return process.platform !== "win32" && (mode & 0o111) !== 0;
}

export function installFileMode(file: ContentFile): number {
  return file.executable === true ? 0o700 : 0o600;
}

async function assertInstalledDirectory(dir: string): Promise<void> {
  if (process.platform !== "win32") {
    if (!(await lstat(dir)).isDirectory()) throw new Error("Installed package root is not a directory");
    return;
  }
  const [facts] = pinWindowsPaths([resolve(dir)]);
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
      if (entry.isDirectory()) {
        directories.add(path);
        await walk(full, path);
      } else if (entry.isFile()) files.push({ path, data: await readFile(full), executable: ((await lstat(full)).mode & 0o111) !== 0 });
      else throw new Error(`${path} is not a regular file`);
    }
  };
  await walk(dir, "");
  return { files, directories };
}

export async function readInstalledFiles(dir: string): Promise<ContentFile[]> {
  if (!(await lstat(dir)).isDirectory()) throw new Error("Installed package root is not a directory");
  return (await scanInstalledTree(dir)).files;
}

export async function readVerifiedInstalledFiles(dir: string, expectedDigest: string): Promise<ContentFile[]> {
  await assertInstalledDirectory(dir);
  const { files, directories } = await scanInstalledTree(dir);
  const installed = process.platform === "win32"
    ? files.map((file) => ({ ...file, executable: false }))
    : files;
  if (digestOf(installed) !== expectedDigest) throw new Error("the installed files changed after install");
  assertInstalledDirectoryLayout(installed, directories);
  return installed;
}
