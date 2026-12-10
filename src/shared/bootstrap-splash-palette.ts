// Shared by the main-process splash document, the renderer's appearance writer and the tests that measure them, without
// the splash module's main-process imports.

/** The wordmark and working dots, per shell. The splash test holds them to 3:1 on the glass surface. */
export const SPLASH_BRAND = { light: "#ef0b4c", dark: "#ff5b8f" } as const;
/** The least cover the splash's full-window glass surface gets, whatever the user's tint: its text and brand marks are measured on it.
 * `applyAppearance` writes it as `--glass-tint-floor`, which both the splash and the app's empty root read. */
export const SPLASH_GLASS_TINT_FLOOR = 0.85;
