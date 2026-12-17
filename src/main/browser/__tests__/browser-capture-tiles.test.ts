import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { deferred } from "../../../__tests__/support/deferred.js";
import { captureBrowserPage, captureBrowserViewport } from "../browser-capture.js";
import { captureScrollParameters } from "../browser-capture-scroll.js";
import type { CdpSession } from "../browser-action-guard.js";

vi.mock("../browser-capture-stitch-process.js", () => import("./in-process-capture-stitcher.js"));

const WIDTH = 4;
const VIEWPORT_HEIGHT = 4;
const CONTENT_HEIGHT = 10;
const COLORS = [[220, 38, 38], [22, 163, 74], [37, 99, 235], [234, 179, 8]] as const;

function colorAt(row: number): readonly number[] {
  if (row < 4) return COLORS[0];
  if (row < 6) return COLORS[1];
  if (row < 8) return COLORS[2];
  return COLORS[3];
}

async function tile(pageY: number): Promise<string> {
  const pixels = Buffer.alloc(WIDTH * VIEWPORT_HEIGHT * 3);
  for (let row = 0; row < VIEWPORT_HEIGHT; row += 1) {
    const color = colorAt(Math.min(CONTENT_HEIGHT - 1, pageY + row));
    for (let column = 0; column < WIDTH; column += 1) {
      const offset = (row * WIDTH + column) * 3;
      pixels[offset] = color[0] ?? 0;
      pixels[offset + 1] = color[1] ?? 0;
      pixels[offset + 2] = color[2] ?? 0;
    }
  }
  return (await sharp(pixels, { raw: { width: WIDTH, height: VIEWPORT_HEIGHT, channels: 3 } }).png().toBuffer()).toString("base64");
}

async function tagWideGamut(png: Buffer): Promise<Buffer> {
  const tagged = await sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } })
    .withIccProfile("p3").png().toBuffer();
  const start = tagged.indexOf("iCCP") - 4;
  const profile = tagged.subarray(start, start + 12 + tagged.readUInt32BE(start));
  return Buffer.concat([png.subarray(0, 33), profile, png.subarray(33)]);
}

function tiledSession(pixelRatio = 1, zoom = 1, captureTile?: (pageY: number) => Promise<Buffer>, contentHeight = CONTENT_HEIGHT, viewportHeight = VIEWPORT_HEIGHT) {
  let pageY = 0;
  const restore = vi.fn(async () => {});
  const send = vi.fn(async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    if (method === "Page.getLayoutMetrics") return {
      cssContentSize: { x: 0, y: 0, width: WIDTH, height: contentHeight },
      cssVisualViewport: { pageX: 0, pageY, clientWidth: WIDTH, clientHeight: viewportHeight },
    };
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 73 };
    if (method === "Runtime.callFunctionOn") {
      const values = params?.arguments as Array<{ value: unknown }> | undefined;
      if (Array.isArray(values) && values.length === 2) {
        pageY = Math.min(Number(values[1]?.value), contentHeight - viewportHeight);
        return {};
      }
      return { result: { value: true } };
    }
    if (method === "Page.captureScreenshot") {
      const png = captureTile ? await captureTile(pageY) : await sharp(Buffer.from(await tile(pageY), "base64"))
        .resize({ width: WIDTH * pixelRatio * zoom, height: viewportHeight * pixelRatio * zoom, kernel: "nearest" }).png().toBuffer();
      return { data: png.toString("base64") };
    }
    throw new Error(`unexpected protocol call: ${method}`);
  });
  const cdp: CdpSession = {
    fullPageTiling: true,
    send,
    restoreCaptureScroll: restore,
    onEvent: () => () => {},
  };
  return {
    cdp, send, restore,
    captureViewport: () => captureBrowserViewport({ getZoomFactor: () => zoom }, () => {}, pixelRatio, cdp),
  };
}

describe("browser capture tiles", () => {
  it("refuses a single output row that exceeds the extraction pixel limit", async () => {
    const png = await sharp({ create: { width: 6000, height: 3000, channels: 3, background: "white" } }).png().toBuffer();
    const { cdp, restore, captureViewport } = tiledSession(3000, 1, async () => png, 1, 1);
    const extract = vi.spyOn(sharp.prototype, "extract");
    try {
      await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 3000, undefined, captureViewport))
        .rejects.toMatchObject({ code: "screenshot-limit" });
      expect(extract).not.toHaveBeenCalled();
      expect(restore).toHaveBeenCalledOnce();
    } finally {
      extract.mockRestore();
    }
  });

  it.each([{ pixelRatio: 1, zoom: 1 }, { pixelRatio: 2, zoom: 1 }, { pixelRatio: 3, zoom: 1 }, { pixelRatio: 2, zoom: 1.25 }])("stitches every document row and clips the overlap at density $pixelRatio and zoom $zoom", async ({ pixelRatio, zoom }) => {
    const { cdp, send, restore, captureViewport } = tiledSession(pixelRatio, zoom);
    const result = await captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport);
    expect(result).toMatchObject({ width: WIDTH, height: CONTENT_HEIGHT, originalHeight: CONTENT_HEIGHT, truncated: false, captureMethod: "scroll-and-stitch", stickyHeadersDeduplicated: true });
    const decoded = await sharp(Buffer.from(result.data, "base64")).raw().toBuffer({ resolveWithObject: true });
    expect(decoded.info).toMatchObject({ width: WIDTH, height: CONTENT_HEIGHT, channels: 4 });
    const pixel = (row: number) => [...decoded.data.subarray(row * WIDTH * 4, row * WIDTH * 4 + 3)];
    for (let row = 0; row < CONTENT_HEIGHT; row += 1) expect(pixel(row)).toEqual(colorAt(row));
    expect(pixel(0)).toEqual(COLORS[0]);
    expect(pixel(3)).toEqual(COLORS[0]);
    expect(pixel(4)).toEqual(COLORS[1]);
    expect(pixel(5)).toEqual(COLORS[1]);
    expect(pixel(6)).toEqual(COLORS[2]);
    expect(pixel(7)).toEqual(COLORS[2]);
    expect(pixel(8)).toEqual(COLORS[3]);
    expect(pixel(9)).toEqual(COLORS[3]);
    expect(send.mock.calls.filter(([method, params]) =>
      method === "Runtime.callFunctionOn" && Array.isArray((params as { arguments?: unknown[] }).arguments) && (params as { arguments: unknown[] }).arguments.length === 2,
    ).map(([, params]) =>
      (params as { arguments: Array<{ value: unknown }> }).arguments.slice(0, 2).map((argument) => argument.value),
    )).toEqual([[0, 0], [0, 4], [0, 8]]);
    const stickyCalls = send.mock.calls.filter(([method, params]) =>
      method === "Runtime.callFunctionOn" && (!Array.isArray((params as { arguments?: unknown[] }).arguments) || (params as { arguments: unknown[] }).arguments.length === 0),
    );
    expect(stickyCalls).toHaveLength(2);
    expect(restore).toHaveBeenCalledWith({ executionContextId: 73, x: 0, y: 0 });
    expect(send.mock.calls.filter(([method]) => method === "Page.captureScreenshot")).toEqual(Array.from({ length: 3 }, () => [
      "Page.captureScreenshot", { format: "png", captureBeyondViewport: false, fromSurface: true },
    ]));
  });

  it.each([
    { scale: 2, phases: [[128, 0], [128, 0]] },
    { scale: 2.5, phases: [[102, 0], [102, 0], [51, 51], [0, 102], [0, 102]] },
    { scale: 3, phases: [[85, 0], [85, 0], [85, 0]] },
  ])("weights every phase of a one-device-pixel line in both axes at $scale×", async ({ scale, phases }) => {
    const nativeWidth = WIDTH * scale;
    const nativeHeight = VIEWPORT_HEIGHT * scale;
    const actual: number[][] = [];
    for (const axis of ["horizontal", "vertical"] as const) {
      for (const [line] of phases.entries()) {
        const pixels = Buffer.alloc(nativeWidth * nativeHeight * 3);
        for (let row = 0; row < nativeHeight; row += 1) {
          const start = (row * nativeWidth + (axis === "vertical" ? line : 0)) * 3;
          if (axis === "vertical" || row === line) {
            pixels.fill(255, start, start + (axis === "vertical" ? 3 : nativeWidth * 3));
          }
        }
        const png = await sharp(pixels, { raw: { width: nativeWidth, height: nativeHeight, channels: 3 } }).png().toBuffer();
        const { cdp, captureViewport } = tiledSession(scale, 1, async () => png);
        const result = await captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport);
        const data = await sharp(Buffer.from(result.data, "base64")).raw().toBuffer();
        actual.push(axis === "horizontal"
          ? Array.from({ length: CONTENT_HEIGHT }, (_, row) => data[row * WIDTH * 4] ?? 0)
          : Array.from({ length: WIDTH }, (_, column) => data[column * 4] ?? 0));
      }
    }
    expect(actual).toEqual([
      ...phases.map(([first, second]) => [first, second, 0, 0, first, second, 0, 0, 0, 0]),
      ...phases.map(([first, second]) => [first, second, 0, 0]),
    ]);
  });

  it("keeps coverage at tile seams and clips a fractional overlap", async () => {
    const scale = 2.5;
    const width = WIDTH * scale, height = VIEWPORT_HEIGHT * scale;
    const { cdp, captureViewport } = tiledSession(scale, 1, async (pageY) => {
      const pixels = Buffer.alloc(width * height * 3);
      const line = pageY === 0 ? 9 : pageY === 4 ? 0 : 7;
      const channel = pageY === 0 ? 0 : pageY === 4 ? 1 : 2;
      for (let x = 0; x < width; x += 1) pixels[(line * width + x) * 3 + channel] = 255;
      if (pageY === 5) pixels.fill(255, 6 * width * 3, 7 * width * 3);
      return sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
    }, 9);
    const result = await captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport);
    expect(result).toMatchObject({ width: WIDTH, height: 9 });
    const data = await sharp(Buffer.from(result.data, "base64")).raw().toBuffer();
    expect(Array.from({ length: 9 }, (_, row) => [...data.subarray(row * WIDTH * 4, row * WIDTH * 4 + 3)])).toEqual([
      [0, 0, 0], [0, 0, 0], [0, 0, 0], [102, 0, 0], [0, 102, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 51],
    ]);
  });

  it("retains the embedded wide-gamut profile and pixel values", async () => {
    const color = [230, 102, 26];
    const width = WIDTH * 2.5, height = VIEWPORT_HEIGHT * 2.5;
    const png = await sharp(Buffer.alloc(width * height * 3).fill(Buffer.from(color)), {
      raw: { width, height, channels: 3 },
    }).png().toBuffer();
    const data = await tagWideGamut(png);
    const { cdp, captureViewport } = tiledSession(2.5, 1, async () => data);
    const result = await captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport);
    const output = Buffer.from(result.data, "base64");
    expect((await sharp(output).metadata()).icc).toEqual((await sharp(data).metadata()).icc);
    const actual = await sharp(output, { ignoreIcc: true }).raw().toBuffer();
    expect(actual).toEqual(Buffer.alloc(WIDTH * CONTENT_HEIGHT * 4).fill(Buffer.from([...color, 255])));
  });

  it("round-trips straight low-alpha and transparent pixels with their embedded wide-gamut profile", async () => {
    const row = Buffer.from([230, 102, 26, 8, 37, 151, 223, 1, 15, 171, 93, 0, 63, 143, 227, 255]);
    const pixels = Buffer.alloc(WIDTH * VIEWPORT_HEIGHT * 4).fill(row);
    const png = await sharp(pixels, { raw: { width: WIDTH, height: VIEWPORT_HEIGHT, channels: 4 } }).png().toBuffer();
    const tagged = await tagWideGamut(png);
    const { cdp, captureViewport } = tiledSession(1, 1, async () => tagged);
    const result = await captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport);
    const output = Buffer.from(result.data, "base64");
    expect((await sharp(output).metadata()).icc).toEqual((await sharp(tagged).metadata()).icc);
    expect(await sharp(output, { ignoreIcc: true }).raw().toBuffer())
      .toEqual(Buffer.alloc(WIDTH * CONTENT_HEIGHT * 4).fill(row));
  });

  it("rejects a change in the tile color profile instead of mixing encoded gamuts", async () => {
    const input = { create: { width: WIDTH, height: VIEWPORT_HEIGHT, channels: 3 as const, background: "white" } };
    const plain = await sharp(input).png().toBuffer();
    const tagged = await sharp(input).withIccProfile("p3").png().toBuffer();
    const { cdp, captureViewport } = tiledSession(1, 1, async (pageY) => pageY === 0 ? tagged : plain);
    await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport))
      .rejects.toMatchObject({ code: "screenshot-unavailable" });
  });

  it("filters translucent edge pixels with their coverage", async () => {
    const width = WIDTH * 2, height = VIEWPORT_HEIGHT * 2;
    const pixels = Buffer.alloc(width * height * 4).fill(Buffer.from([0, 0, 255, 0]));
    pixels.fill(Buffer.from([255, 0, 0, 255]), width * 4, width * 8);
    const png = await sharp(pixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
    const { cdp, captureViewport } = tiledSession(2, 1, async () => png);
    const result = await captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport);
    const output = await sharp(Buffer.from(result.data, "base64")).raw().toBuffer();
    expect([...output.subarray(0, 4)]).toEqual([255, 0, 0, 128]);
  });

  it("clamps edge samples when the native viewport is smaller than the CSS output", async () => {
    const pixels = Buffer.concat([Buffer.alloc(9), Buffer.alloc(9, 128), Buffer.alloc(9, 255)]);
    const png = await sharp(pixels, { raw: { width: 3, height: 3, channels: 3 } }).png().toBuffer();
    const { cdp, captureViewport } = tiledSession(0.75, 1, async () => png);
    const result = await captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport);
    const output = await sharp(Buffer.from(result.data, "base64")).raw().toBuffer();
    expect(Array.from({ length: CONTENT_HEIGHT }, (_, row) => output[row * WIDTH * 4])).toEqual([
      0, 80, 176, 255, 0, 80, 176, 255, 176, 255,
    ]);
  });

  it("uses a fixed isolated-world function with only coordinate values", () => {
    const parameters = captureScrollParameters({ executionContextId: 73, x: 4, y: 8 });
    expect(parameters).toMatchObject({ executionContextId: 73, returnByValue: true, awaitPromise: true, arguments: [{ value: 4 }, { value: 8 }] });
    expect(parameters.functionDeclaration).toContain("window.scrollTo");
    expect(parameters.functionDeclaration).not.toContain("${");
    expect(Object.keys(parameters)).toEqual(["executionContextId", "functionDeclaration", "returnByValue", "awaitPromise", "arguments"]);
  });

  it("rejects a page that does not advance to the requested tile", async () => {
    const { cdp, captureViewport } = tiledSession();
    vi.spyOn(cdp, "send").mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "Page.getLayoutMetrics") return {
        cssContentSize: { x: 0, y: 0, width: WIDTH, height: CONTENT_HEIGHT },
        cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: WIDTH, clientHeight: VIEWPORT_HEIGHT },
      };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 73 };
      if (method === "Runtime.callFunctionOn") return {};
      if (method === "Page.captureScreenshot") return { data: await tile(0) };
      throw new Error(`unexpected protocol call: ${method} ${String(params)}`);
    });
    await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport)).rejects.toMatchObject({ code: "screenshot-unavailable" });
  });

  it("rejects a tile when its viewport dimensions change during native capture", async () => {
    const { cdp, send, captureViewport } = tiledSession();
    const original = send.getMockImplementation();
    if (!original) throw new Error("Tile fixture has no protocol session");
    let layoutReads = 0;
    vi.spyOn(cdp, "send").mockImplementation(async (method, params) => {
      const response = await original(method, params);
      if (method !== "Page.getLayoutMetrics" || ++layoutReads !== 3) return response;
      const metrics = response as { cssContentSize: Record<string, number>; cssVisualViewport: Record<string, number> };
      return { ...metrics, cssVisualViewport: { ...metrics.cssVisualViewport, clientWidth: WIDTH + 1 } };
    });
    await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport)).rejects.toMatchObject({ code: "screenshot-unavailable" });
  });

  it("rejects a tile when horizontal scroll shifts during native capture", async () => {
    const { cdp, send, captureViewport } = tiledSession();
    const original = send.getMockImplementation();
    if (!original) throw new Error("Tile fixture has no protocol session");
    let layoutReads = 0;
    vi.spyOn(cdp, "send").mockImplementation(async (method, params) => {
      const response = await original(method, params);
      if (method !== "Page.getLayoutMetrics" || ++layoutReads !== 3) return response;
      const metrics = response as { cssContentSize: Record<string, number>; cssVisualViewport: Record<string, number> };
      return { ...metrics, cssVisualViewport: { ...metrics.cssVisualViewport, pageX: 1 } };
    });
    await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport)).rejects.toMatchObject({ code: "screenshot-unavailable" });
  });

  it("rejects a tile when its native capture scale changes", async () => {
    const { cdp, captureViewport } = tiledSession();
    let captures = 0;
    await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, async () => ({
      ...await captureViewport(), cssScale: ++captures === 1 ? 1 : 1.25,
    }))).rejects.toMatchObject({ code: "screenshot-unavailable" });
  });

  it("refuses a concurrent capture that shares a guest key", async () => {
    const pending = new Promise<never>(() => {});
    const cdp: CdpSession = {
      captureKey: {},
      send: async (method) => {
        if (method === "Page.getLayoutMetrics") return { cssContentSize: { x: 0, y: 0, width: 4, height: 4 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 4, clientHeight: 4 } };
        if (method === "Page.captureScreenshot") return pending;
        throw new Error(`unexpected protocol call: ${method}`);
      },
      onEvent: () => () => {},
    };
    const abort = new AbortController();
    const first = captureBrowserPage(cdp, abort.signal, {}, 1, 10_000);
    await expect(captureBrowserPage(cdp, new AbortController().signal, {}, 1, 10_000)).rejects.toMatchObject({ code: "screenshot-busy" });
    abort.abort();
    await expect(first).rejects.toMatchObject({ code: "cancelled" });
  });

  it("restores emulation after a rejected override", async () => {
    const clear = vi.fn(async () => {});
    const restore = vi.fn(async () => {});
    const cdp: CdpSession = {
      clearDeviceMetrics: clear,
      restoreCaptureScroll: restore,
      send: async (method) => {
        if (method === "Page.getLayoutMetrics") return { cssContentSize: { x: 0, y: 0, width: 4, height: 4 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 4, clientHeight: 4 } };
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 73 };
        if (method === "Emulation.setDeviceMetricsOverride") throw new Error("override refused");
        throw new Error(`unexpected protocol call: ${method}`);
      },
      onEvent: () => () => {},
    };
    await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000)).rejects.toThrow("override refused");
    expect(clear).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledWith({ executionContextId: 73, x: 0, y: 0 });
  });

  it("keeps a guest capture key busy until a timed-out restoration completes", async () => {
    let finishRestore: (() => void) | undefined;
    const restored = new Promise<void>((resolve) => { finishRestore = resolve; });
    const captureKey = {};
    const cdp: CdpSession = {
      captureKey,
      restoreCaptureScroll: async () => restored,
      send: async (method) => {
        if (method === "Page.getLayoutMetrics") return { cssContentSize: { x: 0, y: 0, width: WIDTH, height: VIEWPORT_HEIGHT }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: WIDTH, clientHeight: VIEWPORT_HEIGHT } };
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 73 };
        if (method === "Emulation.setDeviceMetricsOverride" || method === "Emulation.clearDeviceMetricsOverride" || method === "Runtime.callFunctionOn") return {};
        if (method === "Page.captureScreenshot") return { data: await tile(0) };
        throw new Error(`unexpected protocol call: ${method}`);
      },
      onEvent: () => () => {},
    };
    await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 60)).rejects.toMatchObject({ code: "screenshot-timeout" });
    await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 60)).rejects.toMatchObject({ code: "screenshot-busy" });
    if (!finishRestore) throw new Error("Restore did not start");
    finishRestore();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 60)).resolves.toMatchObject({ width: WIDTH, height: VIEWPORT_HEIGHT });
  });

  it("releases a guest after a temporary scroll restoration failure", async () => {
    const { cdp, restore, captureViewport } = tiledSession();
    restore.mockRejectedValueOnce(new Error("Temporary restoration failure"));
    await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport)).rejects.toThrow("Temporary restoration failure");
    await expect(captureBrowserPage(cdp, new AbortController().signal, { fullPage: true }, 1, 10_000, captureViewport)).resolves.toMatchObject({ height: CONTENT_HEIGHT });
    expect(restore).toHaveBeenCalledTimes(2);
  });

  it("restores sticky elements via document-bound cleanup when tiled capture is cancelled during or after sticky hiding", async () => {
    // 1. Cancel while hideCaptureStickyElements is still in flight.
    {
      const { cdp, send, captureViewport } = tiledSession();
      const restoreSticky = vi.fn(async () => {});
      cdp.restoreCaptureSticky = restoreSticky;
      const abort = new AbortController();
      const hideEntered = deferred<void>();
      const hideReply = deferred<unknown>();
      const original = send.getMockImplementation();
      if (!original) throw new Error("Tile fixture has no protocol session");
      send.mockImplementation(async (method, params) => {
        if (method === "Runtime.callFunctionOn" && String(params?.functionDeclaration).includes("__aveCaptureHiddenSticky") && !String(params?.functionDeclaration).includes("delete globalThis.__aveCaptureHiddenSticky")) {
          hideEntered.resolve();
          return hideReply.promise;
        }
        return original(method, params);
      });
      const pending = captureBrowserPage(cdp, abort.signal, { fullPage: true }, 1, 10_000, captureViewport);
      await hideEntered.promise;
      abort.abort(new Error("cancelled while hiding sticky"));
      hideReply.resolve({ result: { value: 2 } });
      await expect(pending).rejects.toMatchObject({ code: "cancelled" });
      expect(restoreSticky).toHaveBeenCalledWith(73);
    }

    // 2. Cancel after hideCaptureStickyElements resolved, during a later tile capture.
    {
      const { cdp, send, captureViewport } = tiledSession();
      const restoreSticky = vi.fn(async () => {});
      cdp.restoreCaptureSticky = restoreSticky;
      const abort = new AbortController();
      let captures = 0;
      const tileEntered = deferred<void>();
      const original = send.getMockImplementation();
      if (!original) throw new Error("Tile fixture has no protocol session");
      send.mockImplementation(async (method, params) => {
        if (method === "Page.captureScreenshot" && ++captures === 2) {
          tileEntered.resolve();
          return new Promise(() => {});
        }
        return original(method, params);
      });
      const pending = captureBrowserPage(cdp, abort.signal, { fullPage: true }, 1, 10_000, captureViewport);
      await tileEntered.promise;
      abort.abort(new Error("cancelled during second tile"));
      await expect(pending).rejects.toMatchObject({ code: "cancelled" });
      expect(restoreSticky).toHaveBeenCalledWith(73);
    }
  });
});
