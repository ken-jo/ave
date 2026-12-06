import type { Locator, Page } from "@playwright/test";

/**
 * A node that is leaving (a dialog held through its exit, a reorder ghost, a folding sidebar card) carries
 * `data-motion-exiting` (docs/DESIGN.md, Motion: locator hygiene). This selector suffix keeps a locator to the live ones,
 * so a dialog closing while the next one opens never makes a strict locator match twice.
 */
export const NOT_EXITING = ":not([data-motion-exiting]):not([data-motion-exiting] *)";

/** `getByTestId` for the live node only, from a page or inside a locator. */
export function liveByTestId(root: Page | Locator, testId: string): Locator {
  return root.locator(`[data-testid=${JSON.stringify(testId)}]${NOT_EXITING}`);
}
