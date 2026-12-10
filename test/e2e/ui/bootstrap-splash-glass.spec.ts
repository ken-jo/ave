import { expect, test } from "@playwright/test";
import { SPLASH_BRAND, SPLASH_GLASS_TINT_FLOOR } from "../../../src/shared/bootstrap-splash-palette.js";
import { withPageWindow } from "./renderer-events.js";
import { buildLlmSettings, launchSeededElectron, teardownSeededElectron } from "./seeded-electron.js";

// The splash's ground and panel as the engine resolves its cascade: preload sets both `data-shell` and `data-glass`, so
// rules of equal weight are decided by order, which a reading of the rule text cannot show.
test("the boot splash leaves glass clear at the edge and sets its text on a tinted panel", async () => {
  const context = await launchSeededElectron({ historyRows: [], settings: buildLlmSettings() });
  try {
    const { app, page } = context;
    const splashUrl = await withPageWindow(app, page, (win) => win.webContents.navigationHistory.getEntryAtIndex(0).url);
    expect(splashUrl.startsWith("data:text/html")).toBe(true);
    const appUrl = await withPageWindow(app, page, (win) => win.webContents.getURL());
    for (const shell of ["light", "dark"] as const) {
      await page.evaluate((mode) => window.aveApi.updateSettings({ appearance: { mode } }), shell);
      await withPageWindow(app, page, async (win, url) => { await win.webContents.loadURL(url); }, splashUrl);
      await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute("data-shell"))).toBe(shell);
      const cdp = await page.context().newCDPSession(page);
      const read = () => page.evaluate(() => {
        const style = (selector: string) => {
          const element = document.querySelector(selector);
          if (!element) throw new Error(`Expected ${selector} in the splash`);
          return getComputedStyle(element);
        };
        // The resolved colours a rule would paint, read from a probe in the same document.
        const resolve = (property: "color", value: string) => {
          const probe = document.createElement("span");
          probe.style.setProperty(property, value);
          document.body.append(probe);
          const resolved = getComputedStyle(probe).getPropertyValue(property);
          probe.remove();
          return resolved;
        };
        return {
          glass: document.documentElement.hasAttribute("data-glass"),
          grounds: ["html", "body", ".wrap"].map((selector) => style(selector).backgroundColor),
          panel: style(".panel").backgroundColor,
          version: style(".version").backgroundColor,
          versionOpacity: style(".version").opacity,
          versionShadow: style(".version").textShadow,
          logoFilter: style(".logo").filter,
          text: [style(".status").color, style(".version").color],
          name: style(".name").color,
          dot: style(".dot").backgroundColor,
          foreground: resolve("color", "hsl(var(--foreground))"),
          background: resolve("color", "hsl(var(--background))"),
          muted: resolve("color", "hsl(var(--muted-foreground))"),
        };
      });
      const alpha = (color: string) => {
        const channels = color.match(/[\d.]+/g)?.map(Number) ?? [];
        return channels.length === 4 ? channels[3] ?? Number.NaN : 1;
      };
      const brand = await page.evaluate((hex) => {
        const probe = document.createElement("span");
        probe.style.color = hex;
        document.body.append(probe);
        const resolved = getComputedStyle(probe).color;
        probe.remove();
        return resolved;
      }, SPLASH_BRAND[shell]);

      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "no-preference" }] });
      const clear = await read();
      if (process.platform === "darwin") expect(clear.glass, "macOS windows carry the material").toBe(true);
      // The brand follows the app's shell.
      expect([clear.name, clear.dot]).toEqual([brand, brand]);
      if (clear.glass) {
        expect(clear.grounds).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
        // The panel stands on the tint floor. The version has a shadow around each glyph.
        expect(alpha(clear.panel)).toBeGreaterThanOrEqual(SPLASH_GLASS_TINT_FLOOR - 0.005);
        expect(clear.version).toBe("rgba(0, 0, 0, 0)");
        expect(clear.versionOpacity).toBe("1");
        expect(clear.versionShadow).not.toBe("none");
        expect(clear.logoFilter).toBe("none");
        expect(clear.text).toEqual([clear.foreground, clear.muted]);
      } else {
        expect(clear.grounds).toEqual([clear.background, clear.background, clear.background]);
        expect(clear.text).toEqual([clear.muted, clear.muted]);
        expect(clear.logoFilter).toContain("drop-shadow(");
      }

      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] });
      const reduced = await read();
      expect(reduced.grounds).toEqual([reduced.background, reduced.background, reduced.background]);
      if (reduced.glass) expect([reduced.panel, reduced.version]).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
      await cdp.detach();
      // Back to the app, whose preload carries the settings call the next shell needs.
      await withPageWindow(app, page, async (win, url) => { await win.webContents.loadURL(url); }, appUrl);
      await expect.poll(() => page.evaluate(() => typeof window.aveApi?.updateSettings)).toBe("function");
    }
  } finally {
    await teardownSeededElectron(context, { terminate: true });
  }
});
