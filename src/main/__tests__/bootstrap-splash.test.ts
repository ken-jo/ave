// Missing translation keys render literally without a type error; read source literals so new splash messages are covered.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en } from "../../i18n/messages/en.js";
import { t } from "../../i18n/index.js";

const SOURCE = resolve(import.meta.dirname, "../bootstrap-splash.ts");

function splashKeysFromSource(): string[] {
  const source = readFileSync(SOURCE, "utf-8");
  return [...source.matchAll(/\bt\("([^"]+)"\)/g)].map((m) => m[1]!);
}

describe("bootstrap splash status messages", () => {
  it("resolves every t() key the splash module names", () => {
    const keys = splashKeysFromSource();
    expect(keys.length).toBeGreaterThan(0);
    const catalog = en as Record<string, string>;
    for (const key of keys) {
      expect(catalog[key], `missing i18n key ${key}`).toBeTypeOf("string");
    }
  });

  it("serves markup carrying translated status lines, not raw keys", async () => {
    const { BOOTSTRAP_SPLASH } = await import("../bootstrap-splash.js");
    const keys = splashKeysFromSource();
    expect(keys.length).toBeGreaterThan(0);
    // The <p id="status"> seed, the JSON-encoded idle-cycle array and the version-panel aria-label are all interpolated into BOOTSTRAP_SPLASH, so a key that
    // failed to resolve would reach the served HTML verbatim.
    expect(BOOTSTRAP_SPLASH).not.toMatch(/be_main\.[A-Za-z]/);
    // Derived from the module source rather than re-listed, so renaming a key (module + all catalogs) or adding a message needs no edit here.
    for (const key of keys) {
      expect(
        BOOTSTRAP_SPLASH,
        `splash markup is missing the translation of ${key}`,
      ).toContain(t(key));
    }
  });
});

describe("bootstrap splash motion", () => {
  it("moves only with the shared tokens, loops only its working dots, and stands still under reduced motion", async () => {
    const { BOOTSTRAP_SPLASH } = await import("../bootstrap-splash.js");
    const { MOTION_EASE, MOTION_MS } = await import("../../ui/renderer/theme/design-tokens.js");
    const style = BOOTSTRAP_SPLASH.slice(BOOTSTRAP_SPLASH.indexOf("<style>"), BOOTSTRAP_SPLASH.indexOf("</style>"));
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
      const brand = SPLASH_BRAND[scheme.shell];
      // The material model the app's glass rules are measured on: neutral greys, dark 0–140 and light 168–255.
      const [low, high] = scheme.shell === "dark" ? [0, 140] : [168, 255];
      // The panel's cover is the user's tint raised to the floor, so every cover from the floor to opaque occurs.
      for (let cover = SPLASH_GLASS_TINT_FLOOR; cover <= 1.0001; cover += 0.01) {
        for (let grey = low; grey <= high; grey++) {
          const ground = hex(surface.map((c) => c * Math.min(cover, 1) + grey * (1 - Math.min(cover, 1))));
          const at = `${scheme.id} ${Math.round(cover * 100)}% over grey ${grey}`;
          expect(contrastRatio(foreground, ground), `${at}: status and version text`).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(brand, ground), `${at}: wordmark and dots`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });
});

// `vi.mock` is hoisted above every const in this file, so the spy has to be created by `vi.hoisted` to exist when the factory runs.
const { executeJavaScript } = vi.hoisted(() => ({
  executeJavaScript: vi.fn((_script: string) => Promise.resolve(undefined)),
}));
vi.mock("../app-state.js", () => ({
  getMainWindow: () => ({ isDestroyed: () => false, webContents: { executeJavaScript } }),
}));

describe("updateSplashStatus", () => {
  beforeEach(() => {
    vi.resetModules();
    executeJavaScript.mockClear();
  });

  it("stays silent when no splash was ever shown", async () => {
    // A headless run, or any window created with `showBootstrapSplash: false`, has no status line — evaluating script in that renderer is pure waste.
    const { updateSplashStatus } = await import("../bootstrap-splash.js");
    updateSplashStatus("checking certs");
    expect(executeJavaScript).not.toHaveBeenCalled();
  });

  it("drives the status line once the splash has been marked shown", async () => {
    const { markBootstrapSplashShown, updateSplashStatus } = await import(
      "../bootstrap-splash.js"
    );
    markBootstrapSplashShown();
    updateSplashStatus("checking certs");
    expect(executeJavaScript).toHaveBeenCalledTimes(1);
    expect(executeJavaScript.mock.calls[0]![0]).toContain('"checking certs"');
  });
});
