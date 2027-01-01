import { lstatSync, promises as fs } from "node:fs";
import { basename } from "node:path";
import { writeFileAtomic } from "./atomic-file.js";
import { withFileLock } from "./with-file-lock.js";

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
): Promise<string | undefined> {
  await prepare(first);
  return withFileLock(first, async () => {
    let stage: string | undefined;
    let available: string | undefined;
    let latest: string | undefined;
    for (const path of slots(first)) {
      const pending = `${path}.pending`;
      const stale = regular(pending);
      if (stale) await fs.unlink(pending);
      if (stale !== null) stage ??= pending;
      const entry = regular(path);
      if (entry === null) continue;
      if (!entry) available ??= path;
      else if (entry.size === bytes.byteLength && (await fs.readFile(path)).equals(bytes)) return undefined;
      latest = path;
    }
    // Preserve earlier copies and rotate only the last usable slot.
    if (!stage || !latest) throw new Error("No safe recovery slot available");
    const name = basename(stage);
    const destination = available ?? latest;
    await writeFileAtomic(destination, bytes, prepare, () => name);
    return destination;
  }, { createTarget: false });
}

/** Remove copies under the same lock, using the caller's directory authority. */
export async function removeRecoveryCopies(first: string, remove: (path: string) => Promise<void>): Promise<void> {
  await withFileLock(first, async () => {
    for (const path of slots(first)) {
      for (const entry of [path, `${path}.pending`]) {
        if (regular(entry)) await remove(entry);
      }
    }
  }, { createTarget: false });
}
