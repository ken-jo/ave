import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FontSizeScale } from "../../../src/shared/appearance-font.js";
import { openInlineSettings } from "./inline-settings.js";
import { buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron } from "./seeded-electron.js";

// Concentric corners (docs/DESIGN.md, Shape): an inner corner is the outer radius minus the border and the gap between
// them. The exception is a gap of at least the outer radius, or a result at or below zero: there the inner element keeps
// a small radius of its own, which may never be rounder than the container. The probe measures each corner the way the
// audit did: the gap is the smaller of the corner's two insets inside the container's border.

type Corner = "TL" | "TR" | "BL" | "BR";
interface Pair {
  name: string;
  scale: number;
  corner: Corner;
  outer: number;
  border: number;
  gap: number;
  actual: number;
  expected: number;
  exception: boolean;
  /** Measured for the table, not held to the rule (see the call). */
  reportOnly?: boolean;
}

const SCALES = [0.875, 1, 1.125] as const;
const OUT = process.env.AVE_RADIUS_PROBE_OUT;
// Optional: the audit's whole-page sweep script, run unchanged in every measured state and saved beside the pairs.
const SWEEP = process.env.AVE_RADIUS_SWEEP_SCRIPT;

async function setScale(page: Page, scale: FontSizeScale) {
  await page.evaluate((sizeScale) => window.aveApi.updateSettings({ appearance: { font: { sizeScale } } }), scale);
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--ave-font-size-scale").trim())).toBe(String(scale));
}

/** One corner of `child` against the container `anchor` (a selector resolved from the child with `closest`, or globally). */
async function measure(page: Page, name: string, scale: number, child: string, anchor: string, corners: readonly Corner[]): Promise<Pair[]> {
  const rows = await page.evaluate(({ child, anchor, corners }) => {
    const element = document.querySelector(child);
    if (!element) throw new Error(`No element for ${child}`);
    const container = element.parentElement?.closest(anchor) ?? document.querySelector(anchor);
    if (!container) throw new Error(`No container ${anchor} for ${child}`);
    const inner = element.getBoundingClientRect();
    const outer = container.getBoundingClientRect();
    const own = getComputedStyle(element);
    const host = getComputedStyle(container);
    const px = (value: string) => parseFloat(value) || 0;
    const radius = (style: CSSStyleDeclaration, key: string, box: DOMRect) => Math.min(px(style.getPropertyValue(key)), Math.min(box.width, box.height) / 2);
    const keys = {
      TL: ["border-top-left-radius", "border-top-width", "border-left-width"],
      TR: ["border-top-right-radius", "border-top-width", "border-right-width"],
      BL: ["border-bottom-left-radius", "border-bottom-width", "border-left-width"],
      BR: ["border-bottom-right-radius", "border-bottom-width", "border-right-width"],
    } as const;
    return corners.map((corner) => {
      const [radiusKey, edgeY, edgeX] = keys[corner];
      const by = px(host.getPropertyValue(edgeY));
      const bx = px(host.getPropertyValue(edgeX));
      const insetX = corner.endsWith("L") ? inner.left - (outer.left + bx) : (outer.right - bx) - inner.right;
      const insetY = corner.startsWith("T") ? inner.top - (outer.top + by) : (outer.bottom - by) - inner.bottom;
      return {
        corner,
        outer: radius(host, radiusKey, outer),
        border: Math.max(bx, by),
        gap: Math.min(insetX, insetY),
        actual: radius(own, radiusKey, inner),
      };
    });
  }, { child, anchor, corners });
  return rows.map((row) => {
    const expected = row.outer - row.border - row.gap;
    const round = (value: number) => Math.round(value * 100) / 100;
    return {
      name,
      scale,
      corner: row.corner,
      outer: round(row.outer),
      border: row.border,
      gap: round(row.gap),
      actual: round(row.actual),
      expected: round(expected),
      exception: expected <= 0 || row.gap >= row.outer,
    };
  });
}

/**
 * `rounded-nested` reads `--r-outer`/`--r-pad` from its container and draws square without them, so every one on the
 * page must have resolved to a real corner.
 */
async function nestedResolved(page: Page, state: string) {
  const square = await page.evaluate(() => [...document.querySelectorAll(".rounded-nested")]
    .filter((element) => element.getBoundingClientRect().width > 0 && parseFloat(getComputedStyle(element).borderTopLeftRadius) <= 0)
    .map((element) => element.closest("[data-testid]")?.getAttribute("data-testid") ?? element.tagName));
  expect.soft(square, `${state}: rounded-nested outside a container that declares --r-outer/--r-pad`).toEqual([]);
}

async function sweep(page: Page, file: string) {
  if (!OUT || !SWEEP) return;
  const result = await page.evaluate(readFileSync(SWEEP, "utf8"));
  writeFileSync(join(OUT, file), `${JSON.stringify(result, null, 1)}\n`);
}

function check(pairs: Pair[]) {
  for (const pair of pairs) {
    if (pair.reportOnly) continue;
    const label = `${pair.name} ${pair.corner} @${pair.scale}: actual ${pair.actual}, expected ${pair.expected} (R ${pair.outer}, b ${pair.border}, gap ${pair.gap})`;
    if (pair.exception) {
      expect.soft(pair.actual, `${label} keeps a radius of its own`).toBeGreaterThan(0);
      expect.soft(pair.actual, `${label} is never rounder than its container`).toBeLessThanOrEqual(pair.outer + 0.01);
    } else {
      expect.soft(Math.abs(pair.actual - pair.expected), label).toBeLessThanOrEqual(1);
    }
  }
}

async function capture(page: Page, file: string, selector: string, pad = 24) {
  if (!OUT) return;
  const box = await page.locator(selector).first().boundingBox();
  if (!box) return;
  const view = page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  await page.screenshot({
    path: join(OUT, file),
    clip: { x, y, width: Math.min(view.width - x, box.width + pad * 2), height: Math.min(view.height - y, box.height + pad * 2) },
  });
}

test("inner corners stay concentric with their container at the small and large type scales", async () => {
  test.setTimeout(240_000);
  if (OUT) mkdirSync(OUT, { recursive: true });
  // The startup splash, once, as evidence it is untouched: its document carries its own inline styles, no radius token.
  let splash: Promise<unknown> = Promise.resolve();
  const context = await launchSeededElectron({
    ...(OUT ? { onLaunched: (launched: ElectronApplication) => {
      splash = launched.firstWindow().then((first) => first.screenshot({ path: join(OUT, "splash.png") })).catch(() => undefined);
    } } : {}),
    historyRows: [{ role: "user", content: "Concentric corners" }],
    sessionTitle: "Concentric corners",
    settings: { ...buildLlmSettings(), system: { sidebarState: "expanded" } },
  });
  const pairs: Pair[] = [];
  try {
    const { page, app } = context;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await setWindowSize(app, 1243, 768);
    await splash;
    await expect(page.getByTestId("composer-frame")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("sidebar-card")).toBeVisible();

    for (const scale of SCALES) {
      await setScale(page, scale);
      const tag = String(scale).replace(".", "");
      // Shell cards: the pane header band's buttons and the sidebar card's header.
      // The rail's buttons and the card's rows are not concentric: they share the md corner of the conversation rows.
      const md = await page.evaluate(() => {
        const probe = document.body.appendChild(Object.assign(document.createElement("div"), { className: "rounded-md" }));
        const radius = parseFloat(getComputedStyle(probe).borderTopLeftRadius);
        probe.remove();
        return radius;
      });
      for (const [name, child, card, corners] of [
        ["rail first button", "sidebar-project-button", "sidebar-rail", ["TL", "TR"]],
        ["rail launcher", "sidebar-new-chat", "sidebar-rail", ["TL"]],
        ["rail last button", "sidebar-settings", "sidebar-rail", ["BL", "BR"]],
        ["sidebar project home", "sidebar-project-home", "sidebar-card", ["TL", "BL"]],
      ] as const) {
        for (const pair of await measure(page, name, scale, `[data-testid="${child}"]`, `[data-testid="${card}"]`, corners)) {
          expect.soft(Math.abs(pair.actual - md), `${name} ${pair.corner} @${scale}: actual ${pair.actual}, md ${md}`).toBeLessThanOrEqual(0.01);
          pairs.push({ ...pair, reportOnly: true });
        }
      }
      pairs.push(...await measure(page, "pane header last button", scale, '[data-testid="pane-header"] button:last-of-type', '[data-testid="pane"]', ["TL", "TR"]));
      pairs.push(...await measure(page, "sidebar collapse toggle", scale, '[data-testid="sidebar-collapse-toggle"]', '[data-testid="sidebar-card"]', ["TL", "TR"]));
      pairs.push(...await measure(page, "sidebar project header", scale, '[data-testid="sidebar-project-header"]', '[data-testid="sidebar-card"]', ["TL"]));
      // The composer box and the button in its corner, the action row's first.
      pairs.push(...await measure(page, "composer slash trigger", scale, '[data-testid="slash-picker-trigger"]', '[data-testid="composer-frame"]', ["BL"]));
      // The second button of the action row, the same 26px box: its corner is not the box's corner, so it is reported,
      // not asserted.
      pairs.push(...(await measure(page, "composer attach", scale, '[data-testid="iab-attach-button"]', '[data-testid="composer-frame"]', ["BL"])).map((pair) => ({ ...pair, reportOnly: true })));
      await nestedResolved(page, `main @${scale}`);
      await sweep(page, `sweep-main-${tag}.json`);
      await page.getByTestId("sidebar-project-home").hover();
      await capture(page, `rail-${tag}.png`, '[data-testid="sidebar-rail"]', 8);
      await capture(page, `sidebar-${tag}.png`, '[data-testid="sidebar-card"]', 8);
      await capture(page, `composer-${tag}.png`, '[data-testid="composer-frame"]', 12);

      // Tabs: the memory view's list.
      await page.getByTestId("sidebar-memory").click();
      const tablist = page.locator('[role="tablist"]').first();
      await expect(tablist).toBeVisible({ timeout: 15_000 });
      pairs.push(...await measure(page, "tabs trigger", scale, '[role="tablist"] [role="tab"][data-state="active"]', '[role="tablist"]', ["TL", "BL"]));
      await nestedResolved(page, `memory @${scale}`);
      await sweep(page, `sweep-memory-${tag}.json`);
      await capture(page, `tabs-${tag}.png`, '[role="tablist"]');

      // Segmented: the appearance tab's type-scale control, plate and checked option.
      await openInlineSettings(app, page, "appearance");
      const segmented = page.getByTestId("font-size-scale");
      await expect(segmented).toBeVisible({ timeout: 15_000 });
      await segmented.scrollIntoViewIfNeeded();
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="font-size-scale"] [data-selection-plate]') as Element).visibility)).toBe("visible");
      pairs.push(...await measure(page, "segmented plate", scale, '[data-testid="font-size-scale"] [data-selection-plate]', '[data-testid="font-size-scale"]', ["TL", "TR", "BL", "BR"]));
      await nestedResolved(page, `appearance @${scale}`);
      await capture(page, `segmented-${tag}.png`, '[data-testid="font-size-scale"]');

      // Dropdown: the LLM tab's add-provider menu.
      await openInlineSettings(app, page, "llm");
      await page.getByTestId("llm-tab:add-provider").click();
      const item = page.locator('[role="menu"] [role="menuitem"]').first();
      await expect(item).toBeVisible();
      await item.hover();
      pairs.push(...await measure(page, "dropdown item", scale, '[role="menu"] [role="menuitem"]', '[role="menu"]', ["TL", "TR"]));
      await nestedResolved(page, `menu @${scale}`);
      await sweep(page, `sweep-menu-${tag}.json`);
      await capture(page, `dropdown-${tag}.png`, '[role="menu"]');
      // Select: the wire select of an openai-compatible draft, which the menu adds.
      const compatible = page.getByTestId("llm-tab:add-provider-item:openai-compatible");
      if (await compatible.count()) await compatible.click();
      else await page.keyboard.press("Escape");
      await expect(page.locator('[role="menu"]')).toHaveCount(0);
      const draft = page.getByTestId("llm-tab:connection:openai-compatible");
      const trigger = draft.getByTestId("llm-tab:custom-wire");
      await trigger.scrollIntoViewIfNeeded();
      await trigger.click();
      const option = page.locator('[data-slot="select-content"] [role="option"]').first();
      await expect(option).toBeVisible();
      await option.hover();
      // Radix scrolls the chosen option into view, sideways too: the viewport is the trigger's width inside a padded panel.
      // Measure the list at rest, scrolled to its start.
      await page.evaluate(() => {
        for (const element of document.querySelectorAll('[data-slot="select-content"], [data-slot="select-content"] *')) {
          element.scrollTop = 0;
          element.scrollLeft = 0;
        }
      });
      pairs.push(...await measure(page, "select item", scale, '[data-slot="select-content"] [role="option"]', '[data-slot="select-content"]', ["TL", "TR"]));
      await nestedResolved(page, `select @${scale}`);
      await sweep(page, `sweep-select-${tag}.json`);
      await capture(page, `select-${tag}.png`, '[data-slot="select-content"]');
      await page.keyboard.press("Escape");
      await expect(page.locator('[data-slot="select-content"]')).toHaveCount(0);

      // Back to the conversation for the next scale.
      await page.getByTestId("sidebar-new-chat").click();
      await expect(page.getByTestId("composer-frame")).toBeVisible();
    }
    check(pairs);
  } finally {
    if (OUT) writeFileSync(join(OUT, "pairs.json"), `${JSON.stringify(pairs, null, 1)}\n`);
    await teardownSeededElectron(context);
  }
});
