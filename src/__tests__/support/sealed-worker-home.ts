import { win32 } from "node:path";
import { FOLDER_WRITE_RIGHTS, hasUntrustedWriters } from "../../permissions/mxc-install-acl.js";
import { readWindowsDacls, WINDOWS_ADMINISTRATORS_SID, WINDOWS_SYSTEM_SID } from "../../shared/windows-path-facts.js";

/** Protecting the per-file home cannot change its parents. The supervisor checks each one below the volume root. */
export function assertSealedWorkerHomeAncestors(home: string): void {
  const paths: string[] = [];
  for (let path = win32.dirname(home); path !== win32.dirname(path); path = win32.dirname(path)) paths.unshift(path);
  const facts = readWindowsDacls(paths, { batch: true });
  for (const [index, path] of paths.entries()) {
    const row = facts[index];
    if (!row?.directory || hasUntrustedWriters(row.dacl, FOLDER_WRITE_RIGHTS,
      new Set([row.currentUserSid, WINDOWS_SYSTEM_SID, WINDOWS_ADMINISTRATORS_SID]))) {
      throw new Error("Cannot verify sealed worker image permissions at " + path
        + ". Set AVE_TEST_TMP_ROOT under directories owned and writable only by the test user, SYSTEM or Administrators.");
    }
  }
}
