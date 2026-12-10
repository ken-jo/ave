/** Settings › Local API: the `ave` command install. Install and remove carry the renderer's activation; main verifies the native input. */
import { ipcRenderer } from "electron";
import { CHANNELS } from "../contract/app-contract.js";
import type { CliCommandApi, CliCommandResult, CliCommandStatus } from "../shared/cli-command.js";
import { ipcUserKeyboardIntent } from "./gesture-intent.js";

const UNAVAILABLE: CliCommandStatus = Object.freeze({ state: "unsupported", location: "" });

function isStatus(value: unknown): value is CliCommandStatus {
  return typeof value === "object" && value !== null && typeof (value as CliCommandStatus).state === "string"
    && typeof (value as CliCommandStatus).location === "string";
}

function isResult(value: unknown): value is CliCommandResult {
  return typeof value === "object" && value !== null && typeof (value as CliCommandResult).ok === "boolean"
    && isStatus((value as CliCommandResult).status);
}

async function mutate(channel: string): Promise<CliCommandResult> {
  try {
    const result: unknown = await ipcRenderer.invoke(channel, { intent: ipcUserKeyboardIntent() });
    if (isResult(result)) return result;
    const error = typeof result === "object" && result !== null && (result as { error?: unknown }).error === "user-keyboard-required"
      ? "user-keyboard-required" : "cli-command-unsupported";
    return { ok: false, error, status: UNAVAILABLE };
  } catch {
    return { ok: false, error: "cli-command-unsupported", status: UNAVAILABLE };
  }
}

export function buildCliCommandApiSurface(): CliCommandApi {
  return Object.freeze({
    async status(): Promise<CliCommandStatus> {
      try {
        const result: unknown = await ipcRenderer.invoke(CHANNELS.cliCommand.status);
        return isStatus(result) ? result : UNAVAILABLE;
      } catch {
        return UNAVAILABLE;
      }
    },
    install: () => mutate(CHANNELS.cliCommand.install),
    remove: () => mutate(CHANNELS.cliCommand.remove),
  });
}
