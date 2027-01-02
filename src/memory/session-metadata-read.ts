/** What a read of a chat's stored record says. A failure other than `missing` and `isolated` says nothing about the chat. */
import { t } from "../i18n/index.js";
import { SESSION_DAMAGED, SESSION_UNREADABLE } from "../shared/session-unreadable.js";
import type { SessionMetadata } from "./session-repository.js";

type SessionMetadataFailure = "missing" | "isolated" | "damaged" | "locked" | "unreadable";
export type SessionMetadataRead<T = SessionMetadata> = { metadata: T } | { failure: SessionMetadataFailure };

export class SessionMetadataUnreadableError extends Error {
  readonly code: typeof SESSION_DAMAGED | typeof SESSION_UNREADABLE;

  constructor(damaged = false) {
    super(t(damaged ? "be_memoryManager.sessionDamaged" : "be_memoryManager.sessionUnreadable"));
    this.code = damaged ? SESSION_DAMAGED : SESSION_UNREADABLE;
    this.name = "SessionMetadataUnreadableError";
  }
}

/** Whether the read says nothing about the chat: neither its record nor that it has none. */
export function cannotBeRead(read: SessionMetadataRead<unknown>): boolean {
  return "failure" in read && read.failure !== "missing" && read.failure !== "isolated";
}

/** The code to refuse with when the read says nothing about the chat, else undefined. */
export function unreadableCode(read: SessionMetadataRead<unknown>): string | undefined {
  if (!cannotBeRead(read)) return undefined;
  return "failure" in read && read.failure === "damaged" ? SESSION_DAMAGED : SESSION_UNREADABLE;
}

/** The record, or null for a chat that has none. Throws when that cannot be told: the step it was read for must not go on. */
export function knownMetadata<T>(read: SessionMetadataRead<T>): T | null {
  if ("metadata" in read) return read.metadata;
  if (cannotBeRead(read)) throw new SessionMetadataUnreadableError(unreadableCode(read) === SESSION_DAMAGED);
  return null;
}

/** The record, or null for any failure. Only for a list, a title, or a step that is refused without the record. */
export function metadataIfReadable<T>(read: SessionMetadataRead<T>): T | null {
  return "failure" in read ? null : read.metadata;
}

/** Opens a chat for the person. A damaged record is replaced first, with a copy beside it: the chat then has no project and no model.
 * Nobody else may open it that way: a schedule or an app command would act on a chat it knows nothing about. */
export async function openForPerson<T>(
  sessions: { replaceDamagedMetadata(sessionId: string): Promise<string | undefined> } | undefined, sessionId: string, open: () => Promise<T>,
): Promise<{ opened: T; savedDetailsCopy?: string }> {
  try {
    return { opened: await open() };
  } catch (error) {
    if (!(error instanceof SessionMetadataUnreadableError) || error.code !== SESSION_DAMAGED || !sessions) throw error;
  }
  const savedDetailsCopy = await sessions.replaceDamagedMetadata(sessionId);
  return { opened: await open(), ...(savedDetailsCopy === undefined ? {} : { savedDetailsCopy }) };
}
