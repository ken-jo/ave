import type { ElectronApplication } from "playwright";

/** Physical pixels per DIP on the display a window is on (Chromium includes the Windows text scale). */
export async function windowDisplayScale(app: ElectronApplication, windowId: number): Promise<number> {
  return app.evaluate(({ BaseWindow, screen }, windowId) => {
    const owner = BaseWindow.fromId(windowId);
    if (!owner || owner.isDestroyed()) throw new Error("Window for the display scale is unavailable");
    return screen.getDisplayMatching(owner.getBounds()).scaleFactor;
  }, windowId);
}

/** How far a pointer-driven CSS position may land from its target: Chromium rounds pointer positions to physical pixels at a
 * fractional device scale, so only an integer scale is exact. */
export function pointerPositionTolerance(scaleFactor: number): number {
  return Number.isInteger(scaleFactor) ? 0 : 0.5 / scaleFactor;
}

/** How far a captured colour channel may stray: at a fractional device scale the compositor resamples the page into the
 * window and rounds colour, so only an integer scale is exact. */
export function capturedColorTolerance(scaleFactor: number): number {
  return Number.isInteger(scaleFactor) ? 0 : 2;
}

/** The largest per-channel difference between two RGBA samples. */
export function capturedColorDistance(actual: readonly number[], expected: readonly number[]): number {
  if (actual.length !== expected.length) return Number.POSITIVE_INFINITY;
  return Math.max(...actual.map((channel, index) => Math.abs(channel - (expected[index] ?? Number.POSITIVE_INFINITY))));
}
