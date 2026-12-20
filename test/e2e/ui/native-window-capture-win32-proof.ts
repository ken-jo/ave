import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { type Win32CaptureGeometry, win32CapturePixel } from "./native-window-capture-win32-geometry.js";

const run = promisify(execFile);

/** Decodes an 8-bit RGB or RGBA PNG (what WIC writes) into RGBA samples. */
function decodePng(bytes: Buffer) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const data: Buffer[] = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const chunk = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      if (chunk[8] !== 8 || chunk[12] !== 0) throw new Error("Unsupported PNG depth or interlace");
      channels = chunk[9] === 6 ? 4 : chunk[9] === 2 ? 3 : 0;
      if (!channels) throw new Error(`Unsupported PNG colour type ${chunk[9]}`);
    }
    if (type === "IDAT") data.push(chunk);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? out[y * stride + x - channels] ?? 0 : 0;
      const up = y > 0 ? out[(y - 1) * stride + x] ?? 0 : 0;
      const corner = x >= channels && y > 0 ? out[(y - 1) * stride + x - channels] ?? 0 : 0;
      const p = left + up - corner;
      const paeth = Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - corner) ? left : Math.abs(p - up) <= Math.abs(p - corner) ? up : corner;
      const predictor = [0, left, up, (left + up) >> 1, paeth][filter] ?? 0;
      out[y * stride + x] = ((raw[y * (stride + 1) + 1 + x] ?? 0) + predictor) & 0xff;
    }
  }
  return {
    width, height,
    at(x: number, y: number): number[] {
      const start = (y * width + x) * channels;
      const pixel = Array.from(out.subarray(start, start + channels));
      return channels === 4 ? pixel : [...pixel, 255];
    },
  };
}

const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];
// The test window paints a red client area with green at CSS [40,140) x [30,80) and blue at [200,260) x [120,160).
const CHECKS: readonly { name: string; css: { x: number; y: number }; expect: number[] }[] = [
  { name: "green centre", css: { x: 90, y: 55 }, expect: GREEN },
  { name: "green first pixel", css: { x: 40, y: 30 }, expect: GREEN },
  { name: "red left of green", css: { x: 39, y: 30 }, expect: RED },
  { name: "red above green", css: { x: 40, y: 29 }, expect: RED },
  { name: "green last pixel", css: { x: 139, y: 79 }, expect: GREEN },
  { name: "red right of green", css: { x: 140, y: 79 }, expect: RED },
  { name: "red below green", css: { x: 139, y: 80 }, expect: RED },
  { name: "blue centre", css: { x: 230, y: 140 }, expect: BLUE },
  { name: "red client origin", css: { x: 0, y: 0 }, expect: RED },
  // Windows 11 rounds the bottom corners of a captioned window, so the last column and row are probed outside that radius.
  { name: "red last column", css: { x: 399, y: 280 }, expect: RED },
  { name: "red last row", css: { x: 380, y: 299 }, expect: RED },
];

export interface WindowCaptureProofCase {
  readonly label: string;
  readonly result: Win32CaptureGeometry & { targetActivatedDuringCapture: boolean; frontmostBefore: number; frontmostAfter: number; ownerPid: number; onScreen: boolean };
  readonly failures: readonly string[];
}

function startWindow(testWindow: string, args: readonly string[]) {
  const child = spawn(testWindow, [...args, "60"], { stdio: ["ignore", "pipe", "inherit"], windowsHide: false });
  const announced = new Promise<{ hwnd: number; pid: number; dpi: number }>((resolve, reject) => {
    let text = "";
    child.stdout.on("data", (chunk: Buffer) => {
      text += String(chunk);
      const line = text.split("\n")[0];
      if (text.includes("\n") && line) resolve(JSON.parse(line));
    });
    child.once("exit", code => reject(new Error(`Test window exited (${code}) before painting`)));
    child.once("error", reject);
  });
  return { child, announced };
}

/**
 * Captures the plain test window in each case (per-monitor aware, DPI unaware, covered by a topmost window, frameless
 * like Ave's Windows main window). Exact boundary pixels, alpha and the absence of activation are checked.
 */
export async function proveWindowCaptureHelper(helper: string, testWindow: string, outDir: string): Promise<WindowCaptureProofCase[]> {
  const cases: readonly { label: string; args: readonly string[]; cover?: boolean }[] = [
    { label: "per-monitor-aware", args: [] },
    { label: "dpi-unaware", args: ["--unaware"] },
    { label: "covered-by-topmost-window", args: [], cover: true },
    { label: "frameless-like-ave-main-window", args: ["--frameless"] },
  ];
  const proofs: WindowCaptureProofCase[] = [];
  for (const { label, args, cover } of cases) {
    const target = startWindow(testWindow, args);
    const covering = cover ? startWindow(testWindow, ["--cover"]) : undefined;
    try {
      const window = await target.announced;
      await covering?.announced;
      const path = join(outDir, `${label}.png`);
      const captured = await run(helper, [String(window.hwnd), String(window.pid), "400", "300", path]).catch((error: unknown) => {
        // The helper names the refused stage on stdout, which the rejection's message leaves out.
        const detail = error instanceof Error && "stdout" in error ? String(error.stdout).trim() : "";
        throw new Error(`WGC unavailable: ${label} capture failed${detail ? `: ${detail}` : ""}`, { cause: error });
      });
      const result = JSON.parse(captured.stdout) as WindowCaptureProofCase["result"];
      const image = decodePng(readFileSync(path));
      // An unaware window paints at 100% and DWM stretches it by the monitor scale; exact pixels are expected only when that stretch is 1.
      const scale = args.includes("--unaware") ? 1 : result.scale;
      const exact = !args.includes("--unaware") || result.scale === 1;
      const failures: string[] = [];
      if (exact) {
        for (const check of CHECKS) {
          const { x, y } = win32CapturePixel(result, scale, 1, check.css);
          const pixel = image.at(x, y);
          if (pixel.join() !== check.expect.join()) failures.push(`${check.name} at (${x},${y}) is ${pixel.join()}`);
        }
      }
      if (image.width !== result.frame.width || image.height !== result.frame.height) failures.push("image is not the frame size");
      if (result.targetActivatedDuringCapture || result.frontmostAfter !== result.frontmostBefore || result.ownerPid !== window.pid) failures.push("capture activated the target");
      if (!result.onScreen) failures.push("target was not on screen");
      proofs.push({ label, result, failures });
    } finally {
      target.child.kill();
      covering?.child.kill();
    }
  }
  return proofs;
}
