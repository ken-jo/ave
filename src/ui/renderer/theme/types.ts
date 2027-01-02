import type { AppearanceSettings, AppearanceMode, AppearancePersistenceResult } from "../../../shared/appearance-settings.js";
import type { ThemeTokens, ThemeSurfaces } from "../../../shared/theme-tokens.js";

export type ResolvedShell = "light" | "dark";
interface TerminalPalette {
  background: string; foreground: string; cursor: string; selectionBackground: string;
  black: string; red: string; green: string; yellow: string; blue: string; magenta: string; cyan: string; white: string;
  brightBlack: string; brightRed: string; brightGreen: string; brightYellow: string; brightBlue: string; brightMagenta: string; brightCyan: string; brightWhite: string;
}
export interface ColorScheme {
  id: string;
  name: string;
  shell: ResolvedShell;
  terminal: TerminalPalette;
  /** The palette colour the app's text selection washes with, where `selectionBackground` is too close to the ground to be
   * seen at that strength. The terminal paints `selectionBackground` opaque under its own colours, so it keeps that one. */
  selection?: keyof TerminalPalette;
}
/** Renderer-only status colours for the glass sidebar, with paired ink for filled badges. */
export type GlassStatusTokens = Pick<ThemeTokens,
  // The meaning marks on the material (docs/DESIGN.md, Meaning colours): graphics, solved for the glass as well.
  "destructive-fill" | "warning-fill" | "success-fill" | "info-fill" |
  "destructive" | "destructive-foreground" | "warning" | "warning-foreground"
  | "success" | "success-foreground" | "info" | "info-foreground" | "emphasis"
  | "signal" | "signal-fill" | "signal-foreground">;
/** The see-through grounds of a selected and a hovered sidebar row on dark glass, each an HSL triple with its alpha. */
export interface GlassRowGrounds {
  selected: string;
  hover: string;
}
export interface ResolvedTheme {
  id: string;
  shell: ResolvedShell;
  terminal: ColorScheme["terminal"];
  tokens: ThemeTokens;
  surfaces: ThemeSurfaces;
  glassStatus: GlassStatusTokens;
  /** Null in a light scheme, whose opaque plate serves on glass too. */
  glassRows: GlassRowGrounds | null;
}
export interface ThemeContextValue {
  appearance: AppearanceSettings;
  mode: AppearanceMode;
  darkScheme: string;
  lightScheme: string;
  persistenceError: string | null;
  setMode: (mode: AppearanceMode) => Promise<AppearancePersistenceResult>;
  setScheme: (shell: ResolvedShell, id: string) => Promise<AppearancePersistenceResult>;
  /** Paint a glass tint now; `persist` also saves it. A slider previews on every step and persists when the drag ends. */
  setGlassTint: (tint: number, persist: boolean) => Promise<AppearancePersistenceResult>;
  resolved: ResolvedShell;
  scheme: ColorScheme;
  appliedTheme: ResolvedTheme;
  appliedRevision: number;
}
