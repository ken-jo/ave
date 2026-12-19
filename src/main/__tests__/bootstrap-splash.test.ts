// @vitest-environment jsdom
import { assert, describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadAllLocaleMessages, translate, type Locale } from "../../i18n/index.js";
import { BOOT_SPLASH_ATTRIBUTE, renderIndexBootSplash, SPLASH_HANDOFF_STATUS_KEY, splashPanelCss, withIndexBootSplash } from "../bootstrap-splash-markup.js";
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
    // The shared panel and this document each close with a reduced-motion block; everything else is the motion.
    const reducedBlock = /@media \(prefers-reduced-motion: reduce\)\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g;
    const reducedBlocks = style.match(reducedBlock) ?? [];
    expect(reducedBlocks).toHaveLength(2);
    const [motion, reduced] = [style.replace(reducedBlock, ""), reducedBlocks.join("\n")];
    const loops = [...motion.matchAll(/animation:([^;}]*\binfinite\b[^;}]*)/g)].map(([, loop = ""]) => loop.trim());
    expect(loops).toEqual([`ave-splash-pulse ${MOTION_MS.loop}ms ${MOTION_EASE.standard} infinite`]);
    expect(motion).toContain(`ave-splash-enter ${MOTION_MS.base}ms ${MOTION_EASE.enter} both`);
    // Every timing in the motion rules is a token value, not a literal of its own.
    const tokenMs = new Set(Object.values(MOTION_MS).map((ms) => `${ms}ms`).concat([`${MOTION_MS.loop / 6}ms`, `${MOTION_MS.loop / 3}ms`]));
    for (const [literal] of motion.matchAll(/\b\d+(?:\.\d+)?m?s\b/g)) expect(tokenMs, literal).toContain(literal);
    expect(reduced).toMatch(/\.wrap\{animation:none/);
    expect(reduced).toMatch(/\.ave-splash-dot\{animation:none/);
  });
});

describe("bootstrap splash on glass", () => {
  it("drops the logo filter and puts the version text directly on glass in the foreground ink, with no outline", async () => {
    const html = await splashHtml("en");
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const style = parsed.querySelector("style");
    const logo = parsed.querySelector(".ave-splash-logo");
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

  it("leaves the whole window bare on glass, with no tint, card or plate under the logo and status", async () => {
    const html = await splashHtml("en");
    const style = html.slice(html.indexOf("<style>") + "<style>".length, html.indexOf("</style>"));
    // The material shows edge to edge: the root, body and .wrap are all clear on glass.
    expect(style).toContain("html[data-glass],html[data-glass] body,html[data-glass] .wrap{background:transparent}");
    // Reduced transparency keeps an opaque full-window ground, on the root alone.
    const reducedAt = style.indexOf("@media (prefers-reduced-transparency: reduce)");
    const reduced = style.slice(reducedAt);
    expect(reduced).toMatch(/^@media \(prefers-reduced-transparency: reduce\)\{\s*html\[data-glass\]\{background:hsl\(var\(--background\)\)\}\s*\}/);
    // No card anywhere: the panel carries no surface of its own, in any mode.
    expect(style).not.toMatch(/\.ave-splash-panel[^{}]*\{[^}]*(?:background|border|box-shadow|padding)/);
    // Outside reduced transparency, every glass rule that names a background clears it, and none tints the window.
    const rules = style.slice(0, reducedAt).replace(/\/\*[\s\S]*?\*\//g, "");
    const glassBackgrounds = [...rules.matchAll(/([^{}]*data-glass[^{}]*)\{([^}]*background[^}]*)\}/g)]
      .map(([, selector = "", body = ""]) => ({ selector: selector.trim(), body: body.trim() }));
    expect(glassBackgrounds.map(({ selector }) => selector)).toEqual(["html[data-glass],html[data-glass] body,html[data-glass] .wrap"]);
    for (const { selector, body } of glassBackgrounds) expect(body, selector).toBe("background:transparent");
    expect(style).not.toMatch(/--glass-tint-alpha|--surface/);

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
        for (const el of [document.body, wrap, ...wrap.querySelectorAll("*:not(.ave-splash-dot)")]) {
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

  it("keeps its secondary text at 3:1 on the bare material over the whole material range, and its brand marks at 3:1 on the opaque ground, in every scheme", async () => {
    const { SPLASH_BRAND } = await import("../../shared/bootstrap-splash-palette.js");
    const { SCHEMES } = await import("../../ui/renderer/theme/schemes/index.js");
    const { DARK_SCHEME_IDS, LIGHT_SCHEME_IDS } = await import("../../shared/appearance-settings.js");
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
    // Every offered scheme is checked, whatever the catalog holds.
    expect(SCHEMES.map((scheme) => scheme.id).sort()).toEqual([...DARK_SCHEME_IDS, ...LIGHT_SCHEME_IDS].sort());
    for (const scheme of SCHEMES) {
      const theme = resolveTheme(scheme);
      const foreground = hex(rgb(theme.tokens.foreground));
      const brand = SPLASH_BRAND[scheme.shell];
      // Without the material, and under reduced transparency, the window is the scheme's opaque background.
      expect(contrastRatio(brand, hex(rgb(theme.tokens.background))), `${scheme.id} opaque ground: wordmark and dots`).toBeGreaterThanOrEqual(3);
      // The material model the app's glass rules are measured on: neutral greys, dark 0–140 and light 168–255. Nothing
      // covers it on glass, so the status and version lines stand on the grey itself.
      const [low, high] = scheme.shell === "dark" ? [0, 140] : [168, 255];
      for (let grey = low; grey <= high; grey++) {
        const ground = hex([grey, grey, grey]);
        const at = `${scheme.id} over grey ${grey}`;
        // The wordmark is a logotype (WCAG 1.4.3 exempts it) and the dots repeat what the status line says, so on the
        // bare material only the text is held to a ratio.
        expect(contrastRatio(foreground, ground), `${at}: status and version text`).toBeGreaterThanOrEqual(3);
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
  it("leaves the app's empty root exactly as the splash leaves its window, on every platform, shell and transparency", async () => {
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
            expect(splashGround, at).toBe(transparency === "reduce" ? "hsl(var(--background))" : "transparent");
            // Empty: the same ground as the splash, in the same document variables, so the handoff shows no change of
            // ground. An element no rule paints keeps the initial background, transparent.
            expect(cascade(app, root, ["background-color"], media) ?? "transparent", `${at} empty root`).toBe(splashGround);
            // Holding index.html's static splash: the same ground again, and no Windows dark wash under the wordmark.
            const staticSplash = document.createElement("div");
            staticSplash.setAttribute("data-ave-boot-splash", "");
            root.append(staticSplash);
            expect(cascade(app, root, ["background-color"], media) ?? "transparent", `${at} root with the static splash`).toBe(splashGround);
            expect(cascade(app, root, ["--glass-wash-ink"], media), `${at} static splash wash ink`).toBeUndefined();
            root.replaceChildren();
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

describe("index.html's static splash", () => {
  const INDEX = resolve(import.meta.dirname, "../../index.html");
  const indexDocument = () => new DOMParser().parseFromString(readFileSync(INDEX, "utf-8"), "text/html");

  it("is the generator's current output, inside #root and nothing else there", async () => {
    const index = readFileSync(INDEX, "utf-8");
    expect(withIndexBootSplash(index, await renderIndexBootSplash())).toBe(index);
    const root = indexDocument().getElementById("root");
    assert(root);
    expect([...root.children].map((child) => child.hasAttribute(BOOT_SPLASH_ATTRIBUTE))).toEqual([true]);
    expect(root.querySelector(".ave-splash-name")?.textContent).toBe("Ave");
    expect(root.querySelector(".ave-splash-logo")).not.toBeNull();
  });

  it("repeats the data: splash's panel from the same generator, with the status main sets last", async () => {
    const data = new DOMParser().parseFromString(await splashHtml("en"), "text/html");
    const root = indexDocument().getElementById("root");
    const [dataPanel, staticPanel] = [data.querySelector(".ave-splash-panel"), root?.querySelector(".ave-splash-panel")];
    assert(dataPanel && staticPanel);
    // Same elements, classes and logo; only the status line's content differs.
    const shape = (panel: Element) => [...panel.querySelectorAll("*")].filter((el) => !el.closest(".ave-splash-status > *"))
      .map((el) => `${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""}${el.getAttribute("d") ?? ""}`);
    expect(shape(staticPanel)).toEqual(shape(dataPanel));
    // Both documents carry the same panel rules from one source.
    expect(await splashHtml("en")).toContain(splashPanelCss());
    expect(root?.querySelector("style")?.textContent).toContain(splashPanelCss());
    // main.ts pushes the handoff status last, and the data: splash shows it; the static copy continues the same line.
    const mainSource = readFileSync(resolve(import.meta.dirname, "../../main.ts"), "utf-8");
    const pushes = [...mainSource.matchAll(/updateSplashStatus\(([^)]*)\)/g)].map(([, key]) => key);
    expect(pushes.at(-1)).toBe("SPLASH_HANDOFF_STATUS_KEY");
    await loadAllLocaleMessages();
    for (const locale of ["en", "ko"] as const) {
      expect(root?.querySelector(`.ave-splash-status > [lang="${locale}"]`)?.textContent, locale).toBe(translate(locale, SPLASH_HANDOFF_STATUS_KEY));
    }
  });

  it("shows only the status line of html[lang], from CSS alone", () => {
    const parsed = indexDocument();
    const stage = parsed.querySelector(`[${BOOT_SPLASH_ATTRIBUTE}]`);
    assert(stage);
    // No script inside the generated region: the first frame is already in the saved language.
    expect(stage.querySelector("script")).toBeNull();
    const html = document.documentElement;
    const previous = html.lang;
    const adopted = document.importNode(stage, true);
    document.body.append(adopted);
    try {
      for (const locale of ["en", "ko", "fr"]) {
        html.lang = locale;
        const shown = [...adopted.querySelectorAll(".ave-splash-status > [lang]")].filter((line) => getComputedStyle(line).display !== "none")
          .map((line) => line.getAttribute("lang"));
        expect(shown, locale).toEqual(locale === "fr" ? [] : [locale]);
      }
    } finally {
      html.lang = previous;
      adopted.remove();
    }
  });

  it("keeps the data: splash's ground under the wordmark at the switch, with and without the material", async () => {
    const html = await splashHtml("en");
    const splash = cascadeRules(html.slice(html.indexOf("<style>") + "<style>".length, html.indexOf("</style>")), "");
    const staticStyle = indexDocument().querySelector(`[${BOOT_SPLASH_ATTRIBUTE}] style`)?.textContent ?? "";
    const app = [...cascadeRules(readFileSync(resolve(import.meta.dirname, "../../styles.css"), "utf-8"), "#root"), ...cascadeRules(staticStyle, "")];
    const page = document.documentElement;
    const root = document.createElement("div");
    root.id = "root";
    const stage = document.createElement("div");
    stage.className = "ave-splash-stage";
    stage.setAttribute(BOOT_SPLASH_ATTRIBUTE, "");
    root.append(stage);
    document.body.append(root);
    try {
      for (const glass of [true, false]) {
        for (const shell of ["light", "dark"] as const) {
          for (const transparency of ["no-preference", "reduce"]) {
            const at = `${glass ? "glass" : "no material"} ${shell} ${transparency}`;
            const media = { "prefers-reduced-transparency": transparency, "forced-colors": "none", "prefers-color-scheme": shell, "prefers-reduced-motion": "no-preference" };
            page.setAttribute("data-platform", "darwin");
            page.setAttribute("data-shell", shell);
            if (glass) page.setAttribute("data-glass", ""); else page.removeAttribute("data-glass");
            // The data: splash: the root's ground under its transparent wrap, or the wrap's own ground without glass.
            const splashGround = glass ? cascade(splash, page, ["background"], media) : cascade(splash, stage.ownerDocument.body, ["background"], media);
            // The app document: whichever of #root and the stage paints, the stage on top.
            const staticGround = cascade(app, stage, ["background", "background-color"], media) ?? cascade(app, root, ["background-color"], media) ?? "transparent";
            expect(staticGround, at).toBe(splashGround);
          }
        }
      }
    } finally {
      root.remove();
      for (const name of ["data-platform", "data-shell", "data-glass"]) page.removeAttribute(name);
    }
  });

  it("stands on the bare material with no surface of its own, and never fades in", () => {
    const stage = indexDocument().querySelector(`[${BOOT_SPLASH_ATTRIBUTE}]`);
    const style = stage?.querySelector("style")?.textContent ?? "";
    expect(style.length).toBeGreaterThan(0);
    // No background, border, shadow or radius on anything but the dots, which are brand marks; no entrance animation.
    const rules = [...style.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .map(([, selector = "", body = ""]) => ({ selector: selector.trim(), body }));
    expect(rules.length).toBeGreaterThan(5);
    // The one ground it declares is for a window without the material (checked against the data: splash below).
    const grounds = rules.filter(({ selector }) => selector.startsWith("html:not([data-glass])"));
    expect(grounds.map(({ selector, body }) => `${selector}{${body.trim()}}`)).toEqual(["html:not([data-glass]) .ave-splash-stage{background:hsl(var(--background))}"]);
    for (const { selector, body } of rules.filter(({ selector }) => !/\.ave-splash-dot\b|^\d|^from|^to|^html:not\(\[data-glass\]\)/.test(selector))) {
      expect(body, selector).not.toMatch(/background|(?<![\w-])border(?:-[a-z]+)?:|box-shadow|text-shadow/);
    }
    expect(style).not.toMatch(/ave-splash-enter|opacity:0\b/);
    expect(style).not.toMatch(/--glass-tint-alpha|--surface|gradient/);
    assert(stage);
    const root = document.documentElement;
    const adopted = document.importNode(stage, true);
    document.body.append(adopted);
    try {
      for (const shell of ["light", "dark"]) {
        root.setAttribute("data-shell", shell);
        root.setAttribute("data-glass", "");
        for (const el of [adopted, ...adopted.querySelectorAll("*:not(.ave-splash-dot):not(style)")]) {
          const { backgroundColor, backgroundImage, boxShadow, opacity } = getComputedStyle(el);
          const at = `${shell} ${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""}`;
          expect(["", "transparent", "rgba(0, 0, 0, 0)"], `${at} background`).toContain(backgroundColor);
          expect(["", "none"], `${at} background-image`).toContain(backgroundImage);
          expect(boxShadow, `${at} shadow`).not.toMatch(/\d(?:px|em|rem)/);
          expect(["", "1"], `${at} opacity`).toContain(opacity);
        }
        const logo = adopted.querySelector(".ave-splash-logo");
        assert(logo);
        expect(getComputedStyle(logo).filter, shell).toBe("none");
      }
    } finally {
      root.removeAttribute("data-glass");
      root.removeAttribute("data-shell");
      adopted.remove();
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

  it("shows the existing helper restart instruction in the startup window", async () => {
    const win = splashWindow();
    getMainWindow.mockReturnValue(win);
    await loadBootstrapSplash(win as unknown as MainWindow, "en");
    updateSplashStatus("shellExecution.homePrivacyHelperUnavailable");
    expect(win.webContents.executeJavaScript).toHaveBeenCalledWith(
      expect.stringContaining(JSON.stringify(translate("en", "shellExecution.homePrivacyHelperUnavailable"))),
    );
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
