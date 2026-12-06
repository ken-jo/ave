export function fileManagerRevealKey(
  userAgent = globalThis.navigator?.userAgent ?? "",
  { includePlatformAliases = false } = {},
) {
  if (/Macintosh|Mac OS X/iu.test(userAgent) || (includePlatformAliases && /darwin/iu.test(userAgent))) {
    return "folderView.revealFinder";
  }
  if (/Windows/iu.test(userAgent) || (includePlatformAliases && /win32/iu.test(userAgent))) {
    return "folderView.revealExplorer";
  }
  return "folderView.revealFileManager";
}
