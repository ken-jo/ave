/** What Windows answers while another program holds a file. File-only retries exclude directory errors and ENOENT so missing sources remain distinguishable from locks. */
export const RENAME_FILE_LOCK_CODES: ReadonlySet<string> = new Set([
  "EPERM",
  "EACCES",
  "EBUSY",
]);
