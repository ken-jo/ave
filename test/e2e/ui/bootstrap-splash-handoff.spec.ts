import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { SPLASH_BRAND } from "../../../src/shared/bootstrap-splash-palette.js";
import { withPageWindow } from "./renderer-events.js";
import { buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron } from "./seeded-electron.js";

type Frame = { at: number; data: string };
type Variant = { shell: "light" | "dark"; transparency: "no-preference" | "reduce" };

const VARIANTS: readonly Variant[] = [
  { shell: "light", transparency: "no-preference" },
  { shell: "dark", transparency: "no-preference" },
  { shell: "light", transparency: "reduce" },
  { shell: "dark", transparency: "reduce" },
];

// The panel's parts, in either splash document, as [left, top, width, height].
const PANEL_RECTS = `(() => Object.fromEntries([".ave-splash-logo", ".ave-splash-name", ".ave-splash-status", ".ave-splash-dots"].map((selector) => {
  const element = document.querySelector(selector);
  if (!element) return [selector, null];
  const { left, top, width, height } = element.getBoundingClientRect();
  return [selector, [left, top, width, height].map((value) => Math.round(value * 10) / 10)];
})))`;

// Stamps, in every new document, the wall time of React's first commit into #root: the first child that is not the
// static boot splash. A document without a static splash (an empty #root) stamps its first child.
const COMMIT_PROBE = `(() => {
  const stamp = () => {
    const root = document.getElementById("root");
    if (!root || window.__aveFirstCommitAt) return false;
    if (![...root.children].some((child) => !child.hasAttribute("data-ave-boot-splash"))) return false;
    window.__aveFirstCommitAt = Date.now();
    return true;
  };
  const observer = new MutationObserver(() => { if (stamp()) observer.disconnect(); });
  observer.observe(document, { childList: true, subtree: true });
  // The static splash's layout once its document has parsed, before the renderer's IPC lets React commit.
  document.addEventListener("DOMContentLoaded", () => {
    if (!document.querySelector("[data-ave-boot-splash]") || window.__aveFirstCommitAt) return;
    window.__aveStaticSplashRects = (${PANEL_RECTS})();
  });
})();`;

// The window from the data: splash's last frame to React's first commit in index.html must show the wordmark in every
// frame: the switch to index.html must not leave the bare window between the two. Screencast frames arrive only on a
// change, so the frame on screen when the switch starts counts too, and the splash's working dots keep frames coming.
test("the wordmark stays on screen from the splash, through the document switch, to React's first commit", async () => {
  const testInfo = test.info();
  const context = await launchSeededElectron({ historyRows: [], settings: buildLlmSettings() });
  const captures = testInfo.outputPath("captures");
  mkdirSync(captures, { recursive: true });
  const summary: Record<string, unknown>[] = [];
  try {
    const { app, page } = context;
    await setWindowSize(app, 1280, 800, page);
    const splashUrl = await withPageWindow(app, page, (win) => win.webContents.navigationHistory.getEntryAtIndex(0).url);
    expect(splashUrl.startsWith("data:text/html")).toBe(true);
    const appUrl = await withPageWindow(app, page, (win) => win.webContents.getURL());
    expect(appUrl.startsWith("file:")).toBe(true);

    for (const { shell, transparency } of VARIANTS) {
      const label = `${shell}-${transparency === "reduce" ? "reduced-transparency" : "glass"}`;
      await page.evaluate((mode) => window.aveApi.updateSettings({ appearance: { mode } }), shell);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Page.enable");
      const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: COMMIT_PROBE });
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: transparency }] });

      // The splash first, as boot shows it, until its working dots have run a while.
      await withPageWindow(app, page, async (win, url) => { await win.webContents.loadURL(url); }, splashUrl);
      await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute("data-shell"))).toBe(shell);
      const wordmark = await page.evaluate(() => {
        const name = document.querySelector(".ave-splash-name, .name");
        if (!name) throw new Error("Expected the splash wordmark");
        const { left, top, width, height } = name.getBoundingClientRect();
        return { left, top, width, height, viewport: innerWidth };
      });
      const splashRects = await page.evaluate(`(${PANEL_RECTS})()`) as Record<string, number[] | null>;
      const frames: Frame[] = [];
      cdp.on("Page.screencastFrame", (frame) => {
        frames.push({ at: (frame.metadata.timestamp ?? Date.now() / 1000) * 1000, data: frame.data });
        void cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
      });
      await cdp.send("Page.startScreencast", { format: "png", everyNthFrame: 1 });
      await page.waitForTimeout(600);

      // The switch, exactly as main makes it at the end of boot.
      const switchAt = await withPageWindow(app, page, (win, url) => {
        const at = Date.now();
        void win.webContents.loadURL(url);
        return at;
      }, appUrl);
      // The navigation destroys the splash's context mid-poll; a read that lands in that gap reads as "not yet".
      await expect.poll(() => page.evaluate(() => (window as unknown as { __aveFirstCommitAt?: number }).__aveFirstCommitAt ?? 0).catch(() => 0), { timeout: 30_000 }).toBeGreaterThan(0);
      const commitAt = await page.evaluate(() => (window as unknown as { __aveFirstCommitAt: number }).__aveFirstCommitAt);
      const staticRects = await page.evaluate(() => (window as unknown as { __aveStaticSplashRects?: Record<string, number[] | null> }).__aveStaticSplashRects ?? null);
      // React's first commit took the static splash, its rules included, out of #root.
      await expect.poll(() => page.evaluate(() => document.querySelector("#root > [data-ave-boot-splash], .ave-splash-stage") === null)).toBe(true);
      await page.waitForTimeout(300);
      await cdp.send("Page.stopScreencast");
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await cdp.send("Emulation.setEmulatedMedia", { features: [] });
      await cdp.detach();

      // The frame on screen when the switch starts, every frame until the commit, and the first one after it.
      const before = frames.filter((frame) => frame.at < switchAt);
      const during = frames.filter((frame) => frame.at >= switchAt && frame.at < commitAt);
      const after = frames.filter((frame) => frame.at >= commitAt);
      const judged = [...before.slice(-1), ...during];
      const marks = await app.evaluate(({ nativeImage }, { images, rect, brand }) => images.map((data) => {
        const image = nativeImage.createFromBuffer(Buffer.from(data, "base64"));
        const { width, height } = image.getSize();
        const scale = width / rect.viewport;
        const bitmap = image.toBitmap();
        const [r0, g0, b0] = [1, 3, 5].map((at) => Number.parseInt(brand.slice(at, at + 2), 16)) as [number, number, number];
        let hits = 0;
        for (let y = Math.floor(rect.top * scale); y < Math.min(height, Math.ceil((rect.top + rect.height) * scale)); y++) {
          for (let x = Math.floor(rect.left * scale); x < Math.min(width, Math.ceil((rect.left + rect.width) * scale)); x++) {
            const at = (y * width + x) * 4;
            // toBitmap is BGRA.
            const [b = 0, g = 0, r = 0] = [bitmap[at], bitmap[at + 1], bitmap[at + 2]];
            if (Math.abs(r - r0) + Math.abs(g - g0) + Math.abs(b - b0) <= 60) hits++;
          }
        }
        return hits;
      }), { images: judged.map((frame) => frame.data), rect: wordmark, brand: SPLASH_BRAND[shell] });
      const empty = marks.filter((hits) => hits < 20).length;
      judged.forEach((frame, index) => {
        writeFileSync(join(captures, `${label}-${String(index).padStart(2, "0")}-${Math.round(frame.at - switchAt)}ms-${(marks[index] ?? 0) >= 20 ? "wordmark" : "EMPTY"}.png`), Buffer.from(frame.data, "base64"));
      });
      if (after[0]) writeFileSync(join(captures, `${label}-zz-first-after-commit-${Math.round(after[0].at - switchAt)}ms.png`), Buffer.from(after[0].data, "base64"));
      const settled = after.at(-1);
      if (settled && settled !== after[0]) writeFileSync(join(captures, `${label}-zz-last-after-commit-${Math.round(settled.at - switchAt)}ms.png`), Buffer.from(settled.data, "base64"));
      summary.push({ variant: label, splashRects, staticRects, switchToCommitMs: commitAt - switchAt, judgedFrames: judged.length, framesDuringSwitch: during.length, emptyFrames: empty, wordmarkPixels: marks });
      writeFileSync(join(captures, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
      testInfo.annotations.push({ type: "handoff", description: JSON.stringify(summary.at(-1)) });

      // Soft, so every variant reports before the test fails. The probe works: frames arrived throughout, and the splash's own frame carries the wordmark.
      expect.soft(judged.length, `${label}: frames judged`).toBeGreaterThanOrEqual(2);
      expect.soft(marks[0], `${label}: the splash frame shows the wordmark`).toBeGreaterThanOrEqual(20);
      // No jump at the switch: the static copy lays its logo, wordmark, status line and dots out where the data: splash did.
      // A build without the shared panel (the control) has no static copy to compare; one with it must have measured it.
      if (splashRects[".ave-splash-name"]) expect.soft(staticRects, `${label}: the static splash was measured before the commit`).not.toBeNull();
      if (staticRects) {
        for (const [selector, rect] of Object.entries(splashRects)) {
          expect.soft(rect, `${label}: ${selector} in the data: splash`).not.toBeNull();
          // The status line's width follows its text, which differs between the two documents.
          const compared = selector === ".ave-splash-status" ? [1, 3] : [0, 1, 2, 3];
          for (const at of compared) expect.soft(Math.abs((staticRects[selector]?.[at] ?? Number.NaN) - (rect?.[at] ?? Number.NaN)), `${label}: ${selector}[${at}]`).toBeLessThanOrEqual(0.5);
        }
      }
      expect.soft(empty, `${label}: frames without the wordmark between the splash and the first commit`).toBe(0);
    }
  } finally {
    console.log(`[splash-handoff] ${JSON.stringify(summary)}`);
    await teardownSeededElectron(context, { terminate: true });
  }
});
