import type { MessagePort } from "node:worker_threads";
import type { WindowsConfigurationRename } from "../ave-home-configuration-rename.js";
import type { ConfigurationFileIdentity } from "./configuration-read.js";

export type WindowsPathHandle = number | bigint;

export interface WindowsBootPathFactsHandles {
  readonly input: WindowsPathHandle;
  readonly output: WindowsPathHandle;
  readonly process: WindowsPathHandle;
  readonly stopEvent: WindowsPathHandle;
  readonly ioEvent: WindowsPathHandle;
}

export interface WindowsBootPathFactsRequest {
  readonly id: number;
  readonly frame: Uint8Array;
  readonly maxBytes: number;
  readonly deadline: number;
}

/** Private response port keeps the transferred handle separate from framed native replies. */
export interface WindowsConfigurationReadRequest {
  readonly operation: "read-configuration";
  readonly path: string;
  readonly expected: ConfigurationFileIdentity;
  readonly deadline: number;
  readonly reply: MessagePort;
}

export interface WindowsConfigurationRenameRequest {
  readonly operation: "rename-configuration";
  readonly input: WindowsConfigurationRename;
  readonly reply: MessagePort;
}

export type WindowsBootPathFactsCommand = WindowsBootPathFactsRequest | WindowsConfigurationReadRequest | WindowsConfigurationRenameRequest | "retire";

export type WindowsBootPathFactsFailure =
  | { readonly kind: "startup" | "framing" | "overflow" | "timeout" }
  | { readonly kind: "exit"; readonly status: number }
  | { readonly kind: "native-refusal"; readonly status: number }
  | { readonly kind: "invalid-reply"; readonly bytes: Uint8Array };

export type WindowsBootPathFactsResult = { readonly kind: "facts"; readonly bytes: Uint8Array } | WindowsBootPathFactsFailure;
export type WindowsBootPathFactsReply = WindowsBootPathFactsResult & { readonly id: number };

// A reply or refusal wakes the synchronous caller through shared state.
export const WindowsBootPathFactsState = { waiting: 0, replied: 1, starting: 2, closed: -1, startupFailed: -2 } as const;

export type WindowsBootPathFactsWorkerData = WindowsConfigurationRenameRequest | {
  readonly port: MessagePort;
  readonly handles: WindowsBootPathFactsHandles;
  readonly state: Int32Array;
  readonly runtime: boolean;
  readonly drive?: true;
  readonly inspection?: true;
};

export const INVALID_WINDOWS_PATH_FACTS_RESPONSE = "Invalid Windows path facts response";

export function isWindowsDaclAccessFlag(flag: string | undefined): boolean {
  return flag === "--access" || flag === "--access-no-account";
}
