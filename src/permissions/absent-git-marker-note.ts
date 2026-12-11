import { win32 } from "node:path";
import { t } from "../i18n/index.js";

/**
 * The note for a failed command whose git could not read an absent `.git` this launch denied at a write root: the container
 * refuses reads of a denied absent name, so git reports it as unreadable instead of walking on. Git's own output is kept as
 * it is. PowerShell reports a failed native command as 1, so git's 128 is not required.
 */
export function absentGitMarkerNote(output: string, exitCode: number | null | undefined, deniedMarkers: readonly string[],
  exists: (path: string) => boolean): string | undefined {
  if (exitCode === 0 || exitCode === null || exitCode === undefined) return undefined;
  const denied = new Set(deniedMarkers.filter(path => /[\\/]\.git$/iu.test(path)).map(path => win32.resolve(path).toLowerCase()));
  for (const match of output.matchAll(/^fatal: error reading '([^'\r\n]+)'\r?$/gmu)) {
    const [, reported = ""] = match;
    const marker = win32.resolve(reported);
    if (denied.has(marker.toLowerCase()) && !exists(marker)) return t("sandboxPolicy.absentGitMarker");
  }
  return undefined;
}
