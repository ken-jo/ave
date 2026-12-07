import { expect, test } from "@playwright/test";
import { contrastRatio } from "../../../src/ui/renderer/theme/resolve-theme.js";
import { openInlineSettings } from "./inline-settings.js";
import { withPageWindow } from "./renderer-events.js";
import { buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron } from "./seeded-electron.js";

// The settings body always reserves its scrollbar gutter. With a clear track the gutter shows the panel's own ground,
// and the thumb stands out from it. Pixels come from the UI view's own composited frame.
test("the settings gutter shows the panel's ground and a visible thumb in light and dark", async () => {
  const context = await launchSeededElectron({ historyRows: [], settings: buildLlmSettings() });
  try {
    const { app, page } = context;
    await setWindowSize(app, 1243, 800);
    await openInlineSettings(app, page, "appearance");
    for (const mode of ["light", "dark"] as const) {
      await page.evaluate((value) => window.aveApi.updateSettings({ appearance: { mode: value, lightScheme: "github-light", darkScheme: "github-dark" } }), mode);
      await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute("data-shell"))).toBe(mode);
      const geometry = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>(".ave-settings-scroll");
        if (!scroller) throw new Error("Expected the settings scroll body");
        scroller.scrollTop = 0;
        const rect = scroller.getBoundingClientRect();
        const visible = { top: Math.max(rect.top, 0), bottom: Math.min(rect.bottom, innerHeight) };
        return {
          gutter: scroller.offsetWidth - scroller.clientWidth,
          overflow: scroller.scrollHeight > scroller.clientHeight,
          thumbShare: scroller.clientHeight / scroller.scrollHeight,
          scrollbarColor: getComputedStyle(scroller).scrollbarColor,
          right: rect.right, top: rect.top, height: scroller.clientHeight, visible,
        };
      });
      expect(geometry.overflow, "settings content must overflow for a thumb to show").toBe(true);
      expect(geometry.gutter).toBeGreaterThan(0);
      expect(geometry.scrollbarColor).toMatch(/ rgba\(0, 0, 0, 0\)$/);
      await page.waitForTimeout(300);
      const pixels = await withPageWindow(app, page, async (win, g) => {
        const image = await win.webContents.capturePage();
        const size = image.getSize();
        const bitmap = image.toBitmap();
        const scale = size.width / win.getContentBounds().width;
        const at = (x: number, y: number) => {
          const offset = (Math.floor(y * scale) * size.width + Math.floor(x * scale)) * 4;
          // The bitmap is BGRA.
          const [b, g, r, a] = Array.from(bitmap.subarray(offset, offset + 4));
          return [r, g, b, a].map((channel) => channel ?? Number.NaN);
        };
        const gutterX = g.right - g.gutter / 2;
        const thumbEnd = g.top + g.height * g.thumbShare;
        const trackY = Math.min(g.visible.bottom - 8, thumbEnd + 24);
        return {
          track: at(gutterX, trackY),
          panel: at(g.right - g.gutter - 3, trackY),
          thumb: at(gutterX, Math.max(g.visible.top, g.top) + Math.min(24, (thumbEnd - g.top) / 2)),
        };
      }, geometry);
      const hex = (rgba: number[]) => `#${rgba.slice(0, 3).map((c) => c.toString(16).padStart(2, "0")).join("")}`;
      await test.info().attach(`gutter-${mode}.json`, { body: JSON.stringify({ geometry, pixels }, null, 2), contentType: "application/json" });
      // No strip: the empty track is the panel's own ground.
      expect(pixels.track).toEqual(pixels.panel);
      // The thumb stays a visible bar on that ground (schemes.test holds the thumb to 1.6:1 on every ground).
      expect(contrastRatio(hex(pixels.thumb), hex(pixels.panel))).toBeGreaterThanOrEqual(1.6);
    }
  } finally {
    await teardownSeededElectron(context, { terminate: true });
  }
});
