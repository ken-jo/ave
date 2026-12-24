/** The folder a Windows container check runs in. It lives for one check; the name carries the process that owns it. */
import { rmdirSync } from "node:fs";
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../lib/logger.js";
import { processAlive } from "../main/process-liveness.js";

const log = createLogger("mxc-probe-directory");

const PREFIX = "ave-mxc-probe-";
/** `mkdtemp` adds six characters. Versions before the owner was recorded wrote no process id. */
const NAME = /^ave-mxc-probe-(?:([1-9]\d{0,9})-)?[A-Za-z0-9]{6}$/;
/** Without an owner only age tells, and a check ends after about a minute. */
const UNOWNED_MIN_AGE_MS = 24 * 60 * 60 * 1_000;
/** Past the busy part of the start, yet early enough that a series of short runs cleans up too. */
const SWEEP_DELAY_MS = 5_000;

const live = new Set<string>();

/** A quit does not wait for a running check, so its `finally` may never run. A folder a container still holds stays for the sweep. */
function removeLiveAtExit(): void {
  for (const path of live) {
    try { rmdirSync(path); } catch { /* Held or not empty. */ }
  }
}

export async function createMxcProbeDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), `${PREFIX}${process.pid}-`));
  if (live.size === 0) process.once("exit", removeLiveAtExit);
  live.add(path);
  return path;
}

export async function removeMxcProbeDirectory(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
  live.delete(path);
  if (live.size === 0) process.removeListener("exit", removeLiveAtExit);
}

/** Removes the folders of checks whose process ended first. A link is never followed, and a folder still held stays. */
export async function sweepMxcProbeDirectories(root = tmpdir(), now = Date.now()): Promise<number> {
  let removed = 0;
  for (const name of await readdir(root)) {
    const match = NAME.exec(name);
    if (match === null) continue;
    const path = join(root, name);
    try {
      const stats = await lstat(path);
      if (!stats.isDirectory()) continue;
      const owner = match[1];
      if (owner === undefined ? now - Math.max(stats.birthtimeMs, stats.mtimeMs) < UNOWNED_MIN_AGE_MS : processAlive(Number(owner))) continue;
      await rm(path, { recursive: true });
      removed += 1;
    } catch { /* Held, or already gone: the next start tries again. */ }
  }
  return removed;
}

/** Runs a few seconds after the sandbox step of the start, without blocking it, and never keeps the process alive. */
export function scheduleMxcProbeDirectorySweep(): void {
  setTimeout(() => {
    void sweepMxcProbeDirectories().then(
      (removed) => { if (removed > 0) log.info("removed %d left-behind container check folders", removed); },
      (error: unknown) => { log.warn("container check folder sweep failed (%s)", (error as NodeJS.ErrnoException).code ?? "error"); },
    );
  }, SWEEP_DELAY_MS).unref();
}
