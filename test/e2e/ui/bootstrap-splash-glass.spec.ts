import { expect, test } from "@playwright/test";
import { SPLASH_BRAND } from "../../../src/shared/bootstrap-splash-palette.js";
import { withPageWindow } from "./renderer-events.js";
import { buildLlmSettings, launchSeededElectron, teardownSeededElectron } from "./seeded-electron.js";

// The splash's ground as the engine resolves its cascade: preload sets both `data-shell` and `data-glass`, so rules of
// equal weight are decided by order, which a reading of the rule text cannot show.
test("the boot splash leaves the whole window bare on glass, with no tint or card under its text, and the app's empty root matches it", async () => {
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
          panel: style(".ave-splash-panel").backgroundColor,
          panelRadius: style(".ave-splash-panel").borderRadius,
          panelShadow: style(".ave-splash-panel").boxShadow,
          version: style(".version").backgroundColor,
          versionOpacity: style(".version").opacity,
          versionShadow: style(".version").textShadow,
          logoFilter: style(".ave-splash-logo").filter,
          text: [style(".ave-splash-status").color, style(".version").color],
          name: style(".ave-splash-name").color,
          dot: style(".ave-splash-dot").backgroundColor,
          foreground: resolve("color", "hsl(var(--foreground))"),
          background: resolve("color", "hsl(var(--background))"),
          muted: resolve("color", "hsl(var(--muted-foreground))"),
        };
      });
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
        // The material shows edge to edge: no tint on the root and no card below it.
        expect(clear.grounds).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
        expect([clear.panel, clear.panelRadius, clear.panelShadow]).toEqual(["rgba(0, 0, 0, 0)", "0px", "none"]);
        expect(clear.version).toBe("rgba(0, 0, 0, 0)");
        expect(clear.versionOpacity).toBe("1");
        expect(clear.versionShadow).toBe("none");
        expect(clear.logoFilter).toBe("none");
        expect(clear.text).toEqual([clear.foreground, clear.foreground]);
      } else {
        expect(clear.grounds).toEqual([clear.background, clear.background, clear.background]);
        expect(clear.text).toEqual([clear.muted, clear.muted]);
        expect(clear.logoFilter).toContain("drop-shadow(");
      }

      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] });
      const reduced = await read();
      // Reduced transparency: an opaque ground across the whole window, still with no card.
      expect(reduced.grounds).toEqual(reduced.glass
        ? [reduced.background, "rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]
        : [reduced.background, reduced.background, reduced.background]);
      expect([reduced.panel, reduced.version]).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
      await cdp.detach();
      // Back to the app, whose preload carries the settings call the next shell needs.
      await withPageWindow(app, page, async (win, url) => { await win.webContents.loadURL(url); }, appUrl);
      await expect.poll(() => page.evaluate(() => typeof window.aveApi?.updateSettings)).toBe("function");
      // Mounted means React's first commit: a child other than index.html's static splash.
      await expect.poll(() => page.evaluate(() => [...document.getElementById("root")?.children ?? []].some((child) => !child.hasAttribute("data-ave-boot-splash")))).toBe(true);
      if (!clear.glass) continue;

      // The handoff: until React mounts, the app document's empty #root must leave the very ground the splash left,
      // edge to edge, so the window does not change ground between the two. An empty root of the document's own
      // classes stands in for the one React has filled, on each glass platform's rules, then the live root returns.
      const appCdp = await page.context().newCDPSession(page);
      for (const [transparency, splashGround] of [["no-preference", clear.grounds[0]], ["reduce", reduced.grounds[0]]] as const) {
        await appCdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: transparency }] });
        for (const platform of ["darwin", "win32"] as const) {
          const probe = await page.evaluate((emulated) => {
            const html = document.documentElement;
            const live = document.getElementById("root");
            if (!live) throw new Error("Expected the app's #root");
            const platform = html.getAttribute("data-platform");
            html.setAttribute("data-platform", emulated);
            const empty = document.createElement("div");
            empty.className = live.className;
            live.removeAttribute("id");
            // Out of the flow while the stand-in is measured: two full-height roots would overflow into a scrollbar.
            live.style.setProperty("display", "none");
            empty.id = "root";
            live.before(empty);
            let paint: string, withSplash: string, native: string, rect: number[];
            try {
              const { left, top, width, height } = empty.getBoundingClientRect();
              rect = [left, top, width, height];
              paint = getComputedStyle(empty).backgroundColor;
              // Holding index.html's static splash, before React's first commit: the same ground.
              const splash = document.createElement("div");
              splash.setAttribute("data-ave-boot-splash", "");
              empty.append(splash);
              withSplash = getComputedStyle(empty).backgroundColor;
              splash.remove();
              empty.setAttribute("data-ave-native-branch", "");
              native = getComputedStyle(empty).backgroundColor;
            } finally {
              empty.remove();
              live.style.removeProperty("display");
              live.id = "root";
            }
            try {
              return {
                paint,
                withSplash,
                native,
                rect,
                viewport: [0, 0, window.innerWidth, window.innerHeight],
                mounted: getComputedStyle(live).backgroundColor,
                tint: getComputedStyle(html).getPropertyValue("--glass-tint-alpha").trim(),
              };
            } finally {
              if (platform === null) html.removeAttribute("data-platform");
              else html.setAttribute("data-platform", platform);
            }
          }, platform);
          const at = `${shell} ${platform} ${transparency}`;
          expect(probe.paint, `${at}: empty root matches the splash's ground`).toBe(splashGround);
          expect(probe.withSplash, `${at}: root holding the static splash matches the splash's ground`).toBe(splashGround);
          expect(probe.rect, `${at}: empty root covers the window`).toEqual(probe.viewport);
          expect(probe.native, `${at}: a native branch stays clear`).toBe("rgba(0, 0, 0, 0)");
          // Mounted, the Windows dark wash is unchanged: black at the user's alpha; every other root stays clear.
          expect(probe.mounted, `${at}: mounted root`).toBe(platform === "win32" && shell === "dark" && transparency === "no-preference"
            ? `rgba(0, 0, 0, ${probe.tint})`
            : "rgba(0, 0, 0, 0)");
        }
      }
      await appCdp.detach();
    }
  } finally {
    await teardownSeededElectron(context, { terminate: true });
  }
});
