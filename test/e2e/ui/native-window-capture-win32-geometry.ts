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
  /** Outer window including any invisible resize borders. */
  readonly windowRect: PhysicalRect;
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

function containsRect(outer: PhysicalRect, inner: PhysicalRect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}

/** The frameless host's logical bounds exclude external resize targets. Its client fills those bounds, while
 * the visible frame can retain a painted edge between the client and the outer window rectangle. */
export function assertWin32CaptureMatchesBounds(geometry: Win32CaptureGeometry, bounds: DipSize, content: DipSize, pixelsPerDip: number): void {
  const { width, height, windowRect, frame, client, scale } = geometry;
  const mismatch = (reason: string) => new Error(`${reason}: ${JSON.stringify({ width, height, windowRect, frame, client, bounds, content, scale, pixelsPerDip })}`);
  if (width !== frame.width || height !== frame.height) throw mismatch("Captured image must match the visible frame exactly");
  if (!containsRect(windowRect, frame)) throw mismatch("Visible frame must lie inside the window rectangle");
  if (!containsRect(frame, client)) throw mismatch("Captured client area must lie inside the captured frame");
  const near = (physical: number, dips: number) => Math.abs(physical - Math.round(dips * pixelsPerDip)) <= 1;
  if (!near(client.width, bounds.width) || !near(client.height, bounds.height)) throw mismatch("Captured client must match the frameless window bounds");
  if (!near(client.width, content.width) || !near(client.height, content.height)) throw mismatch("Captured client must match the content bounds");
}
