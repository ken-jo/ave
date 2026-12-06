import { describe, it, expect } from "vitest";
import { SCHEMES, requireScheme } from "../schemes/index.js";
import { applyAppearance, contrastRatio, resolveTheme, resolveAppearanceScheme } from "../resolve-theme.js";
import { STATIC_DESIGN_TOKENS } from "../design-tokens.js";
import { schemeToHostTokens } from "../host-theme-tokens.js";
import { DARK_SCHEME_IDS, LIGHT_SCHEME_IDS, DEFAULT_APPEARANCE, DEFAULT_GLASS_TINT } from "../../../../shared/appearance-settings.js";
import { FONT_SIZE_SCALE_DEFAULT } from "../../../../shared/appearance-font.js";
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
  it("hands plugins the same letter-spacing the host's own type steps render", () => {
    const css = readRepoFile("src/styles.css");
    const host = schemeToHostTokens(resolveTheme(requireScheme(DEFAULT_APPEARANCE.lightScheme)));
    for (const step of ["micro", "caption", "body-sm", "body"]) {
      // A step without its own letter-spacing renders at the inherited normal spacing.
      const source = new RegExp(`--text-${step}--letter-spacing: var\\((--[a-z0-9-]+)\\);`).exec(css)?.[1] ?? "--type-tracking-normal";
      expect(host[`--ave-tracking-${step}`], step).toBe(STATIC_DESIGN_TOKENS[source as keyof typeof STATIC_DESIGN_TOKENS]);
    }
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
