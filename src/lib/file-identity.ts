import { type BigIntStats, closeSync, fchmodSync, fstatSync, lstatSync, mkdtempSync, openSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep } from "../shared/abortable-deadline.js";

export type FileIdentity = Pick<BigIntStats, "dev" | "ino">;

function hasExactIdentity(identity: FileIdentity): boolean {
  return typeof identity.dev === "bigint" && typeof identity.ino === "bigint";
}

/** Use bigint stats; numeric file identifiers may have already lost identity bits. */
export function sameFileIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return hasExactIdentity(left) && hasExactIdentity(right)
    && left.dev === right.dev && left.ino === right.ino;
}

export function fileIdentityKey(identity: FileIdentity): string {
  if (!hasExactIdentity(identity)) throw new TypeError("File identity requires bigint identifiers");
  return `${identity.dev}:${identity.ino}`;
}

type BirthStats = Pick<BigIntStats, "birthtimeNs" | "ctimeNs">;

/**
 * Whether this host's birth times are real. Where statx is unavailable (a kernel before 4.11, or a seccomp profile
 * that refuses it) libuv reports the change time as the birth time, and a folder's change time moves whenever an entry
 * is added, so a recorded "birth" would refuse every healthy launch. Probed once: a file whose change time was moved
 * must keep its birth time. A zero birth time is statx answering for a filesystem that keeps none (review #764 P3-1):
 * statx is there, so the host's birth times are real where a filesystem has them; each entry's own zero is checked in
 * `reportedBirthTimeNs`. `stat` and `touch` are the probe's own file operations, replaceable by a unit test.
 */
export async function probeBirthTimes(
  stat: () => BirthStats,
  touch: () => void,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<boolean> {
  const before = stat();
  if (before.birthtimeNs === 0n) return true;
  // Try immediately on fine clocks. If creation and chmod share a tick, retain
  // all five delayed checks before falling back to device and inode alone.
  for (let attempt = 0; attempt <= 5; attempt += 1) {
    if (attempt > 0) await wait(10);
    touch();
    const after = stat();
    if (after.ctimeNs !== before.ctimeNs) return after.birthtimeNs === before.birthtimeNs;
  }
  // The change time never moved: nothing shows the birth time is its own, so it is not used.
  return false;
}

let birthTimesReal: boolean | undefined;
let preparing: Promise<void> | undefined;

/** The probe could not make its file: named, never a raw errno out of a folder identity. */
export class BirthTimeProbeError extends Error {
  override readonly name = "BirthTimeProbeError";
  constructor(folder: string, cause: unknown) {
    super(`Cannot probe this host's birth times: no probe file in ${folder}`, { cause });
  }
}

async function probeHostBirthTimes(): Promise<boolean> {
  let folder: string;
  try {
    folder = mkdtempSync(join(tmpdir(), "ave-birth-probe-"));
  } catch (error) {
    throw new BirthTimeProbeError(tmpdir(), error);
  }
  // Keep the file pinned across turns. Check the same lstat semantics as folder
  // lookups, but only change the opened file, never a replacement at its path.
  const file = join(folder, "probe");
  let fd: number | undefined;
  let pinned: FileIdentity | undefined;
  let mode = 0o600;
  const stat = () => {
    const entry = lstatSync(file, { bigint: true });
    if (!pinned || !sameFileIdentity(pinned, entry)) throw new BirthTimeProbeError(folder, new Error("Probe file changed"));
    return entry;
  };
  try {
    fd = openSync(file, "wx", 0o600);
    const handle = fd;
    pinned = fstatSync(handle, { bigint: true });
    return await probeBirthTimes(stat, () => {
      mode = mode === 0o600 ? 0o400 : 0o600;
      fchmodSync(handle, mode);
    });
  } finally {
    if (fd !== undefined) {
      try {
        if (mode === 0o400) fchmodSync(fd, 0o600);
        stat();
        rmSync(file, { force: true });
      } finally {
        closeSync(fd);
      }
    }
    rmdirSync(folder);
  }
}

/** Complete the host probe before entering synchronous ranking or mutation. Concurrent
 * launches share a single probe. Publish only after cleanup, and retry after errors. */
export function prepareBirthTimeProbe(): Promise<void> {
  if (birthTimesReal !== undefined) return Promise.resolve();
  preparing ??= probeHostBirthTimes().then((real) => {
    birthTimesReal = real;
  }).finally(() => {
    preparing = undefined;
  });
  return preparing;
}

/** @internal — tests only: probe again on the next read. */
export function _forgetBirthTimeProbeForTest(): void {
  preparing = undefined;
  birthTimesReal = undefined;
}

/** Never weaken an identity to device and inode while the host capability is unknown. */
export function reportedBirthTimeNs(entry: BirthStats): bigint | undefined {
  if (entry.birthtimeNs === 0n) return undefined;
  if (birthTimesReal === undefined) throw new Error("Prepare host birth times before reading a folder identity");
  return birthTimesReal ? entry.birthtimeNs : undefined;
}
