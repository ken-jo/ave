import { sep } from "node:path";
import type { FilesystemPathEntry } from "../../permissions/sandbox-config-types.js";

/** Compare drive separators while retaining names and the directory marker. */
export function writeDenyPaths(config: { filesystem: { denyWrite: readonly FilesystemPathEntry[] } }): string[] {
  return config.filesystem.denyWrite.map(entry => {
    const path = typeof entry === "string" ? entry : entry.path;
    return /^[A-Za-z]:[\\/][^:]*$/u.test(path) ? path.replace(/[\\/]/gu, sep) : path;
  });
}

/** The paths of policy rows, whether plain spellings or admitted entries. */
export function entryPaths(entries: readonly FilesystemPathEntry[] | undefined): string[] {
  return (entries ?? []).map(entry => typeof entry === "string" ? entry : entry.path);
}
