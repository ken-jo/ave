import { hostPlatform } from "./host-platform.js";

/** The name of the file manager on the computer that holds the file. */
export function fileManagerRevealKey() {
  const platform = hostPlatform();
  if (platform === "darwin") return "folderView.revealFinder";
  return platform === "win32" ? "folderView.revealExplorer" : "folderView.revealFileManager";
}
