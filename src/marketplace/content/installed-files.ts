import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { mapBoundedInOrder } from "../../lib/bounded-map.js";
import { openReadOnlyFile } from "../../shared/ave-home-authority.js";
import { admitWindowsReparse, pinWindowsPathForRead } from "../../shared/windows-path-facts.js";
import { treeDigest } from "../resolve/tree-digest.js";
import type { ContentFile } from "./kinds.js";
import { hostPlatform } from "../../shared/platform.js";

const WINDOWS_JUNCTION_TAG = 0xa0000003;
const WINDOWS_SYMLINK_TAG = 0xa000000c;
export const CONTENT_LOAD_CONCURRENCY = 8;

// Drain in-flight handles before scratch cleanup. Stop assigning work on failure,
// but report the earliest error in traversal order even if it arrives last.
export async function readContentBatch<T>(
  items: readonly T[], read: (item: T) => Promise<ContentFile>, concurrency = CONTENT_LOAD_CONCURRENCY,
): Promise<ContentFile[]> {
  const limit = Number.isFinite(concurrency) ? Math.max(1, Math.min(CONTENT_LOAD_CONCURRENCY, Math.trunc(concurrency))) : CONTENT_LOAD_CONCURRENCY;
  let failure: { index: number; error: unknown } | undefined;
  const files: ContentFile[] = [];
  await mapBoundedInOrder(items, limit, async (item, index) => {
    if (failure && index >= failure.index) return;
    try {
      files[index] = await read(item);
    } catch (error) {
      if (!failure || index < failure.index) failure = { index, error };
    }
  });
  if (failure) throw failure.error;
  return files;
}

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

async function readInstalledFileEntry(full: string, path: string): Promise<ContentFile> {
  const before = await lstat(full, { bigint: true });
  if (!before.isFile()) throw new Error(`${path} is not a regular file or directory`);
  let file: ContentFile;
  const handle = await openReadOnlyFile(full);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.mode !== before.mode) {
      throw new Error(`${path} changed before installed content verification`);
    }
    file = { path, data: await handle.readFile(), executable: (opened.mode & 0o111n) !== 0n };
  } finally {
    await handle.close();
  }
  const after = await lstat(full, { bigint: true });
  if (after.dev !== before.dev || after.ino !== before.ino || after.mode !== before.mode) {
    throw new Error(`${path} changed during installed content verification`);
  }
  return file;
}

async function scanInstalledTree(dir: string, concurrency?: number, known?: ReadonlySet<string>): Promise<{ files: ContentFile[]; directories: Set<string> }> {
  const files: ContentFile[] = [];
  const directories = new Set<string>();
  const knownFolders = known && new Set([...known].flatMap((path) => path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"))));
  const walk = async (current: string, prefix: string): Promise<void> => {
    const entries = (await readdir(current, { withFileTypes: true })).filter(({ name }) => {
      const path = prefix ? `${prefix}/${name}` : name;
      return !known || known.has(path) || knownFolders?.has(path);
    });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (let i = 0; i < entries.length;) {
      const entry = entries[i];
      if (entry.isFile()) {
        // Never read ahead across a directory or an unverified entry.
        let end = i + 1;
        while (entries[end]?.isFile()) end++;
        const batch = await readContentBatch(entries.slice(i, end), ({ name }) =>
          readInstalledFileEntry(join(current, name), prefix ? `${prefix}/${name}` : name), concurrency);
        for (const file of batch) files.push(file);
        i = end;
        continue;
      }
      i++;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      const before = await lstat(full, { bigint: true });
      if (entry.isDirectory() && before.isDirectory()) {
        directories.add(path);
        await walk(full, path);
        const after = await lstat(full, { bigint: true });
        if (after.dev !== before.dev || after.ino !== before.ino || after.mode !== before.mode) {
          throw new Error(`${path} changed during installed content verification`);
        }
      } else {
        throw new Error(`${path} is not a regular file or directory`);
      }
    }
  };
  await walk(dir, "");
  return { files, directories };
}

export async function readInstalledFiles(dir: string, concurrency?: number): Promise<ContentFile[]> {
  if (!(await lstat(dir)).isDirectory()) throw new Error("Installed package root is not a directory");
  return (await scanInstalledTree(dir, concurrency)).files;
}

/** `known`: the paths of the installed files. Anything else in the folder is no part of the package and is left out; the digest still covers every installed file. */
export async function readVerifiedInstalledFiles(
  dir: string,
  expectedDigest: string,
  executablePaths?: readonly string[],
  concurrency?: number,
  known?: readonly string[],
): Promise<ContentFile[]> {
  await assertInstalledDirectory(dir);
  const { files, directories } = await scanInstalledTree(dir, concurrency, known && new Set(known));
  const executable = executablePaths && new Set(executablePaths);
  for (const file of files) {
    if (process.platform === "win32") file.executable = executable?.has(file.path) ?? false;
    else if (executable && file.executable !== executable.has(file.path)) throw new Error("the installed files changed executable mode");
  }
  if (digestOf(files) !== expectedDigest) throw new Error("the installed files changed after install");
  assertInstalledDirectoryLayout(files, directories);
  return files;
}
