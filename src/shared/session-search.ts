/**
 * Why a conversation search has no answer. `busy`: conversations changed while the index was being checked, a new search
 * can succeed. `unavailable`: the index cannot be used on this PC at the moment. `off`: indexing is turned off.
 */
export type SessionSearchGap = "busy" | "unavailable" | "off";

/** The most conversations one search returns; an answer of this length may leave out more. */
export const SESSION_SEARCH_LIMIT = 50;

export interface SessionSearchUnanswered {
  readonly unanswered: SessionSearchGap;
}
