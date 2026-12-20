/** Screen rectangle in physical pixels, as `ave-window-capture` reports it. */
export interface PhysicalRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The part of the helper's report that places a CSS point on the captured image. */
export interface Win32CaptureGeometry {
  /** Captured image size; equals `frame`, the window's visible (DWM extended) frame. */
  readonly width: number;
  readonly height: number;
  readonly frame: PhysicalRect;
  /** The client area, where Electron's root view starts. */
  readonly client: PhysicalRect;
  /** The window's DPI / 96. Chromium also folds the Windows text scale into its DIPs, so Electron windows map by
   * `screen.getDisplayMatching(bounds).scaleFactor` instead. */
  readonly scale: number;
}

/** A CSS point in the host page maps to DIPs by the page zoom, then to physical pixels by `pixelsPerDip`, offset by where the
 * client area sits inside the captured frame. */
export function win32CapturePixel(geometry: Pick<Win32CaptureGeometry, "frame" | "client">, pixelsPerDip: number, zoom: number, point: { x: number; y: number }): { x: number; y: number } {
  return {
    x: geometry.client.x - geometry.frame.x + Math.floor(point.x * zoom * pixelsPerDip),
    y: geometry.client.y - geometry.frame.y + Math.floor(point.y * zoom * pixelsPerDip),
  };
}

type DipSize = { readonly width: number; readonly height: number };

/** The captured frame and client area must be Electron's window and content bounds at `pixelsPerDip`, within 1 px of rounding. */
export function assertWin32CaptureMatchesBounds(geometry: Pick<Win32CaptureGeometry, "frame" | "client">, bounds: DipSize, content: DipSize, pixelsPerDip: number): void {
  const near = (physical: number, dips: number) => Math.abs(physical - Math.round(dips * pixelsPerDip)) <= 1;
  if (!near(geometry.frame.width, bounds.width)) throw new Error("Captured frame width must match the window bounds at the window scale");
  if (!near(geometry.frame.height, bounds.height)) throw new Error("Captured frame height must match the window bounds at the window scale");
  if (!near(geometry.client.width, content.width)) throw new Error("Captured client width must match the content bounds at the window scale");
  if (!near(geometry.client.height, content.height)) throw new Error("Captured client height must match the content bounds at the window scale");
}
