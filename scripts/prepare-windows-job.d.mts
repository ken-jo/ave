// Type declarations for scripts/prepare-windows-job.mjs (plain JS: it runs at test:prepare and pre-push).
export type WindowsJobLauncherState =
  | { state: "skip" | "missing" | "fresh"; launcher: string }
  | { state: "stale"; launcher: string; newer: string };
/** The launcher path the app resolves, relative to the repository root. */
export function windowsJobLauncherPath(arch?: string, policyReaderFixture?: boolean): string;
/** The Rust build recipe and crate sources fingerprinted in the launcher receipt, relative to `root`. */
export function windowsJobSources(root: string): string[];
/** Whether the launcher under `root` is missing, older than a source, or fresh; `skip` off Windows. */
export function windowsJobLauncherState(
  root: string,
  options?: { platform?: NodeJS.Platform; arch?: string; policyReaderFixture?: boolean },
): WindowsJobLauncherState;
/**
 * Prepare the job launcher and path helper. A CI shard (`AVE_WINDOWS_TEST_PLAN`) verifies the producing builds
 * without Rust; otherwise a missing or stale launcher is rebuilt. Return the original job launcher state.
 */
export function prepareWindowsJob(options?: {
  root?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  buildJob?: (options: { root: string; arch: string; policyReaderFixture: boolean }) => void;
  buildPathKind?: (options: { root: string; arch: string; fixture: boolean }) => void;
  log?: (line: string) => void;
}): WindowsJobLauncherState;
