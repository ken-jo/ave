// The `ave` command install state the Settings row shows. Probed on every read, never stored.
export type CliCommandState = "installed" | "not-installed" | "not-on-path" | "stale" | "occupied" | "unsupported";

export interface CliCommandStatus {
  readonly state: CliCommandState;
  readonly location: string;
  readonly pathLine?: string;
}

export type CliCommandError = "user-keyboard-required" | "unsupported" | "occupied" | "read-failed" | "write-failed" | "too-long" | "shim-failed";

export type CliCommandResult =
  | { ok: true; broadcast: boolean; status: CliCommandStatus }
  | { ok: false; error: CliCommandError; status: CliCommandStatus };

export interface CliCommandApi {
  status(): Promise<CliCommandStatus>;
  install(): Promise<CliCommandResult>;
  remove(): Promise<CliCommandResult>;
}
