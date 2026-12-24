// Earlier Ave versions ran some installed CLIs from private copies. Ave starts the installed programs now, so only the removal is left.
import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { createLogger } from "../lib/logger.js";
import { renameDirectoryOnce } from "../lib/transient-fs-lock-retry.js";
import { currentProcessId, processAlive } from "./process-liveness.js";

const log = createLogger("subscription-runtime-copies");

// A copy lives at `<prefix>-<sha256>`; `<prefix>-XXXXXX` is a staging copy an Ave process left. An older Ave that still runs from a copy keeps
// `lease-<pid>` in it. `.stale` marks a copy claimed for removal.
interface CopyLayout {
  readonly prefix: "executable" | "artifact";
  // The file every live copy has; a `.stale` copy may already have lost it.
  readonly primary: string;
  readonly files: ReadonlySet<string>;
  // On macOS a copy may hold the CLI's app bundle instead.
  readonly bundle: boolean;
}

const BUNDLE = "claude.app";
const BUNDLE_EXECUTABLE = `${BUNDLE}/Contents/MacOS/claude`;

function layout(prefix: CopyLayout["prefix"], names: readonly [string, ...string[]], bundle = false): CopyLayout {
  return Object.freeze({
    prefix,
    primary: names[0],
    files: new Set(names),
    bundle,
  });
}

const exe = (platform: NodeJS.Platform, name: string): string => platform === "win32" ? `${name}.exe` : name;
const claudeLayout = (platform: NodeJS.Platform) => layout("executable", [exe(platform, "runtime")], platform === "darwin");
const codexLayout = (platform: NodeJS.Platform) => layout("artifact", [exe(platform, "codex"), exe(platform, "codex-code-mode-host")]);

const LEASE_NAME = /^lease-([1-9]\d{0,9})$/u;

interface CopyContents {
  readonly pids: readonly number[];
  readonly files: readonly string[];
  readonly bytes: number;
}

// The regular files below one bundle directory, or null when it is a link or holds anything but directories and regular files.
async function bundleFiles(path: string, name = BUNDLE): Promise<{ readonly name: string; readonly bytes: number }[] | null> {
  const stat = await fs.lstat(path);
  if (stat.isFile()) return name === BUNDLE ? null : [{ name, bytes: stat.size }];
  if (!stat.isDirectory()) return null;
  const files: { readonly name: string; readonly bytes: number }[] = [];
  for (const entry of await fs.readdir(path)) {
    const nested = await bundleFiles(join(path, entry), `${name}/${entry}`);
    if (!nested) return null;
    files.push(...nested);
  }
  return files;
}

// Remove the directories an emptied bundle leaves; anything else that appeared in it, a link included, fails the removal and stays.
async function removeEmptyDirectories(path: string): Promise<void> {
  if (!(await fs.lstat(path)).isDirectory()) throw new Error("Unexpected entry in a runtime copy");
  for (const entry of await fs.readdir(path)) await removeEmptyDirectories(join(path, entry));
  await fs.rmdir(path);
}

// The contents of an Ave copy, or null when the entry is not exactly one: a real directory (never a link or junction) holding only regular
// files, the layout's runtime files or its app bundle plus leases, with its primary file unless it is already claimed.
async function copyContents(directory: string, copy: CopyLayout): Promise<CopyContents | null> {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  const pids: number[] = [];
  const files: string[] = [];
  let bytes = 0;
  let bundled = false;
  for (const entry of await fs.readdir(directory)) {
    if (copy.bundle && entry === BUNDLE) {
      const nested = await bundleFiles(join(directory, entry));
      if (!nested) return null;
      bundled = true;
      for (const file of nested) {
        files.push(file.name);
        bytes += file.bytes;
      }
      continue;
    }
    const lease = LEASE_NAME.exec(entry);
    if (!copy.files.has(entry) && !lease) return null;
    if (!lease && !/^(?:runtime|codex|codex-code-mode-host)(?:\.exe)?$/u.test(entry)) return null;
    const path = join(directory, entry);
    const file = await fs.lstat(path);
    if (!file.isFile() || file.isSymbolicLink()) return null;
    bytes += file.size;
    if (lease) pids.push(Number(lease[1]));
    else files.push(entry);
  }
  if (bundled && files.includes(copy.primary)) return null;
  const primary = bundled ? BUNDLE_EXECUTABLE : copy.primary;
  return files.includes(primary) || directory.endsWith(".stale") ? { pids, files, bytes } : null;
}

// Remove one unreferenced copy file by file, never following links. The rename claims it first: Windows refuses it while any handle inside is
// open. A running image allows the rename but not the unlink, so a copy whose primary file cannot go is renamed back; one that lost its primary
// stays claimed for the next sweep. Returns false when the copy was kept.
async function removeCopy(directory: string, copy: CopyLayout): Promise<boolean> {
  // This process holds none; a lease under its pid is from an exited process.
  const leased = (pids: readonly number[]): boolean => pids.some((pid) => pid !== currentProcessId() && processAlive(pid));
  const contents = await copyContents(directory, copy);
  if (!contents || leased(contents.pids)) return false;
  const claimed = directory.endsWith(".stale") ? directory : `${directory}.stale`;
  const restore = async (): Promise<false> => {
    if (claimed !== directory) await renameDirectoryOnce(claimed, directory).catch(() => undefined);
    return false;
  };
  if (claimed !== directory) {
    try { await renameDirectoryOnce(directory, claimed); } catch { return false; }
    // An older Ave may have written its lease between the first check and the claim.
    const recheck = await copyContents(claimed, copy).catch(() => null);
    if (!recheck || leased(recheck.pids)) return restore();
  }
  const isPrimary = (file: string): boolean => file === copy.primary || copy.bundle && file === BUNDLE_EXECUTABLE;
  const files = [...contents.files].sort((left, right) => Number(isPrimary(right)) - Number(isPrimary(left)));
  for (const [index, file] of files.entries()) {
    const path = join(claimed, file);
    try {
      await fs.unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return index === 0 ? restore() : false;
    }
  }
  for (const entry of await fs.readdir(claimed)) {
    const lease = join(claimed, entry);
    if (LEASE_NAME.test(entry)) await fs.unlink(lease);
    else if (copy.bundle && entry === BUNDLE) await removeEmptyDirectories(join(claimed, entry));
  }
  await fs.rmdir(claimed);
  log.info({ event: "subscription_runtime_copy_removed", copy: basename(directory), bytes: contents.bytes },
    "subscription_runtime_copy_removed");
  return true;
}

// Remove the root's Ave copies that no live Ave process holds. A locked, running or leased copy stays for a later full check.
async function sweepStaleCopies(runtimeDirectory: string, copy: CopyLayout): Promise<void> {
  // The prefix is fixed here, whatever the layout says.
  const prefix = copy.prefix === "artifact" ? "artifact" : "executable";
  const name = new RegExp(`^${prefix}-(?:[0-9a-f]{64}|[A-Za-z0-9]{6})(?:\\.stale)?$`, "u");
  for (const entry of await fs.readdir(runtimeDirectory)) {
    if (name.test(entry)) await removeCopy(join(runtimeDirectory, entry), copy).catch(() => false);
  }
}

export async function removeClaudeCodeCopies(runtimeDirectory: string, platform: NodeJS.Platform): Promise<void> {
  await sweepStaleCopies(runtimeDirectory, claudeLayout(platform)).catch(() => undefined);
}

export async function removeCodexCopies(runtimeDirectory: string, platform: NodeJS.Platform): Promise<void> {
  await sweepStaleCopies(runtimeDirectory, codexLayout(platform)).catch(() => undefined);
}
