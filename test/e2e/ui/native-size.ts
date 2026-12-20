export interface NativeSize { readonly width: number; readonly height: number }

// On Windows, DWM/DIP rounding of window and view sizes can make a requested size report 1 px over or under.
// darwin and linux stay exact.
export function nativeSizeTolerance(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? 1 : 0;
}

export function matchesNativeSize(actual: NativeSize | undefined, expected: NativeSize, platform: NodeJS.Platform = process.platform): boolean {
  const tolerance = nativeSizeTolerance(platform);
  return actual !== undefined
    && Math.abs(actual.width - expected.width) <= tolerance
    && Math.abs(actual.height - expected.height) <= tolerance;
}
