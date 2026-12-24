import { lstatSync } from "node:fs";
import { join } from "node:path";

/** What a folder's own listing holds when a repository already lives in it; a bare one keeps its files, `HEAD` among them, in the folder itself. */
export const repositoryMarkers = (bare: boolean): readonly string[] => bare ? [".git", "HEAD"] : [".git"];

/** Whether this host folder has no repository of its own. A repository above it does not count; anything that cannot be read does. */
export function hostFolderHoldsNoRepository(folder: string, bare: boolean): boolean {
  return repositoryMarkers(bare).every((name) => {
    return hostPathIsAbsent(join(folder, name));
  });
}

export function hostPathIsAbsent(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}
