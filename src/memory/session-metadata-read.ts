/** What a read of a chat's stored record says. A failure other than `missing` and `isolated` says nothing about the chat. */
import { t } from "../i18n/index.js";
import type { SessionMetadata } from "./session-repository.js";

type SessionMetadataFailure = "missing" | "isolated" | "damaged" | "locked" | "unreadable";
export type SessionMetadataRead<T = SessionMetadata> = { metadata: T } | { failure: SessionMetadataFailure };

export class SessionMetadataUnreadableError extends Error {
  constructor() {
    super(t("be_memoryManager.sessionUnreadable"));
    this.name = "SessionMetadataUnreadableError";
  }
}

/** Whether the read says nothing about the chat: neither its record nor that it has none. */
export function cannotBeRead(read: SessionMetadataRead<unknown>): boolean {
  return "failure" in read && read.failure !== "missing" && read.failure !== "isolated";
}

/** The record, or null for a chat that has none. Throws when that cannot be told: the step it was read for must not go on. */
export function knownMetadata<T>(read: SessionMetadataRead<T>): T | null {
  if ("metadata" in read) return read.metadata;
  if (cannotBeRead(read)) throw new SessionMetadataUnreadableError();
  return null;
}

/** The record, or null for any failure. Only for a list, a title, or a step that is refused without the record. */
export function metadataIfReadable<T>(read: SessionMetadataRead<T>): T | null {
  return "failure" in read ? null : read.metadata;
}
