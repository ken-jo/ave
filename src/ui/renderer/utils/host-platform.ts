import type { TerminalPlatform } from "../components/terminal-keys.js";

/**
 * The system of the computer this Ave runs on: its programs, paths, shells and file manager. In the window of an opened
 * computer that is the opened one, while `navigator` speaks of the computer the user sits at. Outside Electron there is one.
 */
export function hostPlatform(): TerminalPlatform {
  const platform = window.avePlatform?.platform;
  if (platform !== undefined) return platform === "darwin" || platform === "win32" ? platform : "linux";
  const { userAgent } = navigator;
  return /Macintosh|Mac OS X/iu.test(userAgent) ? "darwin" : /Windows/iu.test(userAgent) ? "win32" : "linux";
}
