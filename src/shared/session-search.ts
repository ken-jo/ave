/**
 * Why a conversation search has no answer. `busy`: conversations changed while the index was being checked, a new search
 * can succeed. `unavailable`: the index cannot be used on this PC at the moment. `off`: indexing is turned off.
 */
export type SessionSearchGap = "busy" | "unavailable" | "off";

export interface SessionSearchUnanswered {
  readonly unanswered: SessionSearchGap;
}
