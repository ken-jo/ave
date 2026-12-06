import type { Locator, Page } from "@playwright/test";

/**
 * A node that is leaving (a dialog held through its exit, a reorder ghost, a folding sidebar card) carries
 * `data-motion-exiting` (docs/DESIGN.md, Motion: locator hygiene). This selector suffix keeps a locator to the live ones,
 * so a dialog closing while the next one opens never makes a strict locator match twice.
 */
export const NOT_EXITING = ":not([data-motion-exiting]):not([data-motion-exiting] *)";

/** `getByTestId` for the live node only, from a page or inside a locator. Every `getByTestId` is this once
 * {@link excludeExitingTestIds} has run, which every e2e launch does. */
export function liveByTestId(root: Page | Locator, testId: string): Locator {
  return root.locator(`[data-testid=${JSON.stringify(testId)}]${NOT_EXITING}`);
}

/** Every node with the test id, leaving ones included: for a spec that asserts on an exit itself. */
export function anyByTestId(root: Page | Locator, testId: string): Locator {
  return root.locator(`[data-testid=${JSON.stringify(testId)}]`);
}

const PATCHED = Symbol.for("ave.e2e.liveTestIds");
interface TestIdRoot {
  getByTestId(testId: string | RegExp): Locator;
  locator(selector: string): Locator;
  [PATCHED]?: true;
}

/**
 * Make `getByTestId` skip leaving nodes by default, on every page, frame, locator and frame locator of this worker. Playwright
 * keeps one client class per kind, so patching the classes behind one page covers every page opened after it; `Page`
 * delegates to its main frame. A string id becomes the same exact `[data-testid="…"]` match plus {@link NOT_EXITING}; a
 * RegExp id keeps Playwright's own matcher.
 */
export function excludeExitingTestIds(page: Page): void {
  const kinds = [page.mainFrame(), page.locator(":root"), page.frameLocator(":root")]
    .map((instance) => Object.getPrototypeOf(instance) as TestIdRoot);
  for (const kind of kinds) {
    if (kind[PATCHED]) continue;
    const original = kind.getByTestId;
    kind.getByTestId = function getByTestId(this: TestIdRoot, testId: string | RegExp): Locator {
      return typeof testId === "string" ? this.locator(`[data-testid=${JSON.stringify(testId)}]${NOT_EXITING}`) : original.call(this, testId);
    };
    kind[PATCHED] = true;
  }
}
