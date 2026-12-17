import type { BaseWindow, MessageBoxOptions } from "electron";
import { t } from "../../i18n/index.js";
import { assertPluginDirectoryReadBoundary } from "../../permissions/os-sandbox.js";
import { PluginDirectoryReadGrantError, type PluginDirectoryReadGrantDirectory } from "../../permissions/plugin-directory-read-grant-types.js";
import { pickNativeFiles, showNativeMessage } from "../desktop-approval-presentation.js";

export async function confirmPluginDirectoryRead(
  parent: BaseWindow,
  plugin: string,
  worker: string,
  assertCurrent: (path: string) => void,
): Promise<PluginDirectoryReadGrantDirectory | undefined> {
  const selection = await pickNativeFiles(parent, {
    title: t("mainDialog.pluginPickFolderTitle", { plugin }),
    properties: ["openDirectory"],
  });
  if (selection.canceled || selection.filePaths.length === 0) return undefined;
  if (selection.filePaths.length !== 1) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
  const path = selection.filePaths[0];
  const { holdPluginDirectoryReadRoot } = await import("../../permissions/windows-plugin-directory-read-hold.js");
  assertPluginDirectoryReadBoundary(path);
  assertCurrent(path);
  const held = holdPluginDirectoryReadRoot(path);
  const directory = held.directory;
  held.release();
  const options: MessageBoxOptions = {
    type: "question",
    title: t("pluginDirectoryRead.title"),
    message: t("pluginDirectoryRead.confirm", { extension: plugin, worker }),
    detail: directory.canonicalPath,
    buttons: [t("pluginDirectoryRead.cancel"), t("pluginDirectoryRead.allow")],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  return (await showNativeMessage(parent, options))?.response === 1 ? directory : undefined;
}
