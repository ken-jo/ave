import { lstatSync, promises as fs } from "node:fs";
import { basename } from "node:path";
import { writeFileAtomic } from "./atomic-file.js";
import { withFileLock } from "./with-file-lock.js";

function slots(first: string) {
  return [first, `${first}.2`, `${first}.3`];
}

function regular(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error("Invalid recovery file");
  return entry;
}

/** The caller admits the containing directory. Serialize the bounded set so
 * only the owner may clean an interrupted stage. Never modify the source. */
export async function preserveRecoveryCopy(
  first: string, bytes: Uint8Array, prepare: (path: string) => Promise<void>,
): Promise<boolean> {
  await prepare(first);
  return withFileLock(first, async () => {
    const stage = `${first}.pending`;
    if (regular(stage)) await fs.unlink(stage);
    const paths = slots(first);
    let available: string | undefined;
    for (const path of paths) {
      const entry = regular(path);
      if (!entry) available ??= path;
      else if (entry.size === bytes.byteLength && (await fs.readFile(path)).equals(bytes)) return false;
    }
    // Keep the first and second distinct originals. The third slot tracks the latest.
    await writeFileAtomic(available ?? paths[2], bytes, prepare, () => basename(stage));
    return true;
  }, { createTarget: false });
}

export async function removeRecoveryCopies(first: string): Promise<void> {
  for (const path of [...slots(first), `${first}.pending`]) {
    if (regular(path)) await fs.unlink(path);
  }
}
