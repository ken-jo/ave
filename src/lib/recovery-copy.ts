import { constants, lstatSync, promises as fs, type Stats } from "node:fs";
import { basename } from "node:path";
import { guardAtomicWritePhase, withBoundAtomicWrite, writeFileAtomic } from "./atomic-file.js";
import { withFileLock } from "./with-file-lock.js";

export interface RecoveryCopyWriter {
  holdDirectory?(): { verify(): void; close(): void };
  write(destination: string, original: Uint8Array): Promise<void>;
}

function slots(first: string) {
  return [first, `${first}.2`, `${first}.3`];
}

/** A missing name is available, a linked or non-file entry is off limits. */
function regular(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  return entry && (!entry.isFile() || entry.nlink !== 1) ? null : entry;
}

// A retry can encounter a very large identical transcript. Compare one
// bounded window at a time and never accept a file that changed as we read it.
async function matchesCopy(path: string, expected: Stats, bytes: Uint8Array): Promise<boolean> {
  const same = (file: Stats | null | undefined) => file?.isFile() && file.nlink === 1
    && file.dev === expected.dev && file.ino === expected.ino && file.size === expected.size
    && file.ctimeMs === expected.ctimeMs && file.mtimeMs === expected.mtimeMs;
  const input = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!same(await input.stat())) throw new Error("Recovery slot changed");
    const window = Buffer.allocUnsafe(Math.min(64 * 1024, bytes.byteLength));
    let offset = 0;
    while (offset < bytes.byteLength) {
      const length = Math.min(window.length, bytes.byteLength - offset);
      const { bytesRead } = await input.read(window, 0, length, offset);
      if (!bytesRead) throw new Error("Recovery slot truncated");
      if (!window.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead))) break;
      offset += bytesRead;
    }
    if (!same(regular(path))) throw new Error("Recovery slot changed");
    return offset === bytes.byteLength;
  } finally {
    await input.close();
  }
}

/** The caller admits the containing directory. Serialize the bounded set so
 * only the owner may clean an interrupted stage. Never modify the source. */
export async function preserveRecoveryCopy(
  first: string, bytes: Uint8Array, prepare: (path: string) => Promise<void>,
  admit?: Parameters<typeof withBoundAtomicWrite>[1], publish?: RecoveryCopyWriter,
): Promise<string | undefined> {
  // The destination changes when a slot is occupied. Bind the actual
  // destination for each effect, not just the name of the first slot.
  const bound = <T>(path: string, work: () => T) => admit ? withBoundAtomicWrite(path, admit, work) : work();
  await bound(first, () => prepare(first));
  // Hold the whole folder chain even when an identical copy avoids a write.
  const held = publish?.holdDirectory?.();
  const verify = held ? () => { admit?.(); held.verify(); } : admit;
  return withFileLock(first, async () => {
    verify?.();
    let stage: string | undefined;
    let available: string | undefined;
    let latest: string | undefined;
    for (const path of slots(first)) {
      if (!publish) {
        const pending = `${path}.pending`;
        const stale = regular(pending);
        if (stale) await bound(pending, () => guardAtomicWritePhase(pending, () => fs.unlink(pending)));
        if (stale !== null) stage ??= pending;
      }
      const entry = regular(path);
      if (entry === null) continue;
      if (!entry) available ??= path;
      else if (entry.size === bytes.byteLength && await matchesCopy(path, entry, bytes)) {
        verify?.();
        return undefined;
      }
      latest = path;
    }
    // Preserve earlier copies and rotate only the last usable slot.
    if (!latest) throw new Error("No safe recovery slot available");
    const destination = available ?? latest;
    await bound(destination, () => {
      // The profile owner stages on a private handle and controls cleanup.
      if (publish) {
        verify?.();
        return publish.write(destination, bytes);
      }
      if (!stage) throw new Error("No safe recovery slot available");
      const name = basename(stage);
      return writeFileAtomic(destination, bytes, prepare, () => name);
    });
    return destination;
  }, { createTarget: false, beforeCoordination: verify }).finally(() => held?.close());
}

/** Remove copies under the same lock, using the caller's directory authority. */
export async function removeRecoveryCopies(first: string, remove: (path: string) => Promise<void>, admit: () => void): Promise<void> {
  await withFileLock(first, async () => {
    for (const path of slots(first)) {
      for (const entry of [path, `${path}.pending`]) {
        if (regular(entry)) await remove(entry);
      }
    }
  }, { createTarget: false, beforeCoordination: admit });
}
