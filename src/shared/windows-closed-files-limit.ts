/**
 * How many closed files an isolated command on Windows is started with. Each one makes the start slower. A whole command, the middle of six runs
 * each: 2.5 seconds with none, 2.6 with 100, 2.9 with 400. Finding them in a project of 40,000 files in 5,000 folders takes 0.3 to 0.5 seconds the
 * first time, 0.05 when nothing changed and up to 0.3 after a change.
 */
export const MAX_WINDOWS_CLOSED_FILES = 400;
