import type { SessionMetadataRead } from "../../memory/session-metadata-read.js";

/** What a store answers for this record; nothing is a chat without one. */
export function storedMetadata(metadata: null | undefined): { failure: "missing" };
export function storedMetadata<T>(metadata: T | null | undefined): SessionMetadataRead<T>;
export function storedMetadata<T>(metadata: T | null | undefined): SessionMetadataRead<T> {
  return metadata === null || metadata === undefined ? { failure: "missing" } : { metadata };
}
