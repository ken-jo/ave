// Settings › Local API: install or remove the `ave` command. Only the app window's own top frame may call, and install/remove
// each spend a fresh native input; nothing outside the app can reach these channels.
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { CHANNELS } from "../../contract/app-contract.js";
import { cliCommandStatus, installCliCommand, removeCliCommand, type CliCommandDeps } from "../../main/cli-command-install.js";
import { desktopCliCommandDeps } from "../../main/cli-command-runtime.js";
import type { CliCommandResult, CliCommandStatus } from "../../shared/cli-command.js";
import { hasUserKeyboardIntent, USER_KEYBOARD_REQUIRED } from "../../shared/chat-origin.js";
import { auditUnauthorized, UNAUTHORIZED_FRAME, validateHostRendererSender } from "../gated.js";
import { securitySettingsGestures } from "../security-settings-gesture.js";

const UNSUPPORTED: CliCommandStatus = { state: "unsupported", location: "" };

function admitTopFrame(event: IpcMainInvokeEvent, channel: string): boolean {
  if (validateHostRendererSender(event) && event.senderFrame === event.sender.mainFrame) return true;
  auditUnauthorized(channel);
  return false;
}

function intentOf(payload: unknown): unknown {
  return typeof payload === "object" && payload !== null ? (payload as { intent?: unknown }).intent : undefined;
}

export function registerCliCommandHandlers(createDeps: () => Promise<CliCommandDeps> = desktopCliCommandDeps): void {
  const withDeps = async <T>(run: (deps: CliCommandDeps) => T | Promise<T>, fallback: T): Promise<T> => {
    let deps: CliCommandDeps;
    try {
      deps = await createDeps();
    } catch {
      return fallback;
    }
    return run(deps);
  };

  ipcMain.handle(CHANNELS.cliCommand.status, async (event) => {
    if (!admitTopFrame(event, CHANNELS.cliCommand.status)) return UNAUTHORIZED_FRAME;
    return withDeps(cliCommandStatus, UNSUPPORTED);
  });

  // The account's PATH and its rollback record are one operation across lock retries.
  let pending = Promise.resolve();
  const mutation = (channel: string, run: (deps: CliCommandDeps) => CliCommandResult | Promise<CliCommandResult>) => {
    ipcMain.handle(channel, async (event, payload: unknown) => {
      if (!admitTopFrame(event, channel)) return UNAUTHORIZED_FRAME;
      if (!hasUserKeyboardIntent(intentOf(payload)) || !securitySettingsGestures.consume(event.sender, { channel, payload: null })) {
        return USER_KEYBOARD_REQUIRED;
      }
      const result = pending.then(() => withDeps<CliCommandResult>(run, { ok: false, error: "cli-command-unsupported", status: UNSUPPORTED }));
      pending = result.then(() => undefined, () => undefined);
      return result;
    });
  };
  mutation(CHANNELS.cliCommand.install, installCliCommand);
  mutation(CHANNELS.cliCommand.remove, removeCliCommand);
}
