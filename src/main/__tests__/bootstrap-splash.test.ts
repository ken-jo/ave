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
  it("drops the logo filter and puts the version text directly on glass in the foreground ink, with no outline", async () => {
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
    expect(html).toMatch(/html\[data-glass\] \.version\{color:hsl\(var\(--foreground\)\);opacity:1;text-shadow:none\}/);
    expect(html).not.toMatch(/\.version[^{}]*\{[^}]*text-shadow:(?!none)/);
  });

  it("paints the glass tint across the whole window once, on the root, with no card under the logo and status", async () => {
    const html = await splashHtml("en");
    const style = html.slice(html.indexOf("<style>") + "<style>".length, html.indexOf("</style>"));
    // The full-window surface: the app's glass tint (scheme surface at the user's alpha), raised to the floor that
    // applyAppearance writes from the palette constant (theme-provider.test.tsx), not a literal of its own.
    expect(style).toContain("html[data-glass]{background:hsl(var(--surface) / max(var(--glass-tint-alpha), var(--glass-tint-floor)))}");
    // Reduced transparency keeps an opaque full-window ground, still on the root.
    const reduced = style.slice(style.indexOf("@media (prefers-reduced-transparency: reduce)"));
    expect(reduced).toMatch(/^@media \(prefers-reduced-transparency: reduce\)\{\s*html\[data-glass\]\{background:hsl\(var\(--background\)\)\}\s*\}/);
    // No card anywhere: the panel carries no surface of its own, in any mode.
    expect(style).not.toMatch(/\.panel[^{}]*\{[^}]*(?:background|border|box-shadow|padding)/);
    // On glass, every element below the root stays clear, so the tint is not stacked a second time.
    const rules = style.replace(/\/\*[\s\S]*?\*\//g, "");
    const glassBackgrounds = [...rules.matchAll(/([^{}]*data-glass[^{}]*)\{([^}]*background[^}]*)\}/g)]
      .map(([, selector = "", body = ""]) => ({ selector: selector.trim(), body: body.trim() }));
    expect(glassBackgrounds.map(({ selector }) => selector)).toEqual(
      expect.arrayContaining(["html[data-glass]", "html[data-glass] body,html[data-glass] .wrap"]),
    );
    for (const { selector, body } of glassBackgrounds) {
      if (selector === "html[data-glass]") continue;
      expect(body, selector).toBe("background:transparent");
    }

    const parsed = new DOMParser().parseFromString(html, "text/html");
    const wrap = parsed.querySelector(".wrap");
    const styleEl = parsed.querySelector("style");
    assert(wrap && styleEl);
    const root = document.documentElement;
    document.head.append(styleEl);
    document.body.append(wrap);
    try {
      for (const shell of ["light", "dark"]) {
        root.setAttribute("data-shell", shell);
        root.setAttribute("data-glass", "");
        // The working dots are brand marks, not a surface: they keep their brand fill.
        for (const el of [document.body, wrap, ...wrap.querySelectorAll("*:not(.dot)")]) {
          const { backgroundColor, backgroundImage, borderRadius, boxShadow } = getComputedStyle(el);
          const at = `${shell} ${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""}`;
          expect(["", "transparent", "rgba(0, 0, 0, 0)"], `${at} background`).toContain(backgroundColor);
          expect(["", "none"], `${at} background-image`).toContain(backgroundImage);
          expect(["", "0", "0px"], `${at} radius`).toContain(borderRadius);
          // jsdom reports an unset shadow as "currentcolor none": any shadow would carry a length.
          expect(boxShadow, `${at} shadow`).not.toMatch(/\d(?:px|em|rem)/);
        }
      }
    } finally {
      root.removeAttribute("data-glass");
      root.removeAttribute("data-shell");
      styleEl.remove();
      wrap.remove();
    }
  });

  it("keeps its text at 4.5:1 and its brand marks at 3:1 on the full-window glass surface over the whole material range, in every scheme", async () => {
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
      // The window's cover is the user's tint raised to the floor, so every cover from the floor to opaque occurs.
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

type CascadeRule = { selectors: string[]; media: string[]; declarations: Map<string, string>; order: number };

/** The style rules of a stylesheet whose selector mentions `needle`, with their enclosing @media preludes. */
function cascadeRules(css: string, needle: string): CascadeRule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CascadeRule[] = [];
  const stack: string[] = [];
  let start = 0;
  let order = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "{") {
      stack.push(text.slice(start, index).split(";").pop()!.trim());
      start = index + 1;
    } else if (char === "}") {
      const prelude = stack.pop();
      if (prelude !== undefined && !prelude.startsWith("@")) {
        order++;
        if (prelude.includes(needle)) {
          const declarations = new Map(text.slice(start, index).split(";").filter((entry) => entry.includes(":")).map((entry) => {
            const colon = entry.indexOf(":");
            return [entry.slice(0, colon).trim(), entry.slice(colon + 1).trim()] as const;
          }));
          rules.push({ selectors: prelude.split(",").map((selector) => selector.trim()), media: stack.filter((at) => at.startsWith("@media")), declarations, order });
        }
      }
      start = index + 1;
    }
  }
  return rules;
}

function specificity(selector: string): number {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0;
  const bare = selector.replace(/\[[^\]]*\]/g, "[]");
  const classes = bare.match(/\.[\w-]+|\[\]|:(?!not\()[\w-]+/g)?.length ?? 0;
  const types = bare.replace(/:[\w-]+\(?/g, " ").replace(/[#.][\w-]+/g, " ").match(/(?:^|[\s>+~(])[a-z][\w-]*/g)?.length ?? 0;
  return ids * 10_000 + classes * 100 + types;
}

/** The winning value of the first named property present, by media, selector match, specificity and order. */
function cascade(rules: CascadeRule[], element: Element, properties: string[], media: Record<string, string>): string | undefined {
  const applies = (at: string) => [...at.matchAll(/\(([\w-]+):\s*([\w-]+)\)/g)].every(([, feature = "", value]) => {
    if (!(feature in media)) throw new Error(`No emulated value for ${feature} in ${at}`);
    return media[feature] === value;
  });
  let winner: { rank: number; order: number; value: string } | undefined;
  for (const rule of rules) {
    if (!rule.media.every(applies)) continue;
    const value = properties.map((property) => rule.declarations.get(property)).find((entry) => entry !== undefined);
    if (value === undefined) continue;
    for (const selector of rule.selectors) {
      if (!element.matches(selector)) continue;
      const rank = specificity(selector);
      if (!winner || rank > winner.rank || (rank === winner.rank && rule.order > winner.order)) winner = { rank, order: rule.order, value };
    }
  }
  return winner?.value;
}

describe("splash to app handoff on glass", () => {
  it("paints the app's empty root exactly as the splash paints its window, on every platform, shell and transparency", async () => {
    const html = await splashHtml("en");
    const splash = cascadeRules(html.slice(html.indexOf("<style>") + "<style>".length, html.indexOf("</style>")), "html");
    const app = cascadeRules(readFileSync(resolve(import.meta.dirname, "../../styles.css"), "utf-8"), "#root");
    expect(app.length).toBeGreaterThan(0);
    const page = document.documentElement;
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    try {
      for (const platform of ["darwin", "win32"]) {
        for (const shell of ["light", "dark"] as const) {
          for (const transparency of ["no-preference", "reduce"]) {
            const at = `${platform} ${shell} ${transparency}`;
            const media = {
              "prefers-reduced-transparency": transparency,
              "forced-colors": "none",
              "prefers-color-scheme": shell,
              "prefers-reduced-motion": "no-preference",
            };
            page.setAttribute("data-platform", platform);
            page.setAttribute("data-shell", shell);
            page.setAttribute("data-glass", "");
            root.replaceChildren();
            root.removeAttribute("data-ave-native-branch");
            const splashGround = cascade(splash, page, ["background", "background-color"], media);
            expect(splashGround, at).toBe(transparency === "reduce"
              ? "hsl(var(--background))"
              : "hsl(var(--surface) / max(var(--glass-tint-alpha), var(--glass-tint-floor)))");
            // Empty: the same surface as the splash, in the same document variables, so the handoff has no gap frame.
            expect(cascade(app, root, ["background-color"], media), `${at} empty root`).toBe(splashGround);
            // A live native page below stays uncovered.
            root.setAttribute("data-ave-native-branch", "");
            expect(cascade(app, root, ["background-color"], media), `${at} empty native branch`).toBeUndefined();
            root.removeAttribute("data-ave-native-branch");
            // Mounted: only Windows dark keeps its black wash at the user's alpha; elsewhere the root clears.
            root.append(document.createElement("main"));
            expect(cascade(app, root, ["background-color"], media), `${at} mounted root`).toBe(
              platform === "win32" && shell === "dark" && transparency === "no-preference"
                ? "hsl(var(--glass-wash-ink) / var(--glass-tint-alpha))"
                : undefined,
            );
            expect(cascade(app, root, ["--glass-wash-ink"], media), `${at} mounted wash ink`).toBe(
              platform === "win32" && shell === "dark" && transparency === "no-preference" ? "0 0% 0%" : undefined,
            );
            // Without the material there is nothing to cover.
            page.removeAttribute("data-glass");
            root.replaceChildren();
            expect(cascade(app, root, ["background-color"], media), `${at} empty root without glass`).toBeUndefined();
          }
        }
      }
    } finally {
      root.remove();
      for (const name of ["data-platform", "data-shell", "data-glass"]) page.removeAttribute(name);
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
