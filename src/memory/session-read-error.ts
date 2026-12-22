import { isRecord } from "../shared/is-record.js";

/** A directory entry cannot be used as a session ID. */
export class InvalidSessionFilenameError extends Error {}

export function isSessionIoError(error: unknown): boolean {
  if (!isRecord(error) || typeof error.code !== "string") return false;
  // Whole-file reads can exceed the buffer or decoded string limit without a failed syscall.
  return typeof error.syscall === "string" || error.code === "ERR_FS_FILE_TOO_LARGE"
    || error.code === "ERR_STRING_TOO_LONG" || error.code === "ERR_BUFFER_TOO_LARGE";
}
