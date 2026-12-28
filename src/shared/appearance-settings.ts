import { isZoomLevel, normalizeZoomLevel } from "./app-zoom.js";
import { normalizeLocale, type Locale } from "../i18n/locale.js";
import { FONT_SIZE_SCALE_VALUES, isValidFontFamilyOverride, type FontSizeScale, type AppearanceFontSettings } from "./appearance-font.js";

export const DARK_SCHEME_IDS = ["github-dark", "gruvbox-dark", "catppuccin-mocha", "tokyo-night", "nord"] as const;
export const LIGHT_SCHEME_IDS = ["github-light", "catppuccin-latte", "one-light", "solarized-light", "tokyo-night-day"] as const;
export type DarkSchemeId = (typeof DARK_SCHEME_IDS)[number];
export type LightSchemeId = (typeof LIGHT_SCHEME_IDS)[number];
export type AppearanceMode = "system" | "dark" | "light";
interface TerminalFontSettings { family: string; size: number; lineHeight: number }
export const TERMINAL_CURSOR_STYLES = ["block", "bar", "underline"] as const;
export type TerminalCursorStyle = (typeof TERMINAL_CURSOR_STYLES)[number];
/** How the user's own terminals behave. Read by every open terminal as it changes, except `shell`, which a terminal reads when its shell starts. */
export interface TerminalBehaviorSettings {
  /** Lines kept above the screen. */
  scrollback: number;
  cursorStyle: TerminalCursorStyle;
  /** macOS: Option sends Meta (Esc-prefixed) instead of composing a character. */
  optionAsMeta: boolean;
  /** Selecting text copies it. */
  copyOnSelect: boolean;
  /** How a pane chat delivers input while its agent command is running. */
  commandInput: "queue" | "immediate";
  /** Absolute path of the shell a new terminal starts; empty for the login shell. */
  shell: string;
}
const TERMINAL_SCROLLBACK_MIN = 1000;
const TERMINAL_SCROLLBACK_MAX = 100_000;
export const TERMINAL_SCROLLBACK_STEP = 1000;
export const DEFAULT_TERMINAL_BEHAVIOR: Readonly<TerminalBehaviorSettings> = Object.freeze({
  scrollback: 5000, cursorStyle: "block", optionAsMeta: false, copyOnSelect: false, commandInput: "queue", shell: "",
});
export function isTerminalScrollback(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= TERMINAL_SCROLLBACK_MIN && value <= TERMINAL_SCROLLBACK_MAX;
}
function isTerminalCursorStyle(value: unknown): value is TerminalCursorStyle {
  return typeof value === "string" && (TERMINAL_CURSOR_STYLES as readonly string[]).includes(value);
}
/** Empty (the login shell) or an absolute path in either platform's spelling. Whether a file is there and can be started is decided when a terminal starts it. */
export function isTerminalShellPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1024) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a path with a control character is refused, so the pattern names them.
  return value === "" || (/^(?:\/|[A-Za-z]:[\\/])/u.test(value) && !/[\u0000-\u001f\u007f]/u.test(value));
}
export interface AppearanceSettings {
  schemaVersion: 3;
  mode: AppearanceMode;
  darkScheme: DarkSchemeId;
  lightScheme: LightSchemeId;
  font?: AppearanceFontSettings;
  zoomLevel?: number;
  terminalFont: TerminalFontSettings;
  terminal: TerminalBehaviorSettings;
  language?: Locale;
  /** Percent card-colour cover over the system window material, 0–100 (0 = bare material, 100 = opaque). Absent = {@link DEFAULT_GLASS_TINT}. */
  glassTint?: number;
}
const DEFAULT_TERMINAL_FONT: Readonly<TerminalFontSettings> = Object.freeze({
  family: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", size: 12, lineHeight: 1.2,
});
export const DEFAULT_APPEARANCE: Readonly<AppearanceSettings> = Object.freeze({
  schemaVersion: 3, mode: "system", darkScheme: "github-dark", lightScheme: "github-light",
  terminalFont: DEFAULT_TERMINAL_FONT, terminal: DEFAULT_TERMINAL_BEHAVIOR, language: "en", zoomLevel: 0,
});
/**
 * One percent-cover value drives both shells: 0 leaves the system material bare,
 * 100 paints an opaque card, and the default covers forty percent. Glass sidebar
 * labels use full-strength foreground colours: tint 40 and above guarantees
 * body contrast of 4.5:1 and header/icon contrast of 3:1 over the material model
 * (dark neutral greys 0–140, light 168–255). Below 40 the user trades contrast
 * for transparency. Content surfaces stay opaque; the sidebar has no alpha floor.
 */
export const GLASS_TINT_MIN = 0;
export const GLASS_TINT_MAX = 100;
export const DEFAULT_GLASS_TINT = 40;

export function isGlassTint(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= GLASS_TINT_MIN && value <= GLASS_TINT_MAX;
}

/** The `--glass-tint-alpha`: clamped percent cover, independent of the shell. */
export function glassTintAlpha(tint: number): number {
  return Math.min(GLASS_TINT_MAX, Math.max(GLASS_TINT_MIN, tint)) / GLASS_TINT_MAX;
}

export function isAppearanceMode(value: unknown): value is AppearanceMode {
  return value === "system" || value === "dark" || value === "light";
}
export function isDarkSchemeId(value: unknown): value is DarkSchemeId {
  return typeof value === "string" && (DARK_SCHEME_IDS as readonly string[]).includes(value);
}
export function isLightSchemeId(value: unknown): value is LightSchemeId {
  return typeof value === "string" && (LIGHT_SCHEME_IDS as readonly string[]).includes(value);
}
export function isTerminalFontSize(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 8 && value <= 32;
}
export function isTerminalLineHeight(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 && value <= 2;
}

const TERMINAL_BEHAVIOR_FIELDS = {
  scrollback: isTerminalScrollback,
  cursorStyle: isTerminalCursorStyle,
  optionAsMeta: (value: unknown): value is boolean => typeof value === "boolean",
  copyOnSelect: (value: unknown): value is boolean => typeof value === "boolean",
  commandInput: (value: unknown): value is TerminalBehaviorSettings["commandInput"] => value === "queue" || value === "immediate",
  shell: isTerminalShellPath,
} satisfies { [Field in keyof TerminalBehaviorSettings]: (value: unknown) => value is TerminalBehaviorSettings[Field] };

/**
 * Take each valid field of `patch` into `target` and name each invalid one to `refuse`; a field the patch does not have is left alone. A patch
 * that is present and is not a set of fields at all (null, a string, a list) is refused as a whole, with `null` for the field: it is a broken
 * request or broken stored data, not an empty change.
 */
export function mergeTerminalBehavior(target: TerminalBehaviorSettings, patch: unknown, refuse: (field: keyof TerminalBehaviorSettings | null) => void): void {
  if (patch === undefined) return;
  if (!isAppearanceRecord(patch)) {
    refuse(null);
    return;
  }
  const fields = patch;
  for (const field of Object.keys(TERMINAL_BEHAVIOR_FIELDS) as Array<keyof TerminalBehaviorSettings>) {
    if (!(field in fields)) continue;
    if (TERMINAL_BEHAVIOR_FIELDS[field](fields[field])) (target as unknown as Record<string, unknown>)[field] = fields[field];
    else refuse(field);
  }
}

function isAppearanceRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Retire released bundle selections once; current settings keep only the curated scheme contract. */
export function normalizeAppearance(
  input: unknown,
  warn: (field: string) => void = (field) => console.warn(`Invalid appearance setting: ${field}`),
  systemLocale?: string,
): AppearanceSettings {
  const obj = isAppearanceRecord(input) ? input : {};
  const { language = systemLocale } = obj;
  const result: AppearanceSettings = {
    ...DEFAULT_APPEARANCE, terminalFont: { ...DEFAULT_APPEARANCE.terminalFont }, terminal: { ...DEFAULT_TERMINAL_BEHAVIOR },
    language: normalizeLocale(language),
  };
  result.zoomLevel = normalizeZoomLevel(obj.zoomLevel);
  if ("zoomLevel" in obj && !isZoomLevel(obj.zoomLevel)) warn("zoomLevel");
  const font = normalizeAppearanceFont(obj.font);
  if (font) result.font = font;
  if (obj.schemaVersion === 2) {
    if (obj.bundleId === "moonstone" || obj.bundleId === "gallery") result.mode = "light";
    return result;
  }
  if (input !== undefined && obj.schemaVersion !== 3) warn("schemaVersion");
  if (isAppearanceMode(obj.mode)) result.mode = obj.mode;
  else if ("mode" in obj) warn("mode");
  if (isDarkSchemeId(obj.darkScheme)) result.darkScheme = obj.darkScheme;
  else if ("darkScheme" in obj) warn("darkScheme");
  if (isLightSchemeId(obj.lightScheme)) result.lightScheme = obj.lightScheme;
  else if ("lightScheme" in obj) warn("lightScheme");
  const terminalFont = isAppearanceRecord(obj.terminalFont) ? obj.terminalFont : {};
  if (isValidFontFamilyOverride(terminalFont.family)) result.terminalFont.family = terminalFont.family;
  if (isTerminalFontSize(terminalFont.size)) result.terminalFont.size = terminalFont.size;
  if (isTerminalLineHeight(terminalFont.lineHeight)) result.terminalFont.lineHeight = terminalFont.lineHeight;
  mergeTerminalBehavior(result.terminal, obj.terminal, (field) => warn(field === null ? "terminal" : `terminal.${field}`));
  if (isGlassTint(obj.glassTint)) result.glassTint = obj.glassTint;
  else if ("glassTint" in obj) warn("glassTint");
  return result;
}

function normalizeAppearanceFont(input: unknown): AppearanceFontSettings | undefined {
  if (!isAppearanceRecord(input)) return undefined;
  const o = input;
  const out: AppearanceFontSettings = {};
  if (typeof o.family === "string") {
    if (o.family === "system") {
      out.family = "system";
    } else if (isValidFontFamilyOverride(o.family)) {
      out.family = o.family;
    }
  }
  if (typeof o.sizeScale === "number"
    && (FONT_SIZE_SCALE_VALUES as readonly number[]).includes(o.sizeScale)) {
    out.sizeScale = o.sizeScale as FontSizeScale;
  } else if (o.sizeScale === 1.25) {
    // Map the former largest font step to the new largest step rather than silently resetting it.
    out.sizeScale = FONT_SIZE_SCALE_VALUES[FONT_SIZE_SCALE_VALUES.length - 1]!;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A confirmed appearance write, including language, or a failure already exposed by its owning context. */
export type AppearancePersistenceResult = { ok: true } | { ok: false };
