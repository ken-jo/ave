import { lstatSync, promises as fs } from "node:fs";
import { basename } from "node:path";
import { guardAtomicWritePhase, withBoundAtomicWrite, writeFileAtomic } from "./atomic-file.js";
import { withFileLock } from "./with-file-lock.js";

export type RecoveryCopyWriter = (destination: string, original: Uint8Array) => Promise<void>;

function slots(first: string) {
  return [first, `${first}.2`, `${first}.3`];
}

/** A missing name is available, a linked or non-file entry is off limits. */
function regular(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  return entry && (!entry.isFile() || entry.nlink !== 1) ? null : entry;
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
  return withFileLock(first, async () => {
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
      else if (entry.size === bytes.byteLength && (await fs.readFile(path)).equals(bytes)) return undefined;
      latest = path;
    }
    // Preserve earlier copies and rotate only the last usable slot.
    if (!latest) throw new Error("No safe recovery slot available");
    const destination = available ?? latest;
    if (publish) {
      // The profile owner stages on a private handle and controls cleanup.
      await bound(destination, () => publish(destination, bytes));
    } else {
      if (!stage) throw new Error("No safe recovery slot available");
      const name = basename(stage);
      await bound(destination, () => writeFileAtomic(destination, bytes, prepare, () => name));
    }
    return destination;
  }, { createTarget: false, beforeCoordination: admit });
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
