import { describe, it, expect } from "vitest";
import { SCHEMES, requireScheme } from "../schemes/index.js";
import {
  apartFrom, applyAppearance, CHART_MIN_DISTANCE, MARK_MIN_DISTANCE, contrastRatio, cvdDistance, glassRowStrength, oklabDistance, resolveTheme, resolveAppearanceScheme,
  SIGNAL_MIN_CVD_DISTANCE, SIGNAL_MIN_DISTANCE, SIGNAL_SOURCE,
  statusDistance,
} from "../resolve-theme.js";
import { hexToOklch } from "../oklch.js";
import { STATIC_DESIGN_TOKENS } from "../design-tokens.js";
import { schemeToHostTokens } from "../host-theme-tokens.js";
import { DARK_SCHEME_IDS, LIGHT_SCHEME_IDS, DEFAULT_APPEARANCE, DEFAULT_GLASS_TINT } from "../../../../shared/appearance-settings.js";
import { FONT_SIZE_SCALE_DEFAULT } from "../../../../shared/appearance-font.js";
import { THEME_SURFACE_NAMES, THEME_TOKEN_NAMES } from "../../../../shared/theme-tokens.js";
import { readRepoFile } from "../../../../__tests__/test-helpers.js";

function rgbHex(triple: string): string {
  const [h, s, l] = triple.split(" ").map(Number.parseFloat) as [number, number, number];
  const a = s / 100 * Math.min(l / 100, 1 - l / 100);
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, "0");
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

type RoleName = (typeof THEME_TOKEN_NAMES)[number] | (typeof THEME_SURFACE_NAMES)[number];
/**
 * Every derived role, classified once. A new token without a row fails the matrix test below, so it cannot ship
 * without a declared contrast floor.
 * - ground: a surface something is drawn on.
 * - text: body-size text on every text ground, 4.5:1.
 * - graphic: non-text marks a user must see (focus rings, control lines, chart marks), 3:1 on every text ground.
 * - ink: text drawn on one specific fill, 4.5:1 on that fill.
 * - decorative: hairlines and fills that only need to differ from their ground.
 */
const ROLE_CLASS = {
  background: "ground", card: "ground", popover: "ground", muted: "ground", secondary: "ground", accent: "ground",
  "message-user-bg": "ground", "input-bar-bg": "ground", "code-bg": "ground",
  "surface-sunken": "ground", surface: "ground", "surface-raised": "ground", "surface-overlay": "ground",
  // Depth grounds (docs/DESIGN.md, Depth): every one is in the solver's surface set, so all text clears it.
  canvas: "ground", "surface-main": "ground", sink: "ground", "sink-soft": "ground", "raise-top": "ground", "raise-bottom": "ground",
  // A button held on the window ground (the title band) is drawn on this.
  "canvas-sink": "ground",
  "selection-plate": "ground",
  foreground: "text", "card-foreground": "text", "popover-foreground": "text", "muted-foreground": "text",
  "message-user-fg": "text", "code-fg": "text", "link-fg": "text", "secondary-foreground": "text", "accent-foreground": "text",
  destructive: "text", warning: "text", success: "text", info: "text", emphasis: "text",
  "action-view": "text", "action-branch": "text", "action-compact": "text",
  "file-add-fg": "text", "file-delete-fg": "text", "file-modify-fg": "text", "file-session-fg": "text", "file-reference-fg": "text",
  "ui-line": "graphic", ring: "graphic", "focus-ring": "graphic",
  // The signal dot and halo are graphics; the signal also labels text, so it is solved to 4.5 (asserted below).
  signal: "graphic",
  "chart-1": "graphic", "chart-2": "graphic", "chart-3": "graphic", "chart-4": "graphic", "chart-5": "graphic",
  primary: "ink", "primary-foreground": "ink", "destructive-foreground": "ink", "warning-foreground": "ink",
  "success-foreground": "ink", "info-foreground": "ink", "selection-bg": "ink", "selection-fg": "ink",
  "kbd-bg": "ink", "file-add-bg": "ink", "file-delete-bg": "ink", "file-modify-bg": "ink", "file-session-bg": "ink",
  "file-reference-bg": "ink", "file-selection-bg": "ink",
  // The command gradient top and the signal badge carry their own ink; the signal pill is a wash like the file badges.
  "primary-top": "ink", "signal-fill": "ink", "signal-foreground": "ink", "signal-wash": "ink",
  // Meaning marks are graphics on every ground; the tints carry ink and muted text (docs/DESIGN.md, Meaning colours).
  "destructive-fill": "graphic", "warning-fill": "graphic", "success-fill": "graphic", "info-fill": "graphic",
  "destructive-wash": "ink", "warning-wash": "ink", "success-wash": "ink", "info-wash": "ink",
  border: "decorative", input: "decorative", "kbd-border": "decorative", "code-border": "decorative", divider: "decorative",
  "border-subtle": "decorative", "border-strong": "decorative",
  overlay: "decorative",
  // The one shadow ink and the bevel highlight are drawn only at low alpha inside the depth recipes.
  "shadow-ink": "decorative", "depth-lip": "decorative",
} as const satisfies Record<RoleName, "ground" | "text" | "graphic" | "ink" | "decorative">;
const ROLE_FLOOR = { text: 4.5, graphic: 3 } as const;
/** Text on one specific fill: [ink, fill]. */
const INK_PAIRS = [
  ["primary-foreground", "primary"], ["destructive-foreground", "destructive"], ["warning-foreground", "warning"],
  ["success-foreground", "success"], ["info-foreground", "info"],
  ["foreground", "kbd-bg"], ["muted-foreground", "kbd-bg"], ["foreground", "file-selection-bg"],
  ["file-add-fg", "file-add-bg"], ["file-delete-fg", "file-delete-bg"], ["file-modify-fg", "file-modify-bg"],
  ["file-session-fg", "file-session-bg"], ["file-reference-fg", "file-reference-bg"],
  ["primary-foreground", "primary-top"], ["signal-foreground", "signal-fill"], ["foreground", "signal-wash"],
  ["muted-foreground", "sink"],
  ["foreground", "destructive-wash"], ["muted-foreground", "destructive-wash"], ["foreground", "warning-wash"], ["muted-foreground", "warning-wash"],
  ["foreground", "success-wash"], ["muted-foreground", "success-wash"], ["foreground", "info-wash"], ["muted-foreground", "info-wash"],
] as const satisfies readonly (readonly [RoleName, RoleName])[];
/** Decorative pairs that must still be told apart from their ground. */
const DECORATIVE_PAIRS = [
  ["border", "background"], ["input", "background"], ["kbd-border", "kbd-bg"], ["code-border", "code-bg"],
  ["border-subtle", "background"], ["border-strong", "background"],
] as const satisfies readonly (readonly [RoleName, RoleName])[];
/** The scrollbar thumb's alpha over the foreground, read from the one rule that draws it, and the floor it is held to. */
const SCROLLBAR_THUMB_ALPHA = (() => {
  const match = /\*\s*\{\s*scrollbar-color:\s*hsl\(var\(--foreground\) \/ ([0-9.]+)\) transparent;\s*\}/.exec(readRepoFile("src/styles.css"));
  if (!match) throw new Error("styles.css must draw scrollbars with `scrollbar-color: hsl(var(--foreground) / <alpha>) transparent`");
  return Number(match[1]);
})();
const SCROLLBAR_THUMB_FLOOR = 1.6;
/** The alpha `::selection` draws selection-bg at: the rule must take it from the token the solver uses. */
const SELECTION_WASH_ALPHA = (() => {
  const token = /::selection\s*\{\s*background-color: hsl\(var\(--selection-bg\) \/ var\((--[a-z-]+)\)\);/.exec(readRepoFile("src/styles.css"))?.[1];
  const alpha = Number(STATIC_DESIGN_TOKENS[token as keyof typeof STATIC_DESIGN_TOKENS]);
  if (!(alpha > 0 && alpha <= 1)) throw new Error("styles.css must draw ::selection as selection-bg at a static design token's alpha");
  return alpha;
})();
const SELECTION_WASH_FLOOR = 1.4;
/**
 * Neighbouring depth grounds must stay apart, or the steps collapse into one flat colour in some scheme. A measured
 * minimum for a visible step, not a WCAG figure.
 */
const DEPTH_SEPARATION = 1.06;
const DEPTH_PAIRS = [
  ["sink", "surface-main"], ["card", "canvas"], ["sink-soft", "surface-main"],
  // The main panel sits on the canvas, and cards sit beside and on it: both are neighbouring grounds too.
  ["surface-main", "canvas"], ["card", "surface-main"],
] as const satisfies readonly (readonly [RoleName, RoleName])[];
/**
 * Danger and approval are never restyled by a design direction: their resolved values, and the glass variants, before
 * the depth grounds and the signal arrived. [destructive, its ink, warning, its ink, then the same four on glass].
 */
const PINNED_DANGER_AND_APPROVAL: Record<string, readonly string[]> = {
  "github-dark": ["#ff7b72", "#111111", "#d29922", "#111111", "#ffc9c2", "#111111", "#ffce78", "#111111"],
  "gruvbox-dark": ["#ff7565", "#111111", "#d79921", "#111111", "#ffddd7", "#111111", "#ffe0b0", "#111111"],
  "catppuccin-mocha": ["#f38ba8", "#111111", "#f9e2af", "#111111", "#ffd4dd", "#111111", "#f9e2af", "#111111"],
  "tokyo-night": ["#f7768e", "#111111", "#e0af68", "#111111", "#ffd1d6", "#111111", "#ffd69c", "#111111"],
  "nord": ["#f6939a", "#111111", "#ebcb8b", "#111111", "#ffe6e6", "#111111", "#ffeabf", "#111111"],
  "github-light": ["#cb1b2a", "#ffffff", "#4d2d00", "#ffffff", "#ac001b", "#ffffff", "#4d2d00", "#ffffff"],
  "catppuccin-latte": ["#c80034", "#ffffff", "#8e5700", "#ffffff", "#a50029", "#ffffff", "#754600", "#ffffff"],
  "one-light": ["#c4201e", "#ffffff", "#7b6128", "#ffffff", "#aa000b", "#ffffff", "#684f13", "#ffffff"],
  "solarized-light": ["#cd1f22", "#ffffff", "#866400", "#ffffff", "#aa0010", "#ffffff", "#6a4e00", "#ffffff"],
  "tokyo-night-day": ["#b90045", "#ffffff", "#755728", "#ffffff", "#9d003a", "#ffffff", "#654818", "#ffffff"],
};
const SIGNAL_HUE = hexToOklch(SIGNAL_SOURCE).h;
/** Standard normal CDF, by the Abramowitz-Stegun 7.1.26 erf (error under 1.5e-7). */
function normalCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + (x < 0 ? -erf : erf));
}
/** The alpha each signal glow shows where it meets the element's edge, and the dot ring's wash, read from the one
 * depth-recipes block that defines them. A glow `0 0 <blur> <spread>` is the element grown by its spread, blurred with a
 * standard deviation of half the blur (CSS Backgrounds 3): at the element's edge, `spread` inside the grown shape, the
 * glow covers Φ(spread / (blur / 2)) of its alpha. That edge value, not the declared alpha, is what the eye compares
 * with the ground. */
const SIGNAL_GRAPHIC_ALPHA = (() => {
  const css = readRepoFile("src/styles.css");
  // The pane glow's blur is the shell's half gutter: half the tight chrome gap.
  const halfGap = Number(/--chrome-gap-tight: ([0-9.]+)px;/.exec(css)?.[1]) / 2;
  const glow = (name: string) => {
    const match = new RegExp(`--${name}:\\s*0 0 ([0-9.]+px|var\\(--shell-card-half-gap\\)) ([0-9.]+)(?:px)? hsl\\(var\\(--signal-fill\\) \\/ ([0-9.]+)\\);`).exec(css);
    if (!match || !(halfGap > 0)) throw new Error(`styles.css must draw --${name} as one glow of --signal-fill`);
    const blur = match[1]?.startsWith("var(") ? halfGap : Number.parseFloat(match[1] ?? "");
    const spread = Number(match[2]);
    const alpha = Number(match[3]);
    // How much is left where the shell column clips, one half gutter out: the glow must have faded by then.
    const atClip = alpha * normalCdf((spread - halfGap) / (blur / 2));
    return { edge: alpha * normalCdf(spread / (blur / 2)), atClip };
  };
  const ring = /--signal-dot-ring: 0 0 0 3px hsl\(var\(--signal-fill\) \/ ([0-9.]+)\)/.exec(css);
  if (!ring) throw new Error("styles.css must draw --signal-dot-ring from --signal-fill at an alpha");
  const haloGap = glow("signal-halo-gap");
  return { halo: glow("signal-halo").edge, haloGap: haloGap.edge, haloGapAtClip: haloGap.atClip, ring: Number(ring[1]) };
})();
/** The grounds a "needs you" mark sits on: the window, the plane, the main panel and the canvas. */
const SIGNAL_GROUNDS = ["background", "card", "surface-main", "canvas"] as const;
/** The halo's glow must still read as a tint of its ground, the same visible step the depth grounds keep. */
const HALO_FLOOR = DEPTH_SEPARATION;
/** The floor for marks that sit side by side but are not chart marks; the solver aims for the chart distance. */
/** Paint `top` at `alpha` over `under`, as a CSS opacity does. */
function over(top: string, under: string, alpha: number): string {
  return `#${[1, 3, 5].map((offset) => Math.round(Number.parseInt(top.slice(offset, offset + 2), 16) * alpha
    + Number.parseInt(under.slice(offset, offset + 2), 16) * (1 - alpha)).toString(16).padStart(2, "0")).join("")}`;
}

describe("curated color schemes", () => {
  it("applies the shared static design values on the pre-paint and live path", () => {
    const theme = applyAppearance(DEFAULT_APPEARANCE, document, false);
    for (const [name, value] of Object.entries(STATIC_DESIGN_TOKENS)) {
      expect(document.documentElement.style.getPropertyValue(name), name).toBe(value);
    }
    for (const [name, value] of Object.entries(theme.glassStatus)) {
      expect(document.documentElement.style.getPropertyValue(`--glass-${name}`), name).toBe(value);
    }
    expect(document.documentElement.style.getPropertyValue("--destructive")).toBe(theme.tokens.destructive);
  });
  it("renders the dense type steps at their former px sizes on the default root", () => {
    // tiny and dense replaced fixed 10px and 11px labels; at the default scale they must render the same box.
    const root = 16 * FONT_SIZE_SCALE_DEFAULT;
    expect(root).toBe(14);
    const px = (name: keyof typeof STATIC_DESIGN_TOKENS) => Number.parseFloat(STATIC_DESIGN_TOKENS[name]) * root;
    expect(STATIC_DESIGN_TOKENS["--type-size-tiny"]).toMatch(/rem$/);
    expect(STATIC_DESIGN_TOKENS["--type-size-dense"]).toMatch(/rem$/);
    expect(px("--type-size-tiny")).toBeCloseTo(10, 4);
    expect(px("--type-leading-tiny")).toBeCloseTo(15, 4);
    expect(px("--type-size-dense")).toBeCloseTo(11, 4);
    expect(px("--type-leading-dense")).toBeCloseTo(16.5, 4);
  });
  it("paints the default light scheme before the saved appearance is read", () => {
    // The stylesheet's first-paint block must be exactly what the runtime writes for the default light scheme, or the
    // window flashes one colour and then another. Regenerate it from resolveTheme when a derivation changes.
    const css = readRepoFile("src/styles.css");
    const start = css.indexOf("/* A neutral light surface before the synchronous saved appearance read. */");
    expect(start).toBeGreaterThan(-1);
    const block = css.slice(start, css.indexOf("}", start));
    const declared = Object.fromEntries([...block.matchAll(/--([a-z0-9-]+): ([^;]+);/g)]
      .map(([, name = "", value = ""]) => [name, value]).filter(([name]) => !name.startsWith("shadow-e")));
    const theme = resolveTheme(requireScheme(DEFAULT_APPEARANCE.lightScheme));
    expect(declared).toEqual({ ...theme.tokens, ...theme.surfaces });
    expect(Object.keys(declared).sort()).toEqual([...new Set([...THEME_TOKEN_NAMES, ...THEME_SURFACE_NAMES])].sort());
  });
  it("hands plugins the same letter-spacing the host's own type steps render", () => {
    const css = readRepoFile("src/styles.css");
    const host = schemeToHostTokens(resolveTheme(requireScheme(DEFAULT_APPEARANCE.lightScheme)));
    for (const step of ["micro", "caption", "body-sm", "body"]) {
      // A step without its own letter-spacing renders at the inherited normal spacing.
      const source = new RegExp(`--text-${step}--letter-spacing: var\\((--[a-z0-9-]+)\\);`).exec(css)?.[1] ?? "--type-tracking-normal";
      expect(host[`--ave-tracking-${step}`], step).toBe(STATIC_DESIGN_TOKENS[source as keyof typeof STATIC_DESIGN_TOKENS]);
    }
  });
  it("rejects a scheme whose palette misses, invents or malforms roles, naming all of them at once", () => {
    const scheme = requireScheme("github-dark");
    const { cyan: _cyan, magenta: _magenta, ...rest } = scheme.terminal;
    const broken = { ...scheme, terminal: { ...rest, teal: "#008080", red: "red" } as unknown as typeof scheme.terminal };
    expect(() => resolveTheme(broken)).toThrow("Invalid terminal palette for github-dark: missing magenta, cyan unknown teal not #rrggbb red");
  });
  it("matches the persisted catalog with six schemes per mode", () => {
    expect(SCHEMES.filter((s) => s.shell === "dark").map((s) => s.id)).toEqual([...DARK_SCHEME_IDS]);
    expect(SCHEMES.filter((s) => s.shell === "light").map((s) => s.id)).toEqual([...LIGHT_SCHEME_IDS]);
  });
  for (const scheme of SCHEMES) {
    it(`${scheme.id} keeps coloured glass statuses and filled badges readable`, () => {
      const theme = resolveTheme(scheme);
      // The glass tint paints `surface` over the material; opaque selected rows and dot rings sit on the card.
      const tint = rgbHex(theme.surfaces.surface);
      const card = rgbHex(theme.tokens.card);
      const tones = ["destructive", "warning", "success", "info", "emphasis", "signal", "signal-fill",
        "destructive-fill", "warning-fill", "success-fill", "info-fill"] as const;
      // Every text colour, the signal included, stays body-text readable on glass; the graphics (the signal's dot, halo,
      // ring and badge fill, and the meaning marks) are solved to the 3:1 a graphic needs.
      const floor = (tone: (typeof tones)[number]) => tone.endsWith("-fill") ? ROLE_FLOOR.graphic : ROLE_FLOOR.text;
      const [minimumMaterial, maximumMaterial] = scheme.shell === "dark" ? [0, 140] as const : [168, 255] as const;
      for (const tone of tones) {
        expect(rgbHex(theme.glassStatus[tone]), tone).not.toBe(rgbHex(theme.tokens.foreground));
      }
      for (let cover = DEFAULT_GLASS_TINT; cover <= 100; cover++) {
        for (let material = minimumMaterial; material <= maximumMaterial; material++) {
          const blended = `#${[1, 3, 5].map((offset) => Math.round(
            Number.parseInt(tint.slice(offset, offset + 2), 16) * cover / 100 + material * (1 - cover / 100),
          ).toString(16).padStart(2, "0")).join("")}`;
          for (const tone of tones) {
            // The same status tokens colour text, child icons, borders and dots.
            expect(contrastRatio(rgbHex(theme.glassStatus[tone]), blended), `${tone} at ${cover}% over grey ${material}`).toBeGreaterThanOrEqual(floor(tone));
          }
        }
      }
      for (const [tone, fill] of [["destructive", "destructive"], ["warning", "warning"], ["success", "success"], ["info", "info"], ["signal", "signal-fill"]] as const) {
        const color = rgbHex(theme.glassStatus[fill]);
        expect(contrastRatio(rgbHex(theme.glassStatus[`${tone}-foreground`]), color), `${tone} badge ink`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(color, card), `${tone} status-dot ring`).toBeGreaterThanOrEqual(3);
      }
    });
    it(`${scheme.id} keeps full-strength glass labels readable from the default tint upward`, () => {
      const { tokens, surfaces } = resolveTheme(scheme);
      const foreground = rgbHex(tokens.foreground);
      const ground = rgbHex(surfaces.surface);
      const [minimumMaterial, maximumMaterial] = scheme.shell === "dark" ? [0, 140] as const : [168, 255] as const;
      for (let tint = DEFAULT_GLASS_TINT; tint <= 100; tint++) {
        for (let material = minimumMaterial; material <= maximumMaterial; material++) {
          const blended = `#${[1, 3, 5].map((offset) => Math.round(
            Number.parseInt(ground.slice(offset, offset + 2), 16) * tint / 100 + material * (1 - tint / 100),
          ).toString(16).padStart(2, "0")).join("")}`;
          const ratio = contrastRatio(foreground, blended);
          expect(ratio, `${tint}% over grey ${material}: body text`).toBeGreaterThanOrEqual(4.5);
          expect(ratio, `${tint}% over grey ${material}: headers and icons`).toBeGreaterThanOrEqual(3);
        }
      }
    });
    it(`${scheme.id} keeps the scrollbar thumb visible on every ground it can stand on, opaque or glass`, () => {
      // The track is clear, so the thumb (the foreground at the alpha styles.css gives it) is drawn over whatever ground
      // its scroller has: any opaque ground role, or the glass tint at any cover over any material grey. 1.6:1 is the
      // floor for a visible bar: a non-text mark a user looks for, held well above the 1.1:1 of a decorative line.
      const thumbAlpha = SCROLLBAR_THUMB_ALPHA;
      const theme = resolveTheme(scheme);
      const all: Record<RoleName, string> = { ...theme.tokens, ...theme.surfaces };
      const channels = (hex: string) => [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
      const toHex = (rgb: number[]) => `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;
      const over = (top: number[], alpha: number, under: number[]) => top.map((c, i) => c * alpha + (under[i] ?? Number.NaN) * (1 - alpha));
      const foreground = channels(rgbHex(all.foreground));
      const grounds = (Object.keys(ROLE_CLASS) as RoleName[]).filter((name) => ROLE_CLASS[name] === "ground")
        .map((name) => [name, channels(rgbHex(all[name]))] as const);
      const tint = channels(rgbHex(all.surface));
      const [minimumMaterial, maximumMaterial] = scheme.shell === "dark" ? [0, 140] as const : [168, 255] as const;
      for (let cover = 0; cover <= 100; cover += 5) {
        for (let material = minimumMaterial; material <= maximumMaterial; material++) {
          grounds.push([`glass ${cover}% over grey ${material}` as RoleName, over(tint, cover / 100, [material, material, material])]);
        }
      }
      for (const [name, ground] of grounds) {
        expect(contrastRatio(toHex(over(foreground, thumbAlpha, ground)), toHex(ground)), `thumb on ${name}`).toBeGreaterThanOrEqual(SCROLLBAR_THUMB_FLOOR);
      }
    });
    it(`${scheme.id} keeps muted text readable on every text surface`, () => {
      const theme = resolveTheme(scheme);
      const muted = rgbHex(theme.tokens["muted-foreground"]);
      for (const key of ["background", "card", "popover", "muted", "secondary", "accent", "message-user-bg", "input-bar-bg", "code-bg"] as const) {
        expect(contrastRatio(muted, rgbHex(theme.tokens[key])), key).toBeGreaterThanOrEqual(4.5);
      }
      for (const key of ["surface-sunken", "surface", "surface-raised", "surface-overlay"] as const) {
        expect(contrastRatio(muted, rgbHex(theme.surfaces[key])), key).toBeGreaterThanOrEqual(4.5);
      }
      expect(Object.keys(theme.terminal)).toHaveLength(20);
      expect(theme.terminal).toEqual(scheme.terminal);
    });
    it(`${scheme.id} keeps file-change marks readable on their badge and on every surface`, () => {
      const { tokens, surfaces } = resolveTheme(scheme);
      for (const kind of ["add", "delete", "modify", "session", "reference"] as const) {
        const fg = rgbHex(tokens[`file-${kind}-fg`]);
        expect(contrastRatio(fg, rgbHex(tokens[`file-${kind}-bg`])), `${kind} badge`).toBeGreaterThanOrEqual(4.5);
        for (const key of ["surface-sunken", "surface", "surface-raised", "surface-overlay"] as const) {
          expect(contrastRatio(fg, rgbHex(surfaces[key])), `${kind} on ${key}`).toBeGreaterThanOrEqual(4.5);
        }
        // A selected row draws its change counts straight on the selection wash.
        expect(contrastRatio(fg, rgbHex(tokens["file-selection-bg"])), `${kind} on the selected row`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrastRatio(rgbHex(tokens.foreground), rgbHex(tokens["file-selection-bg"])), "selected row").toBeGreaterThanOrEqual(4.5);
    });
    it(`${scheme.id} enforces status, control, selection, fill and diff contrast on every surface`, () => {
      const { tokens, surfaces } = resolveTheme(scheme);
      const backgrounds = ["background", "card", "popover", "muted", "secondary", "accent", "message-user-bg", "input-bar-bg", "code-bg"]
        .map((key) => rgbHex(tokens[key as keyof typeof tokens]))
        .concat(["surface-sunken", "surface", "surface-raised", "surface-overlay"].map((key) => rgbHex(surfaces[key as keyof typeof surfaces])));
      for (const key of ["destructive", "warning", "success", "info", "emphasis"] as const) {
        for (const bg of backgrounds) expect(contrastRatio(rgbHex(tokens[key]), bg), `${key} body text on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const bg of backgrounds) expect(contrastRatio(rgbHex(tokens["ui-line"]), bg), `ui-line on ${bg}`).toBeGreaterThanOrEqual(3);
      for (const [bg, fg, minimum] of [
        ["background", "foreground", 4.5], ["card", "card-foreground", 4.5], ["popover", "popover-foreground", 4.5],
        ["muted", "muted-foreground", 4.5], ["message-user-bg", "message-user-fg", 4.5],
        ["primary", "primary-foreground", 3], ["secondary", "secondary-foreground", 3], ["accent", "accent-foreground", 3],
        ["destructive", "destructive-foreground", 3], ["warning", "warning-foreground", 3], ["success", "success-foreground", 3],
        ["info", "info-foreground", 3],
      ] as const) expect(contrastRatio(rgbHex(tokens[fg]), rgbHex(tokens[bg])), `${fg} on ${bg}`).toBeGreaterThanOrEqual(minimum);
      for (const state of ["success", "destructive"] as const) for (const bg of backgrounds) {
        const color = rgbHex(tokens[state]);
        const wash = "#" + [1, 3, 5].map((offset) => Math.round(Number.parseInt(color.slice(offset, offset + 2), 16) * 0.15
          + Number.parseInt(bg.slice(offset, offset + 2), 16) * 0.85).toString(16).padStart(2, "0")).join("");
        expect(contrastRatio(rgbHex(tokens.foreground), wash), `${state} wash on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    });
    it(`${scheme.id} keeps the queue selector outline visible against the panel`, () => {
      const { tokens } = resolveTheme(scheme);
      expect(contrastRatio(rgbHex(tokens["ui-line"]), rgbHex(tokens["input-bar-bg"]))).toBeGreaterThanOrEqual(3);
    });
  }
  it("classifies every derived role with a contrast floor", () => {
    const names = [...new Set([...THEME_TOKEN_NAMES, ...THEME_SURFACE_NAMES])].sort();
    expect(Object.keys(ROLE_CLASS).sort()).toEqual(names);
  });
  for (const scheme of SCHEMES) {
    it(`${scheme.id} meets each role's floor on every ground it is drawn on`, () => {
      const { tokens, surfaces } = resolveTheme(scheme);
      const all: Record<RoleName, string> = { ...tokens, ...surfaces };
      const grounds = (Object.keys(ROLE_CLASS) as RoleName[]).filter((name) => ROLE_CLASS[name] === "ground");
      for (const role of Object.keys(ROLE_CLASS) as RoleName[]) {
        const kind = ROLE_CLASS[role];
        if (kind !== "text" && kind !== "graphic") continue;
        for (const ground of grounds) {
          expect(contrastRatio(rgbHex(all[role]), rgbHex(all[ground])), `${role} (${kind}) on ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR[kind]);
        }
      }
      for (const [ink, fill] of INK_PAIRS) {
        expect(contrastRatio(rgbHex(all[ink]), rgbHex(all[fill])), `${ink} on ${fill}`).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      }
      for (const [line, ground] of DECORATIVE_PAIRS) {
        expect(contrastRatio(rgbHex(all[line]), rgbHex(all[ground])), `${line} apart from ${ground}`).toBeGreaterThanOrEqual(1.1);
      }
    });
    it(`${scheme.id} keeps a selection visible, and its text readable, on every ground it is drawn on`, () => {
      const { tokens, surfaces } = resolveTheme(scheme);
      const all: Record<RoleName, string> = { ...tokens, ...surfaces };
      const hex = (role: RoleName) => rgbHex(all[role]);
      for (const ground of ["background", "card", "message-user-bg", "code-bg"] as const) {
        expect(contrastRatio(over(hex("selection-bg"), hex(ground), SELECTION_WASH_ALPHA), hex(ground)), `wash on ${ground}`).toBeGreaterThanOrEqual(SELECTION_WASH_FLOOR);
      }
      for (const ground of (Object.keys(ROLE_CLASS) as RoleName[]).filter((name) => ROLE_CLASS[name] === "ground")) {
        const drawn = [[ground, hex(ground)], ...(["success", "destructive"] as const)
          .map((state) => [`${state} line on ${ground}`, over(hex(state), hex(ground), 0.15)])] as [string, string][];
        for (const [name, under] of drawn) {
          expect(contrastRatio(hex("selection-fg"), over(hex("selection-bg"), under, SELECTION_WASH_ALPHA)), name).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
        }
      }
    });
    it(`${scheme.id} keeps every pair of chart marks apart`, () => {
      const { tokens } = resolveTheme(scheme);
      const marks = (["chart-1", "chart-2", "chart-3", "chart-4", "chart-5"] as const).map((name) => [name, rgbHex(tokens[name])] as const);
      for (const [i, [a, colorA]] of marks.entries()) {
        for (const [b, colorB] of marks.slice(i + 1)) {
          expect(oklabDistance(colorA, colorB), `${a} vs ${b}`).toBeGreaterThanOrEqual(CHART_MIN_DISTANCE);
        }
      }
    });
    it(`${scheme.id} keeps the meaning marks on their tints and apart from each other`, () => {
      const { tokens } = resolveTheme(scheme);
      const meanings = ["warning", "destructive", "success", "info"] as const;
      const marks = meanings.map((name) => [name, rgbHex(tokens[`${name}-fill`])] as const);
      for (const [name, mark] of marks) {
        // A mark is told by its hue: it is never moved so far that it washes out to a grey or a near white.
        expect(hexToOklch(mark).c, `${name} mark chroma`).toBeGreaterThanOrEqual(0.05);
        expect(contrastRatio(mark, rgbHex(tokens[`${name}-wash`])), `${name} mark on its tint`).toBeGreaterThanOrEqual(3);
        // The Signal rule's own floor: 0.06 from every status, also for a red-green deficient viewer.
        expect(statusDistance(mark, rgbHex(tokens.signal)), `${name} vs signal`).toBeGreaterThanOrEqual(SIGNAL_MIN_CVD_DISTANCE);
      }
      for (const [i, [a, colorA]] of marks.entries()) {
        for (const [b, colorB] of marks.slice(i + 1)) {
          // Normal, protanope and deuteranope distance: the words-as-colour statuses they replace came as close as 0.008.
          expect(statusDistance(colorA, colorB), `${a} vs ${b}`).toBeGreaterThanOrEqual(0.06);
        }
      }
      // Caution reads as amber in every scheme, whatever the palette's yellow leans to.
      const amber = hexToOklch(rgbHex(tokens["warning-fill"]));
      expect(amber.h).toBeGreaterThanOrEqual(76);
      expect(amber.h).toBeLessThanOrEqual(96);
      expect(amber.c).toBeGreaterThanOrEqual(0.11);
    });
    it(`${scheme.id} keeps button labels at their floor on hover`, () => {
      // Hover fills move toward the foreground (accent) or fade the fill (opacity-90), so hover contrast is lower than
      // rest by construction; the rule is that it never drops below the label's floor on any ground the button sits on.
      const { tokens, surfaces } = resolveTheme(scheme);
      const all: Record<RoleName, string> = { ...tokens, ...surfaces };
      const grounds = (Object.keys(ROLE_CLASS) as RoleName[]).filter((name) => ROLE_CLASS[name] === "ground");
      for (const ground of grounds.map((name) => rgbHex(all[name]))) {
        for (const [label, fill] of [["primary-foreground", "primary"], ["destructive-foreground", "destructive"], ["secondary-foreground", "secondary"]] as const) {
          const hover = contrastRatio(over(rgbHex(all[label]), ground, 0.9), over(rgbHex(all[fill]), ground, 0.9));
          expect(hover, `${label} on ${fill} at hover opacity over ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
        }
      }
      // Outline and ghost buttons fill with accent on hover.
      expect(contrastRatio(rgbHex(all["accent-foreground"]), rgbHex(all.accent)), "accent-foreground on accent").toBeGreaterThanOrEqual(ROLE_FLOOR.text);
    });
  }
  for (const scheme of SCHEMES) {
    it(`${scheme.id} keeps its depth grounds in order and apart`, () => {
      const { tokens, surfaces } = resolveTheme(scheme);
      const all: Record<RoleName, string> = { ...tokens, ...surfaces };
      for (const [a, b] of DEPTH_PAIRS) {
        expect(contrastRatio(rgbHex(all[a]), rgbHex(all[b])), `${a} apart from ${b}`).toBeGreaterThanOrEqual(DEPTH_SEPARATION);
      }
      const lightness = (name: RoleName) => hexToOklch(rgbHex(all[name])).l;
      // The plane is the brightest step in light and steps up from the canvas in dark; recesses sit under the main panel.
      if (scheme.shell === "light") expect(lightness("card")).toBeGreaterThan(lightness("surface-main"));
      expect(lightness("card")).toBeGreaterThan(lightness("canvas"));
      expect(lightness("surface-main")).toBeGreaterThan(lightness("sink"));
      expect(lightness("surface-main")).toBeGreaterThan(lightness("sink-soft"));
      expect(lightness("raise-top")).toBeGreaterThan(lightness("raise-bottom"));
      // The selection plate (SelectionPlate) sits on the card, and on the glass rail's opaque fallback, the surface: it stands
      // a full step from both in every scheme, never blends into the card it sits on, and is the hover ground where that can.
      for (const ground of ["card", "surface"] as const) {
        expect(contrastRatio(rgbHex(all["selection-plate"]), rgbHex(all[ground])), `selection plate apart from ${ground}`).toBeGreaterThanOrEqual(DEPTH_SEPARATION);
      }
      if ([all.card, all.surface].every((ground) => contrastRatio(rgbHex(all.accent), rgbHex(ground)) >= DEPTH_SEPARATION)) {
        expect(all["selection-plate"]).toBe(all.accent);
      }
    });
    it(`${scheme.id} keeps the project home's run track a step into its plate, every run mark visible on it, and the routine pills readable`, () => {
      // project-home/run-track.tsx: the track is the sink on the card's plane; each mark state draws its colours on that sink
      // (the queued mark and the running mark's outline are the --mark-queued line in ui-line; the running fill is the working
      // tone's foreground, the only part that pulses, so the outline holds the mark's 3:1 on every frame; the needs-you diamond is
      // the signal fill). No state is told by colour alone: each has its own silhouette (HomeRoutineCard.test.tsx). HomeRoutineCard's pills sit on the card: words on their
      // own ground (the signal wash, the working tone's muted) or straight on the card.
      const { tokens, surfaces } = resolveTheme(scheme);
      const all: Record<RoleName, string> = { ...tokens, ...surfaces };
      const ratio = (a: RoleName, b: RoleName) => contrastRatio(rgbHex(all[a]), rgbHex(all[b]));
      expect(ratio("sink", "card"), "run track apart from its plate").toBeGreaterThanOrEqual(DEPTH_SEPARATION);
      const marks = [
        ["done", "muted-foreground"], ["needs-you", "signal-fill"], ["failed", "destructive"], ["skipped", "muted-foreground"],
        ["running outline", "ui-line"], ["running fill", "foreground"], ["queued", "ui-line"],
      ] as const;
      for (const [state, colour] of marks) {
        expect(ratio(colour, "sink"), `${state} mark (${colour}) on the run track`).toBeGreaterThanOrEqual(ROLE_FLOOR.graphic);
      }
      // The legend draws the same marks straight on the card.
      for (const [state, colour] of marks) {
        expect(ratio(colour, "card"), `${state} legend mark (${colour}) on the card`).toBeGreaterThanOrEqual(ROLE_FLOOR.graphic);
      }
      for (const [text, ground] of [
        ["foreground", "signal-wash"], ["foreground", "muted"], ["destructive", "card"], ["muted-foreground", "card"],
      ] as const) {
        expect(ratio(text, ground), `pill words ${text} on ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      }
      // The pill dots: the signal graphic, destructive and success, each on its pill's ground.
      for (const [dot, ground] of [["signal-fill", "signal-wash"], ["destructive", "card"], ["success", "card"], ["muted-foreground", "card"]] as const) {
        expect(ratio(dot, ground), `pill dot ${dot} on ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR.graphic);
      }
    });
    it(`${scheme.id} keeps the project home's next-24-hours marks visible on their strip and its new pills and tags readable`, () => {
      // project-home/HomeNextDayCard.tsx: the strip is the sink on the card's plane; a fire is the muted-foreground bar, a due time
      // the muted-foreground short bar, a needs-you item the signal-fill diamond, each on the sink. Its needs-you pill and the
      // 자리 비운 사이 card's needs-you pill are foreground words on the signal wash with the signal dot; the failed pill is destructive
      // words and dot on the card, the done pill foreground words with the success dot. The recent chats' project tag and the
      // due tag are muted-foreground words in a hairline on the card.
      const { tokens, surfaces } = resolveTheme(scheme);
      const all: Record<RoleName, string> = { ...tokens, ...surfaces };
      const ratio = (a: RoleName, b: RoleName) => contrastRatio(rgbHex(all[a]), rgbHex(all[b]));
      expect(ratio("sink", "card"), "strip apart from its plate").toBeGreaterThanOrEqual(DEPTH_SEPARATION);
      for (const [mark, colour] of [["fire", "muted-foreground"], ["due", "muted-foreground"], ["needs-you", "signal-fill"]] as const) {
        expect(ratio(colour, "sink"), `${mark} mark (${colour}) on the strip`).toBeGreaterThanOrEqual(ROLE_FLOOR.graphic);
      }
      for (const [text, ground] of [["foreground", "signal-wash"], ["destructive", "card"], ["foreground", "card"], ["muted-foreground", "card"]] as const) {
        expect(ratio(text, ground), `words ${text} on ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      }
      for (const [dot, ground] of [["signal-fill", "signal-wash"], ["destructive", "card"], ["success", "card"]] as const) {
        expect(ratio(dot, ground), `dot ${dot} on ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR.graphic);
      }
    });
    it(`${scheme.id} sets the work board's cards apart on its column well, and keeps their marks and words readable there`, () => {
      // WorkBoardPanel: a column is the soft well; a card is the plane on it; a done card is flat, the well showing through
      // inside the depth hairline; an overdue card adds a 1px destructive outline, drawn over the well around the plate.
      const { tokens, surfaces } = resolveTheme(scheme);
      const well = rgbHex(surfaces["sink-soft"]);
      expect(contrastRatio(rgbHex(tokens.card), well), "card apart from its column").toBeGreaterThanOrEqual(DEPTH_SEPARATION);
      const css = readRepoFile("src/styles.css");
      const [lightAlpha, darkAlpha] = [...css.matchAll(/--depth-a-hairline:\s*([\d.]+);/g)].map((match) => Number(match[1]));
      const ink = rgbHex(surfaces[scheme.shell === "dark" ? "depth-lip" : "shadow-ink"]);
      const hairline = over(ink, well, scheme.shell === "dark" ? darkAlpha ?? Number.NaN : lightAlpha ?? Number.NaN);
      expect(contrastRatio(hairline, well), "done card hairline on its column").toBeGreaterThanOrEqual(DEPTH_SEPARATION);
      for (const text of ["foreground", "muted-foreground"] as const) {
        expect(contrastRatio(rgbHex(tokens[text]), well), `${text} on a done card`).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      }
      for (const [ground, colour] of [["card", tokens.card], ["sink-soft", surfaces["sink-soft"]]] as const) {
        expect(contrastRatio(rgbHex(tokens.destructive), rgbHex(colour)), `overdue edge against ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR.graphic);
      }
    });
    it(`${scheme.id} lets a waiting board card's halo show on its column well, and fade inside the column's top gutter`, () => {
      // WorkBoardPanel: the halo is drawn on the soft well. At the sides the viewport ends where the well does; at the top
      // it ends under the heading, 18px above the first card in the running app (the work-board-depth e2e), where the glow
      // must have faded like the pane glow's.
      const { tokens, surfaces } = resolveTheme(scheme);
      const fill = rgbHex(tokens["signal-fill"]);
      const well = rgbHex(surfaces["sink-soft"]);
      expect(contrastRatio(over(fill, well, SIGNAL_GRAPHIC_ALPHA.halo), well), "halo edge on the column").toBeGreaterThanOrEqual(HALO_FLOOR);
      const css = readRepoFile("src/styles.css");
      const [, blur, spread, alpha] = /--signal-halo:\s*0 0 ([0-9.]+)px ([0-9.]+)px hsl\(var\(--signal-fill\) \/ ([0-9.]+)\);/.exec(css) ?? [];
      const atTopClip = Number(alpha) * (1 - normalCdf((18 - Number(spread)) / (Number(blur) / 2)));
      expect(contrastRatio(over(fill, well, atTopClip), well), "halo where the column's viewport cuts it at the top").toBeLessThan(1.03);
    });
    it(`${scheme.id} keeps the work board's flat badges readable on a card and on its column`, () => {
      // The P2 badge and the running chip are muted tints with foreground words; P1, overdue and a lost run record carry
      // their danger in a 1px destructive edge and label with no tint; the count and schedule badges are the secondary tint.
      const { tokens, surfaces } = resolveTheme(scheme);
      expect(contrastRatio(rgbHex(tokens.foreground), rgbHex(tokens.muted)), "foreground on the muted tint").toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      expect(contrastRatio(rgbHex(tokens["muted-foreground"]), rgbHex(tokens.card)), "P3 on a card").toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      expect(contrastRatio(rgbHex(tokens["secondary-foreground"]), rgbHex(tokens.secondary)), "secondary badge").toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      for (const [ground, colour] of [["card", tokens.card], ["sink-soft", surfaces["sink-soft"]]] as const) {
        expect(contrastRatio(rgbHex(tokens.destructive), rgbHex(colour)), `danger badge label on ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      }
    });
    it(`${scheme.id} sets a narrow board's stage tab track apart from the main panel, and its open tab apart from the track`, () => {
      // BoardStageTabs: the segmented track in tab semantics (owner decision on #876). The track is the sink on the main panel;
      // the open tab stands on the raise plate (its gradient from raise-top to raise-bottom) in that track; its words are the
      // foreground, the others the muted foreground on the track.
      const { tokens, surfaces } = resolveTheme(scheme);
      const track = rgbHex(surfaces.sink);
      expect(contrastRatio(track, rgbHex(surfaces["surface-main"])), "tab track apart from the main panel").toBeGreaterThanOrEqual(DEPTH_SEPARATION);
      for (const stop of ["raise-top", "raise-bottom"] as const) {
        const plate = rgbHex(surfaces[stop]);
        expect(contrastRatio(plate, track), `open tab plate (${stop}) apart from the track`).toBeGreaterThanOrEqual(DEPTH_SEPARATION);
        expect(contrastRatio(rgbHex(tokens.foreground), plate), `open tab words on ${stop}`).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      }
      expect(contrastRatio(rgbHex(tokens["muted-foreground"]), track), "closed tab words on the track").toBeGreaterThanOrEqual(ROLE_FLOOR.text);
    });
    it(`${scheme.id} keeps the live run's steer bubble and steer field readable and their marks visible`, () => {
      // LiveRunPanel: a sent steer is the user bubble's plate (its words, the muted status and a dropped steer's danger); the
      // steer field is the sink, outlined in the focus colour while focused or in the destructive colour once refused.
      const { tokens, surfaces } = resolveTheme(scheme);
      const bubble = rgbHex(tokens["message-user-bg"]);
      for (const text of ["message-user-fg", "muted-foreground", "destructive"] as const) {
        expect(contrastRatio(rgbHex(tokens[text]), bubble), `${text} on the steer bubble`).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      }
      const well = rgbHex(surfaces.sink);
      for (const mark of ["ring", "destructive"] as const) {
        expect(contrastRatio(rgbHex(tokens[mark]), well), `${mark} outline around the steer field`).toBeGreaterThanOrEqual(ROLE_FLOOR.graphic);
      }
      // The field sits in the panel's footer on the card ground: the sink is a depth step off it. (On the panel's own
      // background it would not be: github-dark puts them 1.049 apart.)
      expect(contrastRatio(well, rgbHex(tokens.card)), "steer field apart from the footer it sits in").toBeGreaterThanOrEqual(DEPTH_SEPARATION);
    });
    it(`${scheme.id} holds a pressed button on the canvas a visible step off the canvas`, () => {
      const { surfaces } = resolveTheme(scheme);
      expect(contrastRatio(rgbHex(surfaces["canvas-sink"]), rgbHex(surfaces.canvas)), "canvas-sink apart from canvas")
        .toBeGreaterThanOrEqual(DEPTH_SEPARATION);
    });
    it(`${scheme.id} keeps a structural divider visible on the plane, the main panel and the window`, () => {
      // `divider` is the base border stepped per scheme where a plane or the main panel sits too close to it (the 10%
      // base step alone is 1.08:1 on nord's plane).
      const { tokens, surfaces } = resolveTheme(scheme);
      const divider = (tokens as Record<string, string | undefined>).divider;
      expect(divider, "divider is resolved").toBeDefined();
      for (const [ground, triple] of [["card", tokens.card], ["surface-main", surfaces["surface-main"]], ["background", tokens.background]]) {
        expect(contrastRatio(rgbHex(divider ?? ""), rgbHex(triple)), `divider on ${ground}`).toBeGreaterThanOrEqual(1.1);
      }
    });
    it(`${scheme.id} keeps banner text readable on its tint ground and the critical tint apart from the canvas`, () => {
      // `.ave-banner-*` (src/styles.css): the status colour at --opacity-subtle (10%) over the popover, mixed in sRGB.
      const { tokens, surfaces } = resolveTheme(scheme);
      const popover = rgbHex(tokens.popover), text = rgbHex(tokens["popover-foreground"]);
      for (const status of ["info", "warning", "destructive"] as const) {
        const tint = over(rgbHex(tokens[status]), popover, 0.1);
        expect(contrastRatio(text, tint), `text on the ${status} banner`).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      }
      const critical = over(rgbHex(tokens.destructive), popover, 0.1);
      for (const ground of ["canvas", "surface-main"] as const) {
        expect(contrastRatio(critical, rgbHex(surfaces[ground])), `critical banner apart from ${ground}`).toBeGreaterThanOrEqual(DEPTH_SEPARATION);
      }
    });
    it(`${scheme.id} leaves danger and approval exactly as they were`, () => {
      const { tokens, glassStatus } = resolveTheme(scheme);
      const keys = ["destructive", "destructive-foreground", "warning", "warning-foreground"] as const;
      expect([...keys.map((key) => rgbHex(tokens[key])), ...keys.map((key) => rgbHex(glassStatus[key]))])
        .toEqual(PINNED_DANGER_AND_APPROVAL[scheme.id]);
    });
    it(`${scheme.id} solves the signal at its fixed hue, readable as text and as a badge`, () => {
      const { tokens, surfaces, glassStatus } = resolveTheme(scheme);
      const all: Record<RoleName, string> = { ...tokens, ...surfaces };
      for (const color of [tokens.signal, tokens["signal-fill"], glassStatus.signal, glassStatus["signal-fill"]]) {
        expect(Math.abs(hexToOklch(rgbHex(color)).h - SIGNAL_HUE)).toBeLessThanOrEqual(4);
      }
      const grounds = (Object.keys(ROLE_CLASS) as RoleName[]).filter((name) => ROLE_CLASS[name] === "ground");
      for (const ground of grounds) {
        expect(contrastRatio(rgbHex(tokens.signal), rgbHex(all[ground])), `signal text on ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      }
      expect(contrastRatio(rgbHex(tokens["signal-fill"]), rgbHex(tokens.card)), "signal badge on the plane").toBeGreaterThanOrEqual(ROLE_FLOOR.graphic);
    });
    it(`${scheme.id} keeps the signal apart from danger, approval, running and success`, () => {
      const { tokens } = resolveTheme(scheme);
      const signal = rgbHex(tokens.signal);
      for (const status of ["destructive", "warning", "info", "success"] as const) {
        const color = rgbHex(tokens[status]);
        expect(oklabDistance(signal, color), `${status}`).toBeGreaterThanOrEqual(SIGNAL_MIN_DISTANCE);
        expect(cvdDistance(signal, color, "protan"), `${status} (protan)`).toBeGreaterThanOrEqual(SIGNAL_MIN_CVD_DISTANCE);
        expect(cvdDistance(signal, color, "deutan"), `${status} (deutan)`).toBeGreaterThanOrEqual(SIGNAL_MIN_CVD_DISTANCE);
      }
    });
    it(`${scheme.id} gives magenta to "needs you" alone`, () => {
      const { tokens, surfaces } = resolveTheme(scheme);
      const signal = rgbHex(tokens.signal);
      for (const name of ["chart-3", "action-view", "file-session-fg"] as const) {
        expect(oklabDistance(rgbHex(tokens[name]), signal), name).toBeGreaterThanOrEqual(SIGNAL_MIN_DISTANCE);
      }
      // No derived role reads the palette's magenta, so a scheme cannot bring it back through any of them.
      const recoloured = resolveTheme({ ...scheme, terminal: { ...scheme.terminal, magenta: scheme.shell === "dark" ? "#ff00ff" : "#800080" } });
      expect({ ...recoloured.tokens, ...recoloured.surfaces }).toEqual({ ...tokens, ...surfaces });
    });
    it(`${scheme.id} draws the signal dot, its ring, the halo and the badge text where they can be seen`, () => {
      const { tokens, surfaces, glassStatus } = resolveTheme(scheme);
      const all: Record<RoleName, string> = { ...tokens, ...surfaces };
      const fill = rgbHex(tokens["signal-fill"]);
      for (const ground of SIGNAL_GROUNDS) {
        const under = rgbHex(all[ground]);
        // The dot is a graphic: 3:1 on its ground, and on the wash of its own ring that surrounds it.
        expect(contrastRatio(fill, under), `dot on ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR.graphic);
        const ring = over(fill, under, SIGNAL_GRAPHIC_ALPHA.ring);
        expect(contrastRatio(fill, ring), `dot on its ring over ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR.graphic);
        // The ring and the halo are washes: never a hard edge, but a visible step off the ground.
        expect(contrastRatio(ring, under), `dot ring on ${ground}`).toBeGreaterThanOrEqual(HALO_FLOOR);
        expect(contrastRatio(over(fill, under, SIGNAL_GRAPHIC_ALPHA.halo), under), `halo edge on ${ground}`).toBeGreaterThanOrEqual(HALO_FLOOR);
        expect(contrastRatio(over(fill, under, SIGNAL_GRAPHIC_ALPHA.haloGap), under), `pane glow edge on ${ground}`)
          .toBeGreaterThanOrEqual(HALO_FLOOR);
        // Where the column clips, the pane glow is gone: no step there for the clip to cut into a hard band.
        expect(contrastRatio(over(fill, under, SIGNAL_GRAPHIC_ALPHA.haloGapAtClip), under), `pane glow at the clip on ${ground}`)
          .toBeLessThan(1.03);
      }
      // A filled badge's words on its fill, opaque and on glass; a pill's foreground words on its wash.
      expect(contrastRatio(rgbHex(tokens["signal-foreground"]), fill), "badge text").toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      expect(contrastRatio(rgbHex(glassStatus["signal-foreground"]), rgbHex(glassStatus["signal-fill"])), "glass badge text")
        .toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      expect(contrastRatio(rgbHex(tokens.foreground), rgbHex(tokens["signal-wash"])), "pill text").toBeGreaterThanOrEqual(ROLE_FLOOR.text);
    });
    it(`${scheme.id} keeps a failed routine's kind chip readable on the card, the pending slot and an accent row`, () => {
      // The chip is a solid danger fill with its own ink, so its words never take their contrast from the ground below.
      const { tokens, surfaces, glassStatus } = resolveTheme(scheme);
      const all: Record<RoleName, string> = { ...tokens, ...surfaces };
      for (const ground of ["card", "sink-soft", "accent"] as const) {
        const under = rgbHex(all[ground]);
        // Opaque fill: what is painted is the fill, whatever the ground.
        const fill = over(rgbHex(tokens.destructive), under, 1);
        expect(contrastRatio(rgbHex(tokens["destructive-foreground"]), fill), `chip words on ${ground}`).toBeGreaterThanOrEqual(ROLE_FLOOR.text);
        const glassFill = over(rgbHex(glassStatus.destructive), under, 1);
        expect(contrastRatio(rgbHex(glassStatus["destructive-foreground"]), glassFill), `glass chip words on ${ground}`)
          .toBeGreaterThanOrEqual(ROLE_FLOOR.text);
      }
    });
    it(`${scheme.id} keeps "needs you" out of the plugin token set`, () => {
      const theme = resolveTheme(scheme);
      const host = schemeToHostTokens(theme);
      const signal = `hsl(${theme.tokens.signal.split(" ").join(", ")})`;
      expect(Object.keys(host).filter((key) => key.includes("signal"))).toEqual([]);
      expect(Object.entries(host).filter(([, value]) => value.includes(signal))).toEqual([]);
    });
  }
  it("keeps the glass signal graphic apart from the glass status colours in both shells", () => {
    // Solved as a 3:1 graphic, the glass signal fill keeps its saturation even where dark glass lifts the statuses to white.
    for (const scheme of SCHEMES) {
      const { glassStatus } = resolveTheme(scheme);
      const signal = rgbHex(glassStatus["signal-fill"]);
      for (const status of ["destructive", "warning", "info", "success"] as const) {
        const color = rgbHex(glassStatus[status]);
        expect(oklabDistance(signal, color), `${scheme.id} glass ${status}`).toBeGreaterThanOrEqual(SIGNAL_MIN_DISTANCE);
        expect(cvdDistance(signal, color, "protan"), `${scheme.id} glass ${status} (protan)`).toBeGreaterThanOrEqual(SIGNAL_MIN_CVD_DISTANCE);
        expect(cvdDistance(signal, color, "deutan"), `${scheme.id} glass ${status} (deutan)`).toBeGreaterThanOrEqual(SIGNAL_MIN_CVD_DISTANCE);
      }
    }
  });
  it("gives the default light scheme the full target depth", () => {
    // The target is the mockup's depth; github-light has the room for all of it.
    const { tokens, surfaces } = resolveTheme(requireScheme("github-light"));
    const background = hexToOklch(requireScheme("github-light").terminal.background).l;
    const depth = (color: string) => hexToOklch(rgbHex(color)).l - background;
    expect(depth(surfaces.canvas)).toBeCloseTo(-0.055, 2);
    expect(depth(surfaces.sink)).toBeCloseTo(-0.075, 2);
    expect(depth(tokens.card)).toBeCloseTo(0, 3);
  });
  it("gives a light plane an edge at least as strong as the card hairline it replaced", () => {
    // Until the canvas ground is painted, a light card is the background's own colour; its 1px edge in the shadow ink
    // must keep the boundary main drew with a 7% near-black inset hairline on the card.
    const css = readRepoFile("src/styles.css");
    const alpha = Number(/--depth-a-edge:\s*([\d.]+);/.exec(css)?.[1]);
    expect(alpha).toBeGreaterThan(0);
    for (const scheme of SCHEMES.filter(({ shell }) => shell === "light")) {
      const { tokens, surfaces } = resolveTheme(scheme);
      const background = rgbHex(tokens.background);
      const hairline = over("#09090b", rgbHex(surfaces.surface), 0.07);
      const before = contrastRatio(hairline, background);
      const edge = over(rgbHex(surfaces["shadow-ink"]), background, alpha);
      expect(contrastRatio(edge, rgbHex(tokens.card)), scheme.id).toBeGreaterThanOrEqual(before);
    }
  });
  it("draws the base border and the input edge at the 10% step of foreground over background", () => {
    // An 18% step read as a drawn line wherever a plain `border` sat on a plane; the base border is the quiet edge.
    for (const scheme of SCHEMES) {
      const { tokens, surfaces } = resolveTheme(scheme);
      for (const role of ["border", "input"] as const) {
        expect(tokens[role], `${scheme.id}/${role}`).toBe(surfaces["border-subtle"]);
      }
    }
  });
  it("draws the user bubble's edge in the plane's edge ink, never the full foreground, in the stylesheet and for plugins", () => {
    // Owner card 2026-12-07 (option A): the bubble is a shadow-only plate. The border alias and the plugin name stay, and
    // take the plane's 1px edge (ink at the plane edge alpha); the muted alias is the muted text colour.
    const css = readRepoFile("src/styles.css");
    expect(css).toMatch(/--message-user-border:\s*var\(--depth-edge-ink\) \/ var\(--depth-a-edge\);/);
    expect(css).toMatch(/--message-user-muted:\s*var\(--muted-foreground\);/);
    // The light recipe block declares the edge alpha first, the dark shell override second.
    const [lightAlpha, darkAlpha] = [...css.matchAll(/--depth-a-edge:\s*([\d.]+);/g)].map((match) => Number(match[1]));
    expect(lightAlpha).toBeGreaterThan(0);
    expect(darkAlpha).toBeGreaterThan(0);
    for (const scheme of SCHEMES) {
      const theme = resolveTheme(scheme);
      const ink = theme.surfaces[scheme.shell === "dark" ? "depth-lip" : "shadow-ink"].split(" ").join(", ");
      const plugin = schemeToHostTokens(theme);
      expect(plugin["--ave-message-user-border"], scheme.id).toBe(`hsla(${ink}, ${scheme.shell === "dark" ? darkAlpha : lightAlpha})`);
      expect(plugin["--ave-message-user-muted"], scheme.id).toBe(plugin["--ave-fg-muted"]);
    }
  });
  it("paints the glass tint and its opaque fallbacks with the same surface", () => {
    // At tint 100, under reduce-transparency and as an overlay the same element must be the same colour.
    const css = readRepoFile("src/styles.css");
    const rules = [...css.matchAll(/([^{}]*\.ave-glass-tint)\s*\{([^}]*)\}/g)]
      .map(([, selector = "", body = ""]) => [selector.replace(/\/\*[\s\S]*?\*\//g, "").trim(), /background-color:\s*([^;]+);/.exec(body)?.[1] ?? ""] as const)
      .filter(([, paint]) => paint.includes("var(--"));
    expect(rules.length).toBeGreaterThanOrEqual(3);
    for (const [selector, paint] of rules) expect(paint, selector).toMatch(/^hsl\(var\(--surface\)/);
  });
  it("leaves the empty or splash-holding root clear on every glass platform, opaque under reduced transparency, then the Windows dark wash", () => {
    const css = readRepoFile("src/styles.css");
    // Empty: no rule paints it outside reduced transparency, as the splash leaves its window bare; under reduced
    // transparency it takes the splash's opaque ground. The cascade against the splash is checked in bootstrap-splash.test.ts.
    // Holding index.html's static splash counts as empty: the same ground, until React's first commit replaces it.
    expect(css).toMatch(new RegExp(/@media \(prefers-reduced-transparency: reduce\)\s*\{\s*/.source
      + /html\[data-glass\] #root:empty:not\(\[data-ave-native-branch\]\),\s*/.source
      + /html\[data-glass\] #root:has\(> \[data-ave-boot-splash\]\):not\(\[data-ave-native-branch\]\)\s*\{\s*background-color: hsl\(var\(--background\)\);\s*\}\s*\}/.source));
    expect(css.match(/#root:empty/g)).toHaveLength(1);
    expect(css).not.toContain("--glass-tint-floor");
    // Mounted on Windows dark: the black wash at the user's alpha, as before, and never over the empty root.
    const gate = /@media \(forced-colors: none\) and \(prefers-reduced-transparency: no-preference\)\s*\{\s*/;
    const root = /html\[data-platform="win32"\]\[data-glass\]\[data-shell="dark"\] #root:not\(:empty\):not\(:has\(> \[data-ave-boot-splash\]\)\):not\(\[data-ave-native-branch\]\)\s*\{\s*/;
    const wash = /--glass-wash-ink: 0 0% 0%;\s*background-color: hsl\(var\(--glass-wash-ink\) \/ var\(--glass-tint-alpha\)\);\s*\}\s*\}/;
    expect(css).toMatch(new RegExp(`${gate.source}${root.source}${wash.source}`));
    expect(css.match(/#root/g)).toHaveLength(3);
  });
  it("keeps the macOS glass band clear and scopes the titlebar tint to Windows", () => {
    const css = readRepoFile("src/styles.css");
    expect(css).toMatch(/html\[data-glass\] \.ave-glass-clear\s*\{\s*background-color: transparent;/);
    expect(css).toMatch(/@media \(prefers-reduced-transparency: reduce\)\s*\{[^{}]*html\[data-glass\] \.ave-glass-clear\s*\{\s*background-color: hsl\(var\(--canvas\)\);/);
    const tint = /html\[data-platform="win32"\]\[data-glass\] \.ave-glass-titlebar,\s*html\[data-glass\] \.ave-glass-tint\s*\{\s*background-color: /;
    expect(css).toMatch(new RegExp(tint.source + /hsl\(var\(--surface\) \/ var\(--glass-tint-alpha\)\);/.source));
    expect(css).toMatch(new RegExp(tint.source + /hsl\(var\(--surface\)\);/.source));
    expect(css).not.toContain("html[data-glass] .ave-glass-titlebar");
  });
  it("lets glass swap only the signal graphic for a 3:1 colour, never a text colour", () => {
    // Inside the glass tint, every token a text utility reads must point at a glass colour solved for body text; the
    // signal graphics (halo, pane glow, dot ring) are declared again there so they draw with the glass fill, not the opaque one.
    const css = readRepoFile("src/styles.css");
    const start = css.indexOf("html[data-glass] .ave-glass-tint {");
    expect(start).toBeGreaterThan(-1);
    const block = css.slice(start, css.indexOf("\n}", start));
    const overrides = Object.fromEntries([...block.matchAll(/^\s*--([a-z-]+):\s*var\(--glass-([a-z-]+)\);/gm)].map(([, token = "", glass = ""]) => [token, glass]));
    expect(overrides.signal).toBe("signal");
    expect(overrides["signal-fill"]).toBe("signal-fill");
    for (const [token, glass] of Object.entries(overrides)) {
      if (token.endsWith("-foreground")) continue;
      for (const scheme of SCHEMES) {
        const { glassStatus, surfaces } = resolveTheme(scheme);
        const tint = rgbHex(surfaces.surface);
        const material = scheme.shell === "dark" ? 140 : 168;
        const ground = over(tint, `#${material.toString(16).repeat(3)}`, DEFAULT_GLASS_TINT / 100);
        const floor = ROLE_CLASS[token as RoleName] === "text" || token === "signal" ? ROLE_FLOOR.text : ROLE_FLOOR.graphic;
        expect(contrastRatio(rgbHex(glassStatus[glass as keyof typeof glassStatus]), ground), `${scheme.id} ${token} on glass`).toBeGreaterThanOrEqual(floor);
      }
    }
    // The glass block declares the signal graphics again only so they resolve against the glass fill; the recipe itself
    // is the depth-recipes one, character for character, so the two never drift apart.
    const recipes = css.slice(css.indexOf("/* depth-recipes */"), css.indexOf("/* /depth-recipes */"));
    expect(recipes.length, "depth-recipes block").toBeGreaterThan(0);
    const declared = (source: string, graphic: string) => {
      const at = source.indexOf(graphic);
      return at === -1 ? undefined : source.slice(at + graphic.length, source.indexOf(";", at)).replace(/\s+/g, " ").trim();
    };
    for (const graphic of ["--signal-halo:", "--signal-halo-gap:", "--signal-dot-ring:"]) {
      const value = declared(block, graphic);
      expect(value, graphic).toBeDefined();
      expect(value).toContain("var(--signal-fill)");
      expect(value).not.toContain("var(--signal)");
      expect(value, `${graphic} on glass is the depth-recipes recipe`).toBe(declared(recipes, graphic));
    }
  });
  it("refuses a mark it cannot keep apart, and a neighbour that was never solved", () => {
    // A mark that cannot reach the floor from its readable start is a scheme defect, not a value to settle for.
    expect(() => apartFrom("#808080", { twin: "#808080" }, true, "probe/grey")).not.toThrow();
    expect(() => apartFrom("#ffffff", { twin: "#ffffff" }, true, "probe/white"))
      .toThrow("probe/white: cannot keep 0.06 from twin");
    expect(() => apartFrom("#3366cc", { "file-add-fg": undefined }, true, "probe/session"))
      .toThrow("probe/session: file-add-fg is not solved yet");
  });
  it("keeps the marks that sit together apart", () => {
    // The view action beside the compact action, and session files beside referenced and created files, keep the chart
    // marks' distance (0.08) where their hue family allows it, and never fall under 0.06.
    for (const scheme of SCHEMES) {
      const { tokens } = resolveTheme(scheme);
      for (const [a, b] of [["action-view", "action-compact"], ["file-session-fg", "file-reference-fg"], ["file-session-fg", "file-add-fg"]] as const) {
        expect(oklabDistance(rgbHex(tokens[a]), rgbHex(tokens[b])), `${scheme.id} ${a}~${b}`).toBeGreaterThanOrEqual(MARK_MIN_DISTANCE);
      }
    }
  });
  it("solves the see-through grounds of the rows on dark glass, for a bright and for a dim material", () => {
    // Bright is a white page behind macOS vibrancy (grey 233); dim is the material every glass status is solved on (140).
    const [bright, dim] = [233, 140] as const;
    for (const scheme of SCHEMES) {
      const theme = resolveTheme(scheme);
      if (scheme.shell === "light") {
        // Light glass keeps the opaque plate: it is already the light ground.
        expect(theme.glassRows, scheme.id).toBeNull();
        continue;
      }
      const rows = theme.glassRows;
      if (!rows) throw new Error(`${scheme.id} has no row grounds on glass`);
      const [ground = "", strength = ""] = rows.selected.split(" / ");
      const [hoverGround, hoverStrength = ""] = rows.hover.split(" / ");
      expect(ground, scheme.id).toBe({ ...theme.tokens, ...theme.surfaces }["selection-plate"]);
      expect(hoverGround, scheme.id).toBe(ground);
      expect(Number(hoverStrength), scheme.id).toBeCloseTo(Number(strength) / 2, 5);
      const texts = { foreground: theme.tokens.foreground, ...Object.fromEntries((["destructive", "warning", "success", "info", "emphasis", "signal"] as const).map((name) => [name, theme.glassStatus[name]])) };
      const marks = { "signal-fill": theme.glassStatus["signal-fill"], "background-running dot": theme.tokens["action-view"] };
      const misses = (cover: number, material: number) => {
        const rail = over(rgbHex(theme.surfaces.surface), `#${material.toString(16).repeat(3)}`, DEFAULT_GLASS_TINT / 100);
        const row = over(rgbHex(ground), rail, cover);
        const below = (roles: Record<string, string>, floor: number) => Object.entries(roles).filter(([, color]) => contrastRatio(rgbHex(color), row) < floor).map(([name]) => name);
        return [...below(texts, ROLE_FLOOR.text), ...below(marks, ROLE_FLOOR.graphic)];
      };
      expect(misses(Number(strength), bright), `${scheme.id} selected, bright`).toEqual([]);
      expect(misses(Number(strength), dim), `${scheme.id} selected, dim`).toEqual([]);
      expect(misses(Number(strength) - 0.02, bright), `${scheme.id} is no stronger than it must be`).not.toEqual([]);
      // Half as strong cannot carry a bright material (nor can the bare rail); on the dim one it keeps every floor.
      expect(misses(Number(hoverStrength), dim), `${scheme.id} hover, dim`).toEqual([]);
    }
  });
  it("refuses a row ground on glass that no strength makes readable", () => {
    const roles = { text: ["#ffffff"], graphics: ["#ffffff"] };
    expect(glassRowStrength("#000000", ["#949494"], roles, "probe/dark")).toBeGreaterThan(0);
    expect(() => glassRowStrength("#808080", ["#949494"], roles, "probe/grey")).toThrow("probe/grey: no strength keeps the text and graphic roles");
  });
  it("writes the row grounds for a dark scheme and takes them away for a light one", () => {
    const style = document.documentElement.style;
    const dark = applyAppearance({ ...DEFAULT_APPEARANCE, mode: "dark" }, document, false);
    expect(style.getPropertyValue("--glass-row-selected")).toBe(dark.glassRows?.selected);
    expect(style.getPropertyValue("--glass-row-hover")).toBe(dark.glassRows?.hover);
    applyAppearance({ ...DEFAULT_APPEARANCE, mode: "light" }, document, false);
    expect(style.getPropertyValue("--glass-row-selected")).toBe("");
    expect(style.getPropertyValue("--glass-row-hover")).toBe("");
  });
  it("pins every non-ground role, opaque and on glass, and the plugin projection, for every scheme", () => {
    // Only destructive and warning are pinned by the depth solve; every other role re-solves against the grounds, so a
    // change to a ground, a floor or a derivation could move them by a few RGB units without failing a floor. This
    // fixture holds them exactly. A deliberate change regenerates it and lists the moved values in its commit.
    const pinned = JSON.parse(readRepoFile("src/ui/renderer/theme/__tests__/resolved-roles.json")) as Record<string, {
      roles: Record<string, string>; glass: Record<string, string>; plugin: Record<string, string>;
    }>;
    expect(Object.keys(pinned).sort()).toEqual(SCHEMES.map(({ id }) => id).sort());
    for (const scheme of SCHEMES) {
      const theme = resolveTheme(scheme);
      const all: Record<RoleName, string> = { ...theme.tokens, ...theme.surfaces };
      const roles = Object.fromEntries((Object.keys(ROLE_CLASS) as RoleName[]).filter((name) => ROLE_CLASS[name] !== "ground")
        .map((name) => [name, rgbHex(all[name])]));
      const glass = Object.fromEntries(Object.entries(theme.glassStatus).map(([name, value]) => [name, rgbHex(value)]));
      expect({ roles, glass, plugin: schemeToHostTokens(theme) }, scheme.id).toEqual(pinned[scheme.id]);
    }
  });
  it("lets a scheme theme no signal: the palette schema rejects the role", () => {
    const scheme = requireScheme("github-light");
    expect(() => resolveTheme({ ...scheme, terminal: { ...scheme.terminal, signal: "#00ff00" } as typeof scheme.terminal }))
      .toThrow("Invalid terminal palette for github-light: unknown signal");
  });
  it("measures red-green deficient distance the way the palette validator does", () => {
    expect(cvdDistance("#a3159e", "#0969da", "protan")).toBeCloseTo(0.13379, 5);
    expect(cvdDistance("#a3159e", "#0969da", "deutan")).toBeCloseTo(0.10191, 5);
    expect(cvdDistance("#90008c", "#00568a", "deutan")).toBeCloseTo(0.03192, 5);
  });
  it("gives the five depth recipes one layer layout, so a press or a selection can animate between them", () => {
    // box-shadow interpolates layer by layer only when each pair matches in inset-ness; otherwise it cuts.
    const css = readRepoFile("src/styles.css");
    const block = css.slice(css.indexOf("/* depth-recipes */"), css.indexOf("/* /depth-recipes */"));
    const layers = (name: string) => {
      const value = new RegExp(`${name}:([^;]+);`).exec(block)?.[1];
      if (!value) throw new Error(`${name} is not defined in the depth-recipes block`);
      const parts: string[] = [];
      let depth = 0, current = "";
      for (const char of value) {
        if (char === "(") depth++;
        if (char === ")") depth--;
        if (char === "," && depth === 0) { parts.push(current.trim()); current = ""; } else current += char;
      }
      parts.push(current.trim());
      return parts.map((part) => (part.startsWith("inset ") ? "inset" : "outer"));
    };
    const shape = layers("--depth-plane");
    expect(shape).toEqual(["outer", "outer", "outer", "inset", "inset"]);
    for (const name of ["--depth-raise", "--depth-sink", "--depth-sink-soft", "--depth-primary"]) expect(layers(name), name).toEqual(shape);
  });
  it("uses independently saved choices in system mode", () => {
    const appearance = { ...DEFAULT_APPEARANCE, darkScheme: "nord" as const, lightScheme: "one-light" as const };
    expect(resolveAppearanceScheme(appearance, true).id).toBe("nord");
    expect(resolveAppearanceScheme(appearance, false).id).toBe("one-light");
  });
  it("rejects unknown or opposite-mode scheme IDs", () => {
    expect(() => requireScheme("missing")).toThrow("Unknown color scheme");
    expect(() => resolveAppearanceScheme({ ...DEFAULT_APPEARANCE, darkScheme: "one-light" as never }, true)).toThrow("does not match mode");
  });
  it("throws when a scheme cannot provide readable text", () => {
    const scheme = SCHEMES[0]!;
    expect(() => resolveTheme({ ...scheme, terminal: { ...scheme.terminal, background: "#888888", foreground: "#777777" } })).toThrow("cannot reach required contrast");
  });
});
