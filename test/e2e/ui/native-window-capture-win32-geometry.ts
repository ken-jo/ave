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
  /** The window's DPI / 96: physical pixels per DIP on its monitor. */
  readonly scale: number;
}

/** A CSS point in the host page maps to DIPs by the page zoom, then to physical pixels by the window's scale, offset by where the
 * client area sits inside the captured frame. */
export function win32CapturePixel(geometry: Win32CaptureGeometry, zoom: number, point: { x: number; y: number }): { x: number; y: number } {
  return {
    x: geometry.client.x - geometry.frame.x + Math.floor(point.x * zoom * geometry.scale),
    y: geometry.client.y - geometry.frame.y + Math.floor(point.y * zoom * geometry.scale),
  };
}
