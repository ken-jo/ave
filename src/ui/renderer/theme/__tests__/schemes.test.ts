import { describe, it, expect } from "vitest";
import { SCHEMES, requireScheme } from "../schemes/index.js";
import { applyAppearance, CHART_MIN_DISTANCE, contrastRatio, oklabDistance, resolveTheme, resolveAppearanceScheme } from "../resolve-theme.js";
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
  foreground: "text", "card-foreground": "text", "popover-foreground": "text", "muted-foreground": "text",
  "message-user-fg": "text", "code-fg": "text", "link-fg": "text", "secondary-foreground": "text", "accent-foreground": "text",
  destructive: "text", warning: "text", success: "text", info: "text", emphasis: "text",
  "action-view": "text", "action-branch": "text", "action-compact": "text",
  "file-add-fg": "text", "file-delete-fg": "text", "file-modify-fg": "text", "file-session-fg": "text", "file-reference-fg": "text",
  "ui-line": "graphic", ring: "graphic", "focus-ring": "graphic",
  "chart-1": "graphic", "chart-2": "graphic", "chart-3": "graphic", "chart-4": "graphic", "chart-5": "graphic",
  primary: "ink", "primary-foreground": "ink", "destructive-foreground": "ink", "warning-foreground": "ink",
  "success-foreground": "ink", "info-foreground": "ink", "selection-bg": "ink", "selection-fg": "ink",
  "kbd-bg": "ink", "file-add-bg": "ink", "file-delete-bg": "ink", "file-modify-bg": "ink", "file-session-bg": "ink",
  "file-reference-bg": "ink", "file-selection-bg": "ink",
  border: "decorative", input: "decorative", "kbd-border": "decorative", "code-border": "decorative",
  "border-subtle": "decorative", "border-strong": "decorative", "scrollbar-thumb": "decorative", "scrollbar-track": "decorative",
  overlay: "decorative",
} as const satisfies Record<RoleName, "ground" | "text" | "graphic" | "ink" | "decorative">;
const ROLE_FLOOR = { text: 4.5, graphic: 3 } as const;
/** Text on one specific fill: [ink, fill]. */
const INK_PAIRS = [
  ["primary-foreground", "primary"], ["destructive-foreground", "destructive"], ["warning-foreground", "warning"],
  ["success-foreground", "success"], ["info-foreground", "info"], ["selection-fg", "selection-bg"],
  ["foreground", "kbd-bg"], ["muted-foreground", "kbd-bg"], ["foreground", "file-selection-bg"],
  ["file-add-fg", "file-add-bg"], ["file-delete-fg", "file-delete-bg"], ["file-modify-fg", "file-modify-bg"],
  ["file-session-fg", "file-session-bg"], ["file-reference-fg", "file-reference-bg"],
] as const satisfies readonly (readonly [RoleName, RoleName])[];
/** Decorative pairs that must still be told apart from their ground. */
const DECORATIVE_PAIRS = [
  ["border", "background"], ["input", "background"], ["kbd-border", "kbd-bg"], ["code-border", "code-bg"],
  ["border-subtle", "background"], ["border-strong", "background"], ["scrollbar-thumb", "scrollbar-track"],
] as const satisfies readonly (readonly [RoleName, RoleName])[];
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
      const card = rgbHex(theme.tokens.card);
      const tones = ["destructive", "warning", "success", "info", "emphasis"] as const;
      const [minimumMaterial, maximumMaterial] = scheme.shell === "dark" ? [0, 140] as const : [168, 255] as const;
      for (const tone of tones) {
        expect(rgbHex(theme.glassStatus[tone]), tone).not.toBe(rgbHex(theme.tokens.foreground));
      }
      for (let tint = DEFAULT_GLASS_TINT; tint <= 100; tint++) {
        for (let material = minimumMaterial; material <= maximumMaterial; material++) {
          const blended = `#${[1, 3, 5].map((offset) => Math.round(
            Number.parseInt(card.slice(offset, offset + 2), 16) * tint / 100 + material * (1 - tint / 100),
          ).toString(16).padStart(2, "0")).join("")}`;
          for (const tone of tones) {
            // The same status tokens colour text, child icons, borders and dots.
            expect(contrastRatio(rgbHex(theme.glassStatus[tone]), blended), `${tone} at ${tint}% over grey ${material}`).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
      for (const tone of ["destructive", "warning", "success", "info"] as const) {
        const color = rgbHex(theme.glassStatus[tone]);
        expect(contrastRatio(rgbHex(theme.glassStatus[`${tone}-foreground`]), color), `${tone} badge ink`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(color, card), `${tone} status-dot ring`).toBeGreaterThanOrEqual(3);
      }
    });
    it(`${scheme.id} keeps full-strength glass labels readable from the default tint upward`, () => {
      const { tokens } = resolveTheme(scheme);
      const foreground = rgbHex(tokens.foreground);
      const card = rgbHex(tokens.card);
      const [minimumMaterial, maximumMaterial] = scheme.shell === "dark" ? [0, 140] as const : [168, 255] as const;
      for (let tint = DEFAULT_GLASS_TINT; tint <= 100; tint++) {
        for (let material = minimumMaterial; material <= maximumMaterial; material++) {
          const blended = `#${[1, 3, 5].map((offset) => Math.round(
            Number.parseInt(card.slice(offset, offset + 2), 16) * tint / 100 + material * (1 - tint / 100),
          ).toString(16).padStart(2, "0")).join("")}`;
          const ratio = contrastRatio(foreground, blended);
          expect(ratio, `${tint}% over grey ${material}: body text`).toBeGreaterThanOrEqual(4.5);
          expect(ratio, `${tint}% over grey ${material}: headers and icons`).toBeGreaterThanOrEqual(3);
        }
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
        ["muted", "muted-foreground", 4.5], ["message-user-bg", "message-user-fg", 4.5], ["selection-bg", "selection-fg", 4.5],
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
    it(`${scheme.id} keeps every pair of chart marks apart`, () => {
      const { tokens } = resolveTheme(scheme);
      const marks = (["chart-1", "chart-2", "chart-3", "chart-4", "chart-5"] as const).map((name) => [name, rgbHex(tokens[name])] as const);
      for (const [i, [a, colorA]] of marks.entries()) {
        for (const [b, colorB] of marks.slice(i + 1)) {
          expect(oklabDistance(colorA, colorB), `${a} vs ${b}`).toBeGreaterThanOrEqual(CHART_MIN_DISTANCE);
        }
      }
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
