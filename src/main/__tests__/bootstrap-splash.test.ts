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

describe("bootstrap splash ground", () => {
  it("leaves the window material clear at the edge under glass, as the app does, and keeps an opaque ground otherwise", async () => {
    const { BOOTSTRAP_SPLASH } = await import("../bootstrap-splash.js");
    const style = BOOTSTRAP_SPLASH.slice(BOOTSTRAP_SPLASH.indexOf("<style>"), BOOTSTRAP_SPLASH.indexOf("</style>"));
    const rule = (selector: string) => {
      const at = style.indexOf(`${selector}{`);
      expect(at, `missing rule ${selector}`).toBeGreaterThanOrEqual(0);
      return { at, body: style.slice(at + selector.length + 1, style.indexOf("}", at)) };
    };
    // Saved appearance without material: the scheme background, the ground main gives such a window.
    const shell = rule("html[data-shell],html[data-shell] body,html[data-shell] .wrap");
    expect(shell.body).toContain("background:hsl(var(--background))");
    // Glass: clear to the window material, as the app's own ground is, so no opaque rectangle stops at the window edge.
    const glass = rule("html[data-glass],html[data-glass] body,html[data-glass] .wrap");
    expect(glass.body).toBe("background:transparent");
    expect(glass.at).toBeGreaterThan(shell.at);
    // Quiet lines read on the bare material with the full foreground.
    expect(rule("html[data-glass] .status,html[data-glass] .version").body).toBe("color:hsl(var(--foreground))");
    // Reduced transparency: the window paints no material, so the splash keeps its opaque ground.
    const reducedAt = style.indexOf("@media (prefers-reduced-transparency: reduce)");
    expect(reducedAt).toBeGreaterThan(glass.at);
    expect(style.slice(reducedAt)).toMatch(/^@media \(prefers-reduced-transparency: reduce\)\{\s*html\[data-glass\],html\[data-glass\] body,html\[data-glass\] \.wrap\{background:hsl\(var\(--background\)\)\}/);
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
