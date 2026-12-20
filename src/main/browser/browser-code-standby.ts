/**
 * Standby browser code children, one per conversation session at most, keyed by the session that will use it. A standby
 * is a fresh child started ahead of the session's next browser_execute run: it has run no script, and the run that takes
 * it is the only script it ever runs. Kept apart from the child launcher so session teardown can end standbys without
 * loading it.
 */
export interface BrowserCodeStandbyEntry {
  /** Ends the standby: stops a launch in progress, or releases the started child. Safe to call more than once. */
  release(): void;
}

const standbys = new Map<string, BrowserCodeStandbyEntry>();

export function hasBrowserCodeStandby(key: string): boolean {
  return standbys.has(key);
}

export function putBrowserCodeStandby(key: string, entry: BrowserCodeStandbyEntry): void {
  if (standbys.has(key)) throw new Error("A browser code standby already exists for this session");
  standbys.set(key, entry);
}

/** Removes and returns the session's standby; the caller owns it from then on. */
export function takeBrowserCodeStandby(key: string): BrowserCodeStandbyEntry | undefined {
  const entry = standbys.get(key);
  standbys.delete(key);
  return entry;
}

/** Forgets the entry if it is still the session's standby, without releasing it. */
export function dropBrowserCodeStandby(key: string, entry: BrowserCodeStandbyEntry): void {
  if (standbys.get(key) === entry) standbys.delete(key);
}

/** Ends the standbys of the sessions that match: on session end, a sandbox status change, or quit. */
export function releaseBrowserCodeStandbys(matches: (key: string) => boolean): void {
  for (const [key, entry] of [...standbys]) {
    if (!matches(key)) continue;
    standbys.delete(key);
    entry.release();
  }
}
