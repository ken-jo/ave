import type { WindowsDacl } from "../shared/windows-path-facts.js";

// The per-machine install's own writers: SYSTEM, Administrators and TrustedInstaller. A standard user, the installing
// user included, cannot write the payload under Program Files, so the record may not be weaker.
const TRUSTED_WRITERS: ReadonlySet<string> = new Set([
  "S-1-5-18", "S-1-5-32-544", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
]);
// Write and write-equivalent rights, generic forms included: write data or add file, append or add subdirectory, write
// extended attributes, write attributes, delete, WRITE_DAC, WRITE_OWNER, and on a folder delete-child.
const RECORD_WRITE_RIGHTS = 0x500d0116;
const FOLDER_WRITE_RIGHTS = 0x500d0156;

/** True unless it is owned by SYSTEM, Administrators or TrustedInstaller and only they hold write or write-equivalent
 * rights on it, through an explicit or an inherited entry. An unrestricted DACL or an entry type this cannot read counts
 * as another writer. Deny entries grant nothing; an inherit-only entry (CREATOR OWNER's included) grants nothing here and
 * is judged on each checked child it reached. */
export function mxcReleaseGateWritableByOthers(dacl: Pick<WindowsDacl, "owner" | "nullDacl" | "aces"> | null | undefined, folder: boolean): boolean {
  if (dacl === null || dacl === undefined || dacl.nullDacl) return true;
  const rights = folder ? FOLDER_WRITE_RIGHTS : RECORD_WRITE_RIGHTS;
  const trusted = (sid: string | null): boolean => sid !== null && TRUSTED_WRITERS.has(sid);
  if (!trusted(dacl.owner)) return true;
  return dacl.aces.some(ace => {
    if (ace.type === 1 || ace.type === 6) return false;
    if (ace.type !== 0 && ace.type !== 5) return true;
    return (ace.flags & 0x08) === 0 && (ace.mask & rights) !== 0 && !trusted(ace.sid);
  });
}
