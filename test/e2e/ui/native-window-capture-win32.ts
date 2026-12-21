import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";
import type { TestInfo } from "@playwright/test";
import type { ElectronApplication, Page } from "playwright";
import { buildWindowsWindowCapture } from "../../../scripts/build-windows-window-capture.mjs";
import { browserHostIdentity } from "./browser-native-target.js";
import { electronMainPid } from "./electron-main-pid.js";
import { captureWithInactiveOwner, destroyCaptureOwner } from "./native-window-capture-activation.js";
import { assertWin32CaptureMatchesBounds, type Win32CaptureGeometry, win32CapturePixel } from "./native-window-capture-win32-geometry.js";
import { REPO_ROOT } from "./seeded-electron.js";

const run = promisify(execFile);
let captureExecutable: Promise<string> | undefined;

/** Windows backend of `native-window-capture.ts`: the same contract, captured by Windows.Graphics.Capture in physical pixels. */
export async function prepareNativeWindowCaptureWin32(): Promise<string> {
  if (!captureExecutable) {
    captureExecutable = (async () => {
      const build = buildWindowsWindowCapture({ root: REPO_ROOT, ifStale: true });
      assert(build, "Native capture helper is unavailable");
      const preflight = await run(build.helper, ["--preflight"]).then(({ stdout }) => stdout, (error: unknown) => String((error as { stdout?: unknown }).stdout ?? error));
      const support = (() => { try { return JSON.parse(preflight) as { graphicsCaptureSupported?: boolean }; } catch { return {}; } })();
      if (support.graphicsCaptureSupported !== true) throw new Error(`WGC unavailable: Windows.Graphics.Capture is not supported on this host (${preflight.trim()})`);
      return build.helper;
    })();
  }
  return captureExecutable;
}

export async function captureNativeWindowWin32(app: ElectronApplication, page: Page, testInfo: TestInfo, name: string) {
  const helper = await prepareNativeWindowCaptureWin32();
  const sourceRevision = (await run("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"])).stdout.trim();
  assert.match(sourceRevision, /^[0-9a-f]{40}$/);
  const identity = await browserHostIdentity(app, page);
  const inspect = () => app.evaluate(({ BaseWindow, screen, webContents }, identity) => {
    const owner = BaseWindow.fromId(identity.windowId);
    const chrome = webContents.fromId(identity.chromeId);
    if (!owner || owner.isDestroyed() || !chrome || chrome.isDestroyed()) throw new Error("Native capture owner is unavailable");
    return {
      ...identity, mediaSourceId: owner.getMediaSourceId(),
      bounds: owner.getBounds(), content: owner.getContentBounds(), zoom: chrome.getZoomFactor(),
      // Physical pixels per DIP on the display the window is on; Chromium includes the Windows text scale here.
      pixelsPerDip: screen.getDisplayMatching(owner.getBounds()).scaleFactor,
      focusable: owner.isFocusable(), focused: owner.isFocused(), focusedContentsId: webContents.getFocusedWebContents()?.id ?? null,
    };
  }, identity);
  // The helper refuses a window this process does not own, so the HWND check binds the capture to the Electron main process.
  const before = { ...(await inspect()), ownerPid: await electronMainPid(app) };
  const ui = await page.evaluate(() => ({
    viewport: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
    activeElement: document.activeElement ? {
      tag: document.activeElement.tagName, id: document.activeElement.id,
      testId: document.activeElement.getAttribute("data-testid"), role: document.activeElement.getAttribute("role"),
    } : null,
    nativePageHoles: Array.from(document.querySelectorAll("[data-ave-native-page]")).map(element => ({
      tabId: element.getAttribute("data-tab-id"), surface: element.getAttribute("data-ave-native-page"),
      bounds: element.getBoundingClientRect().toJSON(), visibility: getComputedStyle(element).visibility,
    })),
  }));
  assert.equal(before.focused, false, "Background capture must not focus its owner");
  // On Windows the media source id carries the top-level HWND.
  const windowId = /^window:(\d+):/.exec(before.mediaSourceId)?.[1];
  assert(windowId, "Native capture requires an exact native window id");
  const captureFrame = async (path: string) => {
    const captured = await run(helper, [windowId, String(before.ownerPid), String(before.bounds.width), String(before.bounds.height), path]).catch((error: unknown) => {
      const detail = error instanceof Error && "stdout" in error ? String(error.stdout).trim() : "";
      throw new Error(`WGC unavailable: native window capture failed${detail ? `: ${detail}` : ""}`, { cause: error });
    });
    return JSON.parse(captured.stdout) as Win32CaptureGeometry & {
      windowId: number; ownerPid: number; frontmostBefore: number; frontmostAfter: number; targetActivatedDuringCapture: boolean; onScreen: boolean;
    };
  };
  // Some desktops reject WS_EX_NOACTIVATE in CreateForWindow. Match the plain window's inactive but focusable
  // presentation only on the isolated runner, for the lifetime of each helper call. Never focus or raise the window.
  const capture = async (path: string) => {
    if (process.env.RUNNER_ENVIRONMENT !== "github-hosted" || before.focusable) return captureFrame(path);
    const setFocusable = (focusable: boolean) => app.evaluate(({ BaseWindow }, { windowId, focusable }) => {
      const owner = BaseWindow.fromId(windowId);
      if (!owner || owner.isDestroyed()) throw new Error("Native capture owner is unavailable");
      const focused = owner.isFocused();
      if (!focusable || !focused) owner.setFocusable(focusable);
      if (focused || owner.isFocused()) throw new Error("Native capture must not activate its owner");
      if (owner.isFocusable() !== focusable) throw new Error("Native capture could not set window focusability");
    }, { windowId: identity.windowId, focusable });
    const startObserver = () => spawn(helper, ["--observe-inactive", windowId, String(before.ownerPid)], { windowsHide: true });
    return captureWithInactiveOwner(startObserver, setFocusable, () => captureFrame(path), () => destroyCaptureOwner(app, identity.windowId, before.ownerPid));
  };
  const assertBackground = (captured: { frontmostBefore: number; frontmostAfter: number; targetActivatedDuringCapture: boolean }) => {
    assert.notEqual(captured.frontmostBefore, before.ownerPid);
    assert.notEqual(captured.frontmostAfter, before.ownerPid);
    assert.equal(captured.targetActivatedDuringCapture, false);
  };
  const anchor = await captureHostAnchor(app, page, testInfo, name, identity, before, capture, assertBackground);
  const path = testInfo.outputPath(`${name}.png`);
  const result = await capture(path);
  const after = await inspect();
  // The anchor is removed before this capture; a leaked square would corrupt the samples the specs take.
  const [leaked] = await sampleNativeWindowWin32(app, { path, before, result }, [anchor.point]);
  assert.notDeepEqual(leaked, ANCHOR_COLOR, "The native capture anchor must be gone before the spec capture");
  const statePath = testInfo.outputPath(`${name}-native-state.json`);
  await fs.writeFile(statePath, `${JSON.stringify({ sourceRevision, before, ui, anchor, result, after }, null, 2)}\n`);
  await testInfo.attach(`${name}-native-state`, { path: statePath, contentType: "application/json" });
  assert.equal(after.focused, false);
  assert.equal(after.focusedContentsId, before.focusedContentsId);
  assertBackground(result);
  assert.equal(result.windowId, Number(windowId));
  assert.equal(result.ownerPid, before.ownerPid);
  assert.equal(result.onScreen, true, "Native capture requires a visible, uncloaked, unminimized window");
  // The image is the window's visible frame in physical pixels; its client area is Electron's content area at the window's scale.
  assert.deepEqual({ width: result.width, height: result.height }, { width: result.frame.width, height: result.frame.height });
  assertWin32CaptureMatchesBounds(result, before.bounds, before.content, before.pixelsPerDip);
  assert(result.client.x >= result.frame.x && result.client.y >= result.frame.y
    && result.client.x + result.client.width <= result.frame.x + result.frame.width
    && result.client.y + result.client.height <= result.frame.y + result.frame.height, "Captured client area must lie inside the captured frame");
  await testInfo.attach(name, { path, contentType: "image/png" });
  return { path, before, result, after };
}

const ANCHOR_COLOR = [255, 0, 255, 255];
const ANCHOR_CSS_SIZE = 8;

/**
 * Positive anchor: an opaque magenta square is painted into the host page where no other web contents view covers it,
 * captured to `<name>-anchor.png`, and its centre must sample exactly that colour through the same mapping the specs use.
 * The square is removed before the capture the specs sample.
 */
async function captureHostAnchor(app: ElectronApplication, page: Page, testInfo: TestInfo, name: string,
  identity: Awaited<ReturnType<typeof browserHostIdentity>>, { zoom, pixelsPerDip }: { zoom: number; pixelsPerDip: number }, capture: (path: string) => Promise<Win32CaptureGeometry & { onScreen: boolean; frontmostBefore: number; frontmostAfter: number; targetActivatedDuringCapture: boolean }>,
  assertBackground: (result: { frontmostBefore: number; frontmostAfter: number; targetActivatedDuringCapture: boolean }) => void) {
  const point = await app.evaluate(({ BaseWindow }, { identity, zoom, size }) => {
    const owner = BaseWindow.fromId(identity.windowId);
    if (!owner || owner.isDestroyed()) throw new Error("Native capture owner is unavailable");
    const covers: { x: number; y: number; width: number; height: number }[] = [];
    const visit = (view: Electron.View, x: number, y: number) => {
      for (const child of view.children) {
        const bounds = child.getBounds();
        const contents = "webContents" in child ? (child as Electron.WebContentsView).webContents : undefined;
        if (contents && contents.id !== identity.chromeId && child.getVisible() && bounds.width > 0 && bounds.height > 0) {
          covers.push({ x: x + bounds.x, y: y + bounds.y, width: bounds.width, height: bounds.height });
        }
        visit(child, x + bounds.x, y + bounds.y);
      }
    };
    visit(owner.contentView, 0, 0);
    const content = owner.getContentBounds();
    const width = content.width / zoom;
    const height = content.height / zoom;
    const candidates = [{ x: 24, y: 24 }, { x: width - 32, y: 24 }, { x: 24, y: height - 32 }, { x: width - 32, y: height - 32 }, { x: width / 2, y: height / 2 }]
      .map(({ x, y }) => ({ x: Math.round(x), y: Math.round(y) }));
    const free = candidates.find(({ x, y }) => covers.every(cover => {
      const half = (size / 2 + 2) * zoom;
      return x * zoom + half <= cover.x || x * zoom - half >= cover.x + cover.width || y * zoom + half <= cover.y || y * zoom - half >= cover.y + cover.height;
    }));
    if (!free) throw new Error("Native capture anchor has no host point free of other views");
    return free;
  }, { identity, zoom, size: ANCHOR_CSS_SIZE });
  await page.evaluate(({ x, y, size }) => new Promise<void>(resolve => {
    const marker = document.createElement("div");
    marker.id = "ave-native-capture-anchor";
    marker.setAttribute("aria-hidden", "true");
    marker.style.cssText = `position:fixed;left:${x - size / 2}px;top:${y - size / 2}px;width:${size}px;height:${size}px;background:rgb(255,0,255);opacity:1;z-index:2147483647;pointer-events:none`;
    document.documentElement.append(marker);
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }), { ...point, size: ANCHOR_CSS_SIZE });
  const path = testInfo.outputPath(`${name}-anchor.png`);
  try {
    const result = await capture(path);
    assertBackground(result);
    assert.equal(result.onScreen, true, "Native capture anchor requires a visible window");
    const [pixel] = await sampleNativeWindowWin32(app, { path, before: { zoom, pixelsPerDip }, result }, [point]);
    assert.deepEqual(pixel, ANCHOR_COLOR, `Native capture anchor at CSS (${point.x},${point.y}) must sample the painted host colour`);
    return { point, pixel };
  } finally {
    await page.evaluate(() => {
      document.getElementById("ave-native-capture-anchor")?.remove();
      return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
  }
}

export async function sampleNativeWindowWin32(app: ElectronApplication, capture: { path: string; before: { zoom: number; pixelsPerDip: number }; result: Win32CaptureGeometry }, points: readonly { x: number; y: number }[]) {
  const png = (await fs.readFile(capture.path)).toString("base64");
  const pixels = points.map(point => win32CapturePixel(capture.result, capture.before.pixelsPerDip, capture.before.zoom, point));
  return app.evaluate(({ nativeImage }, input) => {
    const image = nativeImage.createFromBuffer(Buffer.from(input.png, "base64"));
    const size = image.getSize();
    const bitmap = image.toBitmap();
    return input.pixels.map(({ x, y }) => {
      if (x < 0 || y < 0 || x >= size.width || y >= size.height) throw new Error("Native sample lies outside the target window");
      const offset = (y * size.width + x) * 4;
      return [bitmap[offset + 2], bitmap[offset + 1], bitmap[offset], bitmap[offset + 3]];
    });
  }, { png, pixels });
}
