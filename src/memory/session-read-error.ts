import { isRecord } from "../shared/is-record.js";

/** A directory entry cannot be used as a session ID. */
export class InvalidSessionFilenameError extends Error {}

export function isSessionIoError(error: unknown): boolean {
  return isRecord(error) && typeof error.code === "string" && typeof error.syscall === "string";
}
