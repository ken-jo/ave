// Read-only: which git the marketplace would run. The installer provides it, so nothing is installed here.
import { app, ipcMain } from "electron";
import { CHANNELS } from "../../contract/app-contract.js";
import { scrubMarketplaceStrings } from "../../marketplace/errors.js";
import { installerGitRoot } from "../../shared/host-git-executable.js";
import { detectGitRuntime, gitRuntimeStatus } from "../../marketplace/git/detect.js";
import type { GitRuntimeResult, GitRuntimeStatus } from "../../shared/git-runtime.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import { createCoreCommands } from "../core-command.js";
import type { IpcDeps } from "../types.js";

type ReadGitRuntimeStatus = (packaged: boolean) => Promise<GitRuntimeStatus>;

async function readGitRuntimeStatus(packaged: boolean): Promise<GitRuntimeStatus> {
  const root = installerGitRoot(packaged);
  return gitRuntimeStatus(await detectGitRuntime(root), root !== null);
}

export function registerGitRuntimeHandlers(_deps: IpcDeps, readStatus: ReadGitRuntimeStatus = readGitRuntimeStatus): void {
  const status = createCoreCommands().command(CHANNELS.gitRuntime.status, async ({ packaged }: { packaged: boolean }): Promise<GitRuntimeResult> =>
    ({ ok: true, status: scrubMarketplaceStrings(await readStatus(packaged)) }));
  ipcMain.handle(CHANNELS.gitRuntime.status, (event) =>
    admitHostRendererSender(event, CHANNELS.gitRuntime.status) ? status({ packaged: app.isPackaged }) : UNAUTHORIZED_FRAME);
}
