import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { renameDirectory, renameDirectoryOnce } from "../lib/transient-fs-lock-retry.js";
import {
  CodexExecutableArtifactError, copyNativeExecutableFile, openExecutableFile, verifyCodexExecutableArtifact,
} from "./codex-executable-artifact.js";
import {
  assertCodexPrivateRuntimeDirectory, createPrivateObjects, createPrivateTempDirectory, type CodexLocationTrustInputs,
} from "./codex-executable-location.js";
import { isNativeExecutableFile } from "./native-executable-format.js";

// Copies live at `executable-<sha256>` so a start with unchanged source bytes reuses the sealed copy after the same checks a fresh copy gets.
// `executable-XXXXXX` is a staging copy (or one left by an older Ave); `.stale` marks a copy claimed for removal.
const COPY_NAME = /^executable-(?:[0-9a-f]{64}|[A-Za-z0-9]{6})(?:\.stale)?$/u;
const LEASE_NAME = /^lease-([1-9]\d{0,9})$/u;
// This process's holds per copy directory; the first hold writes `lease-<pid>` so another Ave process keeps the copy.
const holds = new Map<string, number>();
// Lease writes and unlinks per directory run in order, so a late unlink never removes a newer hold's lease.
const leaseOps = new Map<string, Promise<void>>();
// Runtime directories swept by this process; later pins sweep again only after they publish a new copy.
const swept = new Set<string>();

function runtimeName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "runtime.exe" : "runtime";
}

function leaseOp(directory: string, op: () => Promise<void>): Promise<void> {
  const next = (leaseOps.get(directory) ?? Promise.resolve()).then(op);
  leaseOps.set(directory, next.catch(() => undefined));
  return next;
}

function drop(directory: string): boolean {
  const count = holds.get(directory) ?? 0;
  if (count > 1) holds.set(directory, count - 1);
  else holds.delete(directory);
  return count <= 1;
}

async function hold(directory: string): Promise<void> {
  const count = holds.get(directory) ?? 0;
  holds.set(directory, count + 1);
  if (count) return;
  try {
    await leaseOp(directory, async () => {
      if (!holds.has(directory)) return;
      try {
        await fs.writeFile(join(directory, `lease-${process.pid}`), "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        // A lease left under this pid by an exited process is adopted; the sweep only accepts regular lease files.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    });
  } catch (error) {
    drop(directory);
    throw error;
  }
}

async function release(directory: string): Promise<void> {
  if (!drop(directory)) return;
  await leaseOp(directory, async () => {
    if (!holds.has(directory)) await fs.unlink(join(directory, `lease-${process.pid}`));
  }).catch(() => undefined);
}

function moveHold(from: string, to: string): void {
  const count = holds.get(from);
  holds.delete(from);
  if (count) holds.set(to, (holds.get(to) ?? 0) + count);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only a definite "no such process" frees the lease; anything else keeps the copy.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// This process's own hold counts whatever the lease files say; a lease under this pid without a hold is from an exited process.
function leased(directory: string, pids: readonly number[]): boolean {
  return holds.has(directory) || pids.some((pid) => pid !== process.pid && processAlive(pid));
}

// The lease pids of an Ave copy, or null when the entry is not exactly one: a real directory (never a link or junction) holding only regular
// files, one runtime file plus leases. A `.stale` directory may already have lost its runtime file.
async function copyLeases(directory: string, runtime: string): Promise<number[] | null> {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  const pids: number[] = [];
  let hasRuntime = false;
  for (const entry of await fs.readdir(directory)) {
    const lease = LEASE_NAME.exec(entry);
    if (entry !== runtime && !lease) return null;
    const file = await fs.lstat(join(directory, entry));
    if (!file.isFile() || file.isSymbolicLink()) return null;
    if (lease) pids.push(Number(lease[1]));
    else hasRuntime = true;
  }
  return hasRuntime || directory.endsWith(".stale") ? pids : null;
}

// Remove one unreferenced copy without following links. The rename claims it first: Windows refuses it while any handle inside is open. A running
// image allows the rename but not the unlink, so that copy is renamed back. Returns false when the copy was kept.
async function removeCopy(directory: string, runtime: string): Promise<boolean> {
  const pids = await copyLeases(directory, runtime);
  if (!pids || leased(directory, pids)) return false;
  const claimed = directory.endsWith(".stale") ? directory : `${directory}.stale`;
  const restore = async (): Promise<false> => {
    if (claimed !== directory) await renameDirectoryOnce(claimed, directory).catch(() => undefined);
    return false;
  };
  if (claimed !== directory) {
    try { await renameDirectoryOnce(directory, claimed); } catch { return false; }
    const recheck = await copyLeases(claimed, runtime).catch(() => null);
    if (!recheck || leased(directory, recheck)) return restore();
  }
  try {
    await fs.unlink(join(claimed, runtime));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return restore();
  }
  for (const entry of await fs.readdir(claimed)) {
    if (LEASE_NAME.test(entry)) await fs.unlink(join(claimed, entry));
  }
  await fs.rmdir(claimed);
  return true;
}

// Remove Ave's runtime copies that no live Ave process holds, except `current`. A locked, running or leased copy stays for a later sweep.
async function sweepStaleCopies(runtimeDirectory: string, current: string, runtime: string): Promise<void> {
  for (const entry of await fs.readdir(runtimeDirectory)) {
    const directory = join(runtimeDirectory, entry);
    if (!COPY_NAME.test(entry) || directory === current) continue;
    await removeCopy(directory, runtime).catch(() => false);
  }
}

// Hold and admit an existing keyed copy, or return null. A copy that fails any check is never run and is removed when no one else holds it.
async function reuseCopy(directory: string, runtime: string, sourceHash: string, platform: NodeJS.Platform): Promise<string | null> {
  try {
    if (!await copyLeases(directory, runtime)) return null;
    await hold(directory);
  } catch {
    return null;
  }
  try {
    await assertCodexPrivateRuntimeDirectory(directory, "native");
    const executable = join(directory, runtime);
    const file = await openExecutableFile(executable);
    try {
      if (!await isNativeExecutableFile(file, platform, process.arch)) throw new CodexExecutableArtifactError();
    } finally { await file.close(); }
    await verifyCodexExecutableArtifact({ executable, contentHash: sourceHash, companion: null }, "native");
    return directory;
  } catch {
    await release(directory);
    await removeCopy(directory, runtime).catch(() => false);
    return null;
  }
}

// Copy into a fresh staging directory, then publish it at the keyed name. When that name is taken (a concurrent copy, or an entry that is not
// Ave's), the staging copy runs as is and a later sweep removes it.
async function createCopy(
  source: string, keyed: string, runtime: string, sourceHash: string, platform: NodeJS.Platform, trustInputs: CodexLocationTrustInputs,
): Promise<string> {
  const staging = await createPrivateTempDirectory(join(dirname(keyed), "executable-"));
  try {
    await hold(staging);
    await assertCodexPrivateRuntimeDirectory(staging, "native");
    const primary = await createPrivateObjects(async (created) => {
      const copy = await copyNativeExecutableFile(source, join(staging, runtime), platform, process.arch, "native", trustInputs);
      created.push(copy.executable);
      return copy;
    });
    if (primary.contentHash !== sourceHash) throw new Error("Subscription executable changed");
  } catch (error) {
    await release(staging);
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
  try {
    await renameDirectory(staging, keyed);
  } catch {
    return staging;
  }
  moveHold(staging, keyed);
  return keyed;
}

export interface ClaudeCodeRuntimeCopy {
  readonly executable: string;
  // After the copy passed every check: sweep the other unreferenced copies once per directory, and again after each new copy.
  readonly admitted: () => Promise<void>;
  // Drops this hold; the copy stays for the next start.
  readonly release: () => Promise<void>;
  // Drops this hold and removes the copy unless another holder keeps it.
  readonly reject: () => Promise<void>;
}

// Hold a private copy of `source` whose bytes hash to `sourceHash`: the keyed copy when it passes the same checks a new one gets, else a new copy.
export async function openClaudeCodeRuntimeCopy(
  source: string, runtimeDirectory: string, sourceHash: string, platform: NodeJS.Platform, trustInputs: CodexLocationTrustInputs,
): Promise<ClaudeCodeRuntimeCopy> {
  const runtime = runtimeName(platform);
  const keyed = join(runtimeDirectory, `executable-${sourceHash}`);
  const reused = await reuseCopy(keyed, runtime, sourceHash, platform);
  const directory = reused ?? await createCopy(source, keyed, runtime, sourceHash, platform, trustInputs);
  // Each handle drops its hold once, however often release and reject are called.
  let held = true;
  const releaseOnce = async (): Promise<void> => {
    if (!held) return;
    held = false;
    await release(directory);
  };
  return Object.freeze({
    executable: join(directory, runtime),
    admitted: async () => {
      if (reused && swept.has(runtimeDirectory)) return;
      swept.add(runtimeDirectory);
      await sweepStaleCopies(runtimeDirectory, directory, runtime).catch(() => undefined);
    },
    release: releaseOnce,
    reject: async () => {
      await releaseOnce();
      await removeCopy(directory, runtime).catch(() => false);
    },
  });
}
