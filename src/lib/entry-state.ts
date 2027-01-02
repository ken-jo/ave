import { lstatSync, opendirSync, statSync } from "node:fs";
import { dirname } from "node:path";

/**
 * What is at a path, decided once for every record that a protection rests on. `missing` only when the system says that the entry
 * itself is not there. Everything else that gives no value is `unusable`: no permission, too many open files, a folder in its
 * place, a link without a target, damaged content. An unusable entry never counts as empty and never rewrites a record.
 */
export type EntryState<T> = { state: "missing" } | { state: "good"; value: T } | { state: "unusable"; error: unknown };

const isNotFound = (error: unknown) => (error as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT";

function canList(directory: string): boolean {
  try {
    opendirSync(directory).closeSync();
    return true;
  } catch { return false; }
}

/** A name that is not found proves nothing behind a folder that cannot be listed or a link without a target. */
export function isEntryMissing(path: string): boolean {
  for (let current = path; ; current = dirname(current)) {
    try {
      lstatSync(current);
    } catch (error) {
      if (!isNotFound(error) || dirname(current) === current) return false;
      continue;
    }
    if (current === path) return false;
    try { return statSync(current).isDirectory() && (current !== dirname(path) || canList(current)); } catch { return false; }
  }
}

export function readEntryState<T>(path: string, read: (path: string) => T): EntryState<T> {
  try {
    return { state: "good", value: read(path) };
  } catch (error) {
    return isNotFound(error) && isEntryMissing(path) ? { state: "missing" } : { state: "unusable", error };
  }
}
