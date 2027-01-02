import { DEFAULT_APPEARANCE } from "../shared/appearance-settings.js";
import type { ThemeTokens } from "../shared/theme-tokens.js";
import { resolveAppearanceScheme, resolveTheme } from "../ui/renderer/theme/resolve-theme.js";

const ROLES = [
  "background", "foreground", "muted", "muted-foreground", "border", "primary", "primary-foreground", "destructive-fill", "signal-fill",
] as const satisfies readonly (keyof ThemeTokens)[];

/** As in the app's stylesheet, which a page outside its windows cannot load. */
const HALO = "--signal-halo: 0 0 18px 2px hsl(var(--signal-fill) / 0.26);";

function roles(dark: boolean): string {
  const { tokens, surfaces } = resolveTheme(resolveAppearanceScheme({ ...DEFAULT_APPEARANCE, mode: "system" }, dark));
  return [HALO, `--surface: ${surfaces.surface};`, ...ROLES.map((role) => `--${role}: ${tokens[role]};`)].join(" ");
}

/** The colour roles of Ave's own light and dark themes under their own names, for a page outside the app's windows. */
const TAILNET_PAGE_COLOURS = `:root { color-scheme: light dark; ${roles(false)} }
@media (prefers-color-scheme: dark) { :root { ${roles(true)} } }`;

/** What the connected page and the pairing page share. */
export const TAILNET_PAGE_BASE_STYLE = `${TAILNET_PAGE_COLOURS}
  * { box-sizing: border-box; }
  body { margin: 0; background: hsl(var(--background)); color: hsl(var(--foreground)); font: 14px/1.45 system-ui, sans-serif; }
  h1 { margin: 0; font-size: 17px; }
  button, input, select, textarea { font: inherit; color: inherit; }
  button { min-block-size: 44px; padding: 6px 16px; border: 1px solid hsl(var(--border)); border-radius: 9px; background: hsl(var(--background)); font-size: 13px; font-weight: 500; cursor: pointer; }
  button:disabled { opacity: .55; cursor: default; }
  button.primary { border-color: transparent; background: hsl(var(--primary)); color: hsl(var(--primary-foreground)); }
  input, select, textarea { border: 1px solid hsl(var(--border)); border-radius: 9px; background: hsl(var(--background)); padding: 6px 12px; }
  input:not([type="radio"], [type="checkbox"], [type="file"]) { min-block-size: 44px; }
  :focus-visible { outline: 2px solid hsl(var(--primary)); outline-offset: 2px; }
  .muted { color: hsl(var(--muted-foreground)); }
  [hidden] { display: none !important; }
  /* A phone zooms into a smaller field and does not zoom back. */
  @media (pointer: coarse) { input, select, textarea { font-size: 16px; } }`;
