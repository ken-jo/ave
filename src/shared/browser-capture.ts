/** Capture geometry is in document CSS pixels; output dimensions are PNG pixels. */
export interface BrowserCaptureClip { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
type BrowserCaptureFormat = "png" | "jpeg";
export interface BrowserScreenshotOptions {
  readonly fullPage?: boolean;
  readonly ref?: string;
  readonly clip?: BrowserCaptureClip;
  readonly annotate?: boolean;
  readonly format?: BrowserCaptureFormat;
  readonly quality?: number;
}
export interface BrowserViewportImage { readonly data: string; readonly cssScale?: number }
export interface BrowserCaptureScroll { readonly executionContextId: number; readonly x: number; readonly y: number }
export interface BrowserScreenshot {
  readonly data: string; readonly mimeType: "image/png" | "image/jpeg"; readonly bytes: number;
  readonly width: number; readonly height: number;
  readonly originalWidth: number; readonly originalHeight: number;
  readonly scale: number; readonly truncated: boolean;
  readonly captureMethod?: "scroll-and-stitch";
  readonly stickyHeadersDeduplicated?: boolean;
  readonly annotatedRefs?: number;
  readonly imageScaleNote?: string;
}
export const BROWSER_CAPTURE_LIMITS = { pixels: 32_000_000, bytes: 10 * 1024 * 1024 } as const;

export function parseBrowserCaptureClip(value: unknown): BrowserCaptureClip | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const clip = value as Record<string, unknown>;
  if (Object.keys(clip).length !== 4 || !["x", "y", "width", "height"].every((key) => typeof clip[key] === "number" && Number.isFinite(clip[key]))) return null;
  const { x, y, width, height } = clip as unknown as BrowserCaptureClip;
  return x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= Number.MAX_SAFE_INTEGER && y + height <= Number.MAX_SAFE_INTEGER
    ? { x, y, width, height } : null;
}

export function parseBrowserScreenshotOptions(value: unknown): BrowserScreenshotOptions | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const options = value as Record<string, unknown>;
  if (Object.keys(options).some((key) => !["fullPage", "ref", "clip", "annotate", "format", "quality"].includes(key))
    || options.fullPage !== undefined && typeof options.fullPage !== "boolean"
    || options.annotate !== undefined && typeof options.annotate !== "boolean"
    || options.format !== undefined && options.format !== "png" && options.format !== "jpeg"
    || options.quality !== undefined && (!Number.isInteger(options.quality) || (options.quality as number) < 50 || (options.quality as number) > 95)
    || options.ref !== undefined && (typeof options.ref !== "string" || options.ref.length > 100 || !/^(?:f\d+)?e\d+$/.test(options.ref))) return null;
  const clip = options.clip === undefined ? undefined : parseBrowserCaptureClip(options.clip);
  if (clip === null || options.ref !== undefined && clip !== undefined
    || options.fullPage === true && (options.ref !== undefined || clip !== undefined || options.annotate === true)) return null;
  return {
    ...(options.fullPage !== undefined ? { fullPage: options.fullPage as boolean } : {}),
    ...(options.ref !== undefined ? { ref: options.ref as string } : {}),
    ...(clip ? { clip } : {}),
    ...(options.annotate !== undefined ? { annotate: options.annotate as boolean } : {}),
    ...(options.format !== undefined ? { format: options.format as BrowserCaptureFormat } : {}),
    ...(options.quality !== undefined ? { quality: options.quality as number } : {}),
  };
}
