// Shared by the main-process splash document and the tests that measure it, without the splash module's main-process
// imports.

/** The wordmark and working dots, per shell. The splash test holds them to 3:1 on the opaque ground (no material, or
 * reduced transparency). On the bare glass material they carry no ratio: the wordmark is a logotype, which WCAG 1.4.3
 * exempts, and the dots are decorative because the status line carries the same information. */
export const SPLASH_BRAND = { light: "#ef0b4c", dark: "#ff5b8f" } as const;
