/** Typed failures of the plugin runtime-dependency install phase; every refusal names its rule. */
import type { PluginRuntimeDependencyState } from "../public-contract.js";

export type PluginDependencyUnavailableReason = Extract<PluginRuntimeDependencyState, { state: "unavailable" }>["reason"];

export type PluginDependencyErrorCode =
  | PluginDependencyUnavailableReason
  | "dependency-declaration-invalid"
  | "dependency-size-mismatch"
  | "dependency-digest-mismatch"
  | "dependency-archive-invalid"
  | "dependency-archive-limit"
  | "dependency-not-relocatable"
  | "dependency-unknown"
  | "dependency-executable-unknown"
  | "dependency-confined-unsupported";

export class PluginDependencyError extends Error {
  constructor(
    readonly code: PluginDependencyErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = "PluginDependencyError";
  }
}

export function isPluginDependencyError(error: unknown, code?: PluginDependencyErrorCode): error is PluginDependencyError {
  return error instanceof PluginDependencyError && (code === undefined || error.code === code);
}
