/** What an extension declares it does by itself, in the shape the install page and its settings show. */
export interface PluginBackgroundWork {
  networkHosts: string[];
  /** The extension's own words for why it connects there; shown as its claim, never judged. */
  networkReason: string | null;
  alerts: Array<{ id: string; label: { en: string } & Record<string, string> }>;
  suggestions: string[];
  llm: boolean;
  workers: boolean;
}

/** The work a review shows and the hash its answer names; main holds the same hash and compares both with what was installed. */
export interface PluginBackgroundWorkReview {
  reviewSha256: string;
  work: PluginBackgroundWork;
  /** What the installed version declares, so a review can mark what is new; null when none is running. */
  installed: PluginBackgroundWork | null;
  /** Everything in `work` is already allowed for this source. */
  allowed: boolean;
}
