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

/**
 * A browser code run that may start its session's next standby once its child is ready. A session end that lands while
 * the run is in flight marks it ended, so a late ready cannot leave a standby behind for a session that is gone.
 */
export interface BrowserCodeStandbyRun {
  readonly key: string;
  ended: boolean;
}

const liveRuns = new Set<BrowserCodeStandbyRun>();
// Set at app quit: no standby starts after it.
let closed = false;

export function beginBrowserCodeStandbyRun(key: string): BrowserCodeStandbyRun {
  const run: BrowserCodeStandbyRun = { key, ended: false };
  liveRuns.add(run);
  return run;
}

export function finishBrowserCodeStandbyRun(run: BrowserCodeStandbyRun): void {
  liveRuns.delete(run);
}

/** Whether the run may still start a standby for its session. */
export function browserCodeStandbyRunMayArm(run: BrowserCodeStandbyRun): boolean {
  return !closed && !run.ended && liveRuns.has(run);
}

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

/** Ends the standbys of the sessions that match, on a sandbox status change; runs still in flight may arm again. */
export function releaseBrowserCodeStandbys(matches: (key: string) => boolean): void {
  for (const [key, entry] of [...standbys]) {
    if (!matches(key)) continue;
    standbys.delete(key);
    entry.release();
  }
}

/** Session end: ends the sessions' standbys and stops their in-flight runs from starting new ones. */
export function endBrowserCodeStandbySessions(ended: (key: string) => boolean): void {
  for (const run of liveRuns) if (ended(run.key)) run.ended = true;
  releaseBrowserCodeStandbys(ended);
}

/** App quit: ends every standby, and no standby starts after it. */
export function closeBrowserCodeStandbys(): void {
  closed = true;
  releaseBrowserCodeStandbys(() => true);
}

export function __resetBrowserCodeStandbysForTest(): void {
  releaseBrowserCodeStandbys(() => true);
  liveRuns.clear();
  closed = false;
}
