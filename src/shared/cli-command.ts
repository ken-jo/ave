// The `ave` command install state the Settings row shows. Probed on every read, never stored.
type CliCommandState = "installed" | "not-installed" | "not-on-path" | "stale" | "occupied" | "unusable-path" | "unsupported";

export interface CliCommandStatus {
  readonly state: CliCommandState;
  readonly location: string;
  /** macOS: the shell-profile line to offer, since the app cannot see the user's shell PATH. */
  readonly pathLine?: string;
  /** unusable-path: Ave's own command file or PATH entry is still there to remove. */
  readonly leftover?: boolean;
}

export type CliCommandError = "user-keyboard-required" | "cli-command-unsupported" | "occupied" | "read-failed" | "write-failed" | "too-long" | "shim-failed" | "unusable-path" | "path-record-failed";

export type CliCommandResult =
  | { ok: true; broadcast: boolean; status: CliCommandStatus }
  | { ok: false; error: CliCommandError; status: CliCommandStatus };

export interface CliCommandApi {
  status(): Promise<CliCommandStatus>;
  install(): Promise<CliCommandResult>;
  remove(): Promise<CliCommandResult>;
}
