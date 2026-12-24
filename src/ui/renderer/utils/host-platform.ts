export type AvePlatformName = "darwin" | "win32" | "linux";

/**
 * The system of the computer this Ave runs on: its programs, paths, shells and file manager. In the window of an opened
 * computer that is the opened one. Outside Electron there is one computer.
 */
export function hostPlatform(): AvePlatformName {
  const platform = window.avePlatform?.platform;
  if (platform === undefined) return keyboardPlatform();
  return platform === "darwin" || platform === "win32" ? platform : "linux";
}

/**
 * The system of the keyboard under the person's hands: every shortcut, what it is called and what it reacts to. The browser
 * engine draws the window on that computer, also the window of an opened computer.
 */
export function keyboardPlatform(): AvePlatformName {
  const { userAgent } = navigator;
  return /Macintosh|Mac OS X/iu.test(userAgent) ? "darwin" : /Windows/iu.test(userAgent) ? "win32" : "linux";
}
