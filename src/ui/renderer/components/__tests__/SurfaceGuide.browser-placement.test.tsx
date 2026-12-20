import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TOUR_STATE } from "../../../../shared/tour-contract.js";
import { GuideCue } from "../../onboarding/GuideCue.js";
import { guideAnchor } from "../../onboarding/surface-guides.js";
import type { AveApi } from "../../types.js";
import { BrowserSurfaceTools } from "../BrowserSurfaceTools.js";
import { SurfaceGuideHost } from "../SurfaceGuide.js";
import { autoTipControls, flushOnboardingWork as flush } from "../../../../../test/renderer/helpers.js";

interface Box { left: number; top: number; right: number; bottom: number }
interface Layout { window: { width: number; height: number }; panes: Box[] }

const ADDRESS_ROW = 36;
const TOOLBAR = 28;
const CARD = { width: 320, height: 156 };
const CARD_MARGIN = 8;

// Pane rects of the browser surface. 900x800 matches the reported overlap (card at x 449, y 142).
const LAYOUTS: Record<string, Layout> = {
  "1360x800 pane": { window: { width: 1360, height: 800 }, panes: [{ left: 441, top: 74, right: 1196, bottom: 776 }] },
  "900x800 pane": { window: { width: 900, height: 800 }, panes: [{ left: 441, top: 74, right: 736, bottom: 776 }] },
  "360x600 side panel": { window: { width: 360, height: 600 }, panes: [{ left: 0, top: 40, right: 360, bottom: 580 }] },
  "1360x800 split": {
    window: { width: 1360, height: 800 },
    panes: [{ left: 441, top: 74, right: 818, bottom: 776 }, { left: 818, top: 74, right: 1196, bottom: 776 }],
  },
};

function paneOf(layout: Layout, index: number): Box {
  const pane = layout.panes[index];
  if (!pane) throw new Error(`No pane ${index}`);
  return pane;
}

const isCard = (element: Element) => element.getAttribute("data-testid") === "surface-guide";

/** A column of fixed-height chrome rows above a page slot that takes what is left, as the browser panes lay out. */
function heightOf(element: Element, pane: Box): number {
  if (isCard(element)) return CARD.height;
  if (element.hasAttribute("hidden")) return 0;
  if (element.hasAttribute("data-test-page")) {
    const siblings = element.parentElement?.children ?? [];
    const above = [...siblings].filter((sibling) => sibling !== element).reduce((sum, sibling) => sum + heightOf(sibling, pane), 0);
    return Math.max(0, pane.bottom - pane.top - above);
  }
  if (element.getAttribute("data-testid") === "browser-control-toolbar") return TOOLBAR;
  if (element.hasAttribute("data-test-address")) return ADDRESS_ROW;
  let sum = 0;
  for (const child of element.children) sum += heightOf(child, pane) + (isCard(child) ? CARD_MARGIN : 0);
  return sum;
}

function boxIn(element: Element, layout: Layout): Box {
  const paneElement = element.closest("[data-test-pane]");
  if (!paneElement) return { left: 0, top: 0, right: layout.window.width, bottom: layout.window.height };
  const pane = paneOf(layout, Number(paneElement.getAttribute("data-test-pane")));
  const parentElement = element.parentElement;
  if (element === paneElement || !parentElement) return pane;
  const parent = boxIn(parentElement, layout);
  let top = parent.top;
  for (const sibling of parentElement.children) {
    if (sibling === element) break;
    top += heightOf(sibling, pane) + (isCard(sibling) ? CARD_MARGIN : 0);
  }
  if (isCard(element)) {
    const left = parent.left + CARD_MARGIN;
    return { left, top, right: left + Math.min(CARD.width, parent.right - parent.left - 2 * CARD_MARGIN), bottom: top + CARD.height };
  }
  return { left: parent.left, top, right: parent.right, bottom: top + heightOf(element, pane) };
}

/** Where the card is drawn: in the pane's own flow, or where the popper translated its wrapper on the window. */
function cardBox(card: HTMLElement, layout: Layout): Box {
  const wrapper = card.closest<HTMLElement>("[data-radix-popper-content-wrapper]");
  if (!wrapper) return boxIn(card, layout);
  const match = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(wrapper.style.transform);
  if (!match) throw new Error(`The popper has not placed the card: ${wrapper.style.transform}`);
  const left = Number(match[1]);
  const top = Number(match[2]);
  return { left, top, right: left + CARD.width, bottom: top + CARD.height };
}

function stubLayout(layout: Layout) {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(layout.window.width);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(layout.window.height);
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(layout.window.width);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(layout.window.height);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const box = isCard(this) && this.closest("[data-radix-popper-content-wrapper]")
      ? { left: 0, top: 0, right: CARD.width, bottom: CARD.height }
      : boxIn(this, layout);
    const width = box.right - box.left;
    const height = box.bottom - box.top;
    return { x: box.left, y: box.top, ...box, width, height, toJSON: () => ({}) } as DOMRect;
  });
}

function BrowserPane({ index, backgroundTab = false }: { index: number; backgroundTab?: boolean }) {
  return (
    <div data-test-pane={index} className="flex flex-col">
      <GuideCue lesson="browser-tab-v1" shown surfaceKey={`browser:${index}`} />
      {backgroundTab ? (
        <div hidden data-testid="background-tab">
          <BrowserSurfaceTools api={{} as AveApi} tabId={`background-${index}`} onOpenUrl={vi.fn()} />
        </div>
      ) : null}
      <form data-test-address {...guideAnchor("browser-address")} />
      <BrowserSurfaceTools api={{} as AveApi} tabId={`tab-${index}`} onOpenUrl={vi.fn()} />
      <div data-test-page data-testid={`page-${index}`} />
    </div>
  );
}

const intersects = (a: Box, b: Box) =>
  Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

async function renderPanes(layout: Layout, backgroundTab = false) {
  stubLayout(layout);
  render(
    <>
      <main>{layout.panes.map((pane, index) => <BrowserPane key={pane.left} index={index} backgroundTab={backgroundTab} />)}</main>
      <SurfaceGuideHost tourState={DEFAULT_TOUR_STATE} autoReady replay={null} autoTip={autoTipControls()}
        record={vi.fn()} onOpenDestination={vi.fn()} />
    </>,
  );
  await flush();
  await flush();
}

describe("Browser surface guide placement", () => {
  it.each(Object.entries(LAYOUTS))("stays clear of every page at %s", async (_name, layout) => {
    await renderPanes(layout);
    const card = screen.getByTestId("surface-guide");
    expect(card.getAttribute("data-guide-lesson")).toBe("browser-tab-v1");
    const placed = cardBox(card, layout);
    for (const page of screen.getAllByTestId(/^page-/)) {
      expect(intersects(placed, boxIn(page, layout)), `${page.dataset.testid} under the card`).toBe(false);
    }
    // Inside its own pane, below the controls it explains.
    const pane = paneOf(layout, 0);
    expect(placed.left).toBeGreaterThanOrEqual(pane.left);
    expect(placed.right).toBeLessThanOrEqual(pane.right);
    expect(placed.top).toBeGreaterThanOrEqual(boxIn(screen.getAllByTestId("browser-control-toolbar")[0] ?? document.body, layout).bottom);
  });

  it("docks in the tab on screen, not in a background tab's chrome in the same surface", async () => {
    const layout = LAYOUTS["900x800 pane"];
    if (!layout) throw new Error("No 900x800 layout");
    await renderPanes(layout, true);
    const card = screen.getByTestId("surface-guide");
    expect(card.closest("[data-guide-dock]")).not.toBeNull();
    expect(screen.getByTestId("background-tab").contains(card)).toBe(false);
  });
});
