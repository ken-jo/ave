// @vitest-environment jsdom
import { assert, describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { translate, type Locale } from "../../i18n/index.js";
import { loadBootstrapSplash, updateSplashStatus } from "../bootstrap-splash.js";
import type { MainWindow } from "../main-window-host.js";

const SOURCE = resolve(import.meta.dirname, "../bootstrap-splash.ts");
const { getMainWindow } = vi.hoisted(() => ({ getMainWindow: vi.fn() }));
vi.mock("../app-state.js", () => ({ getMainWindow }));

function splashWindow() {
  let loadedUrl = "";
  return {
    isDestroyed: () => false,
    loadURL: vi.fn(async (url: string) => { loadedUrl = url; }),
    webContents: {
      getURL: () => loadedUrl,
      executeJavaScript: vi.fn(async (_script: string) => undefined),
    },
  };
}

async function splashHtml(locale: Locale): Promise<string> {
  const win = splashWindow();
  await loadBootstrapSplash(win as unknown as MainWindow, locale);
  const url = win.webContents.getURL();
  return decodeURIComponent(url.slice(url.indexOf(",") + 1));
}

describe("bootstrap splash status messages", () => {
  it.each(["en", "ko"] as const)("renders the %s catalog in the splash document", async (locale) => {
    const html = await splashHtml(locale);
    const source = readFileSync(SOURCE, "utf-8");
    const keys = [...source.matchAll(/"be_main\.(?:bootstrapStatus\w+|splashVersionLabel)"/g)].map(([key]) => key.slice(1, -1));
    expect(keys.length).toBeGreaterThan(0);
    expect(html).toContain(`<html lang="${locale}">`);
    expect(html).not.toMatch(/be_main\.[A-Za-z]/);
    for (const key of keys) {
      expect(html, key).toContain(translate(locale, key));
    }
  });
});

describe("bootstrap splash motion", () => {
  it("moves only with the shared tokens, loops only its working dots, and stands still under reduced motion", async () => {
    const html = await splashHtml("en");
    const { MOTION_EASE, MOTION_MS } = await import("../../ui/renderer/theme/design-tokens.js");
    const style = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
    // No expressive motion: the logo does not breathe and the dots do not bounce.
    expect(style).not.toMatch(/breathing|bounce|translateY/);
    const reducedAt = style.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(reducedAt).toBeGreaterThan(0);
    const [motion, reduced] = [style.slice(0, reducedAt), style.slice(reducedAt)];
    const loops = [...motion.matchAll(/animation:([^;}]*\binfinite\b[^;}]*)/g)].map(([, loop = ""]) => loop.trim());
    expect(loops).toEqual([`ave-splash-pulse ${MOTION_MS.loop}ms ${MOTION_EASE.standard} infinite`]);
    expect(motion).toContain(`ave-splash-enter ${MOTION_MS.base}ms ${MOTION_EASE.enter} both`);
    // Every timing in the motion rules is a token value, not a literal of its own.
    const tokenMs = new Set(Object.values(MOTION_MS).map((ms) => `${ms}ms`).concat([`${MOTION_MS.loop / 6}ms`, `${MOTION_MS.loop / 3}ms`]));
    for (const [literal] of motion.matchAll(/\b\d+(?:\.\d+)?m?s\b/g)) expect(tokenMs, literal).toContain(literal);
    expect(reduced).toMatch(/\.wrap\{animation:none/);
    expect(reduced).toMatch(/\.dot\{animation:none/);
  });
});

describe("bootstrap splash on glass", () => {
  it("drops the logo filter and puts muted version text directly on glass with a glyph shadow", async () => {
    const html = await splashHtml("en");
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const style = parsed.querySelector("style");
    const logo = parsed.querySelector(".logo");
    assert(style && logo);
    const root = document.documentElement;
    document.head.append(style);
    document.body.append(logo);
    try {
      for (const shell of ["light", "dark"]) {
        root.setAttribute("data-shell", shell);
        expect(getComputedStyle(logo).filter, shell).toContain("drop-shadow(");
        root.setAttribute("data-glass", "");
        expect(getComputedStyle(logo).filter, shell).toBe("none");
        root.removeAttribute("data-glass");
      }
    } finally {
      root.removeAttribute("data-glass");
      root.removeAttribute("data-shell");
      style.remove();
      logo.remove();
    }
    expect(html).not.toMatch(/\.version[^{}]*\{[^}]*(?:background:|border-radius:|padding:)/);
    expect(html).toMatch(/html\[data-glass\] \.version\{\s*color:hsl\(var\(--muted-foreground\)\);opacity:1;\s*text-shadow:1px 0 hsl\(var\(--background\)\)/);
  });

  it("keeps its text at 4.5:1 and its brand marks at 3:1 on the glass panel over the whole material range, in every scheme", async () => {
    const { SPLASH_BRAND, SPLASH_GLASS_TINT_FLOOR } = await import("../../shared/bootstrap-splash-palette.js");
    const { SCHEMES } = await import("../../ui/renderer/theme/schemes/index.js");
    const { contrastRatio, resolveTheme } = await import("../../ui/renderer/theme/resolve-theme.js");
    const rgb = (triple: string) => {
      const [h, s, l] = triple.split(" ").map(Number.parseFloat) as [number, number, number];
      const a = s / 100 * Math.min(l / 100, 1 - l / 100);
      return [0, 8, 4].map((n) => {
        const k = (n + h / 30) % 12;
        return 255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
      });
    };
    const hex = (channels: number[]) => `#${channels.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;
    expect(SCHEMES).toHaveLength(12);
    for (const scheme of SCHEMES) {
      const theme = resolveTheme(scheme);
      const surface = rgb(theme.surfaces.surface);
      const foreground = hex(rgb(theme.tokens.foreground));
      // The one-pixel shadow supplies the theme background right against the glyph edges.
      expect(contrastRatio(hex(rgb(theme.tokens["muted-foreground"])), hex(rgb(theme.tokens.background))), scheme.id).toBeGreaterThanOrEqual(4.5);
      const brand = SPLASH_BRAND[scheme.shell];
      // The material model the app's glass rules are measured on: neutral greys, dark 0–140 and light 168–255.
      const [low, high] = scheme.shell === "dark" ? [0, 140] : [168, 255];
      // The panel's cover is the user's tint raised to the floor, so every cover from the floor to opaque occurs.
      for (let cover = SPLASH_GLASS_TINT_FLOOR; cover <= 1.0001; cover += 0.01) {
        for (let grey = low; grey <= high; grey++) {
          const ground = hex(surface.map((c) => c * Math.min(cover, 1) + grey * (1 - Math.min(cover, 1))));
          const at = `${scheme.id} ${Math.round(cover * 100)}% over grey ${grey}`;
          expect(contrastRatio(foreground, ground), `${at}: status text`).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(brand, ground), `${at}: wordmark and dots`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });
});

describe("updateSplashStatus", () => {
  it("stays silent on a window with no splash", () => {
    const win = splashWindow();
    getMainWindow.mockReturnValue(win);
    updateSplashStatus("be_main.splashCheckingCerts");
    expect(win.webContents.executeJavaScript).not.toHaveBeenCalled();
  });

  it("updates the loaded splash in its own language and stops after navigation", async () => {
    const win = splashWindow();
    getMainWindow.mockReturnValue(win);
    await loadBootstrapSplash(win as unknown as MainWindow, "ko");
    updateSplashStatus("be_main.splashCheckingCerts");
    const { executeJavaScript } = win.webContents;
    expect(executeJavaScript).toHaveBeenCalledTimes(1);
    expect(executeJavaScript.mock.calls[0]![0]).toContain(JSON.stringify(translate("ko", "be_main.splashCheckingCerts")));
    await win.loadURL("file:///index.html");
    updateSplashStatus("be_main.splashOpeningWorkspace");
    expect(executeJavaScript).toHaveBeenCalledTimes(1);
  });
});
