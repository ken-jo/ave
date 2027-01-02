/** What the person ended holds in this run, and the file still says otherwise: after a restart it may be back. */
export const ENDED_NOT_SAVED = "ended-not-saved";

export class EndedNotSavedError extends Error {
  /** `detail` keeps the first failure's own words where the caller shows or logs them. */
  constructor(cause: unknown, detail?: string) {
    super(detail === undefined ? ENDED_NOT_SAVED : `${ENDED_NOT_SAVED}: ${detail}`, { cause });
  }
}
