/** Shell width chooses whether the list beside the rail overlays the content or pushes it; dismissal returns focus to the band's
 * unfold button. The rail stays in both. */
import "../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { renderApp } from "../../../../test/renderer/render-app.js";
import { COLLAPSED_RAIL_RESERVE } from "../../../shared/shell-geometry.js";
import { SIDEBAR_DEFAULT_WIDTH } from "../../../shared/side-panel.js";

/** jsdom has no layout or OS lights, so these are the x where a pane header's content starts in a real window (shell-pane-alignment.spec.ts
 * measures them): rail edge 60 / list card edge 296, plus the shared 4px card gap and the header's 8px padding. Written
 * as numbers so a drift in the shared constants fails here instead of being recomputed. */
const COLLAPSED_BAND_LEAD = "72px";
const EXPANDED_BAND_LEAD = "308px";
const EXPANDED_MAIN_RESERVE = `calc(${COLLAPSED_RAIL_RESERVE + SIDEBAR_DEFAULT_WIDTH}px + var(--shell-card-half-gap))`;

/** The two classes that put the title on the band lead's line; a change to either must move the lead with it. */
function expectTitleInsetClasses(main: HTMLElement) {
  expect(main.querySelector('[data-testid^="pane-cell:"]')).toHaveClass("p-(--shell-card-half-gap)");
  expect(main.querySelector('[data-testid="pane-header"]')).toHaveClass("px-(--chrome-gap)");
}

/** The fold button: in the list's header while the list shows, first in the band once it is folded. */
function currentToggle(container: HTMLElement): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-collapse-toggle"]');
  expect(el).not.toBeNull();
  return el!;
}

async function mountShell(container: HTMLElement) {
  const toggle = await waitFor(() => currentToggle(container));
  const aside = container.querySelector('[data-testid="primary-sidebar"]') as HTMLElement;
  const main = container.querySelector("main") as HTMLElement;
  const band = container.querySelector('[data-testid^="custom-titlebar"]') as HTMLElement;
  expect(aside).toBeTruthy();
  expect(main).toBeTruthy();
  expect(band).toBeTruthy();
  // One explicit shrinkable column: a wide band row cannot widen the shell and push the panes past the window.
  expect(container.querySelector('[data-testid="app-shell"]')).toHaveClass("grid-cols-[minmax(0,1fr)]");
  expect(band).toHaveClass("min-w-0");
  return { toggle, aside, main, band };
}

function expectCollapsedGeometry(main: HTMLElement, band: HTMLElement) {
  expect(main.classList.contains("pl-(--shell-content-lead)")).toBe(true);
  expect(main.querySelector('[data-testid="pane-row"]')).toHaveClass("pl-0");
  expect(main.style.paddingLeft).toBe("");
  expect(band.style.paddingLeft).toBe(COLLAPSED_BAND_LEAD);
  expectTitleInsetClasses(main);
}

describe("App sidebar overlay", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([false, true])("keeps keyboard focus inside the overlay when shift is %s", async (shift) => {
    const user = userEvent.setup();
    const view = await renderApp({
      hasApiKey: true, shellWidth: 360, canvasWidth: 360,
      settings: { system: { sidebarState: "expanded", sidebarWidth: 480 } },
    });
    const { aside } = await mountShell(view.container);
    await waitFor(() => expect(aside.getAttribute("data-sidebar-overlay")).toBe("true"));
    // Only the list overlays; the rail beside it is outside the trap.
    const card = view.container.querySelector('[data-testid="sidebar-card"]') as HTMLElement;
    const controls = [...card.querySelectorAll<HTMLElement>("button, [tabindex]")].filter((element) => element.tabIndex >= 0);
    const first = controls[0]!;
    const last = controls.at(-1)!;
    expect(first).toBeTruthy();
    expect(last).not.toBe(first);
    (shift ? first : last).focus();
    await user.tab({ shift });
    expect(document.activeElement).toBe(shift ? last : first);
    expect(card.contains(document.activeElement)).toBe(true);
  });

  it("lets an open dialog own Escape while the sidebar remains expanded", async () => {
    const view = await renderApp({ hasApiKey: true, shellWidth: 500, canvasWidth: 500, settings: { system: { sidebarState: "expanded" } } });
    const { aside } = await mountShell(view.container);
    await waitFor(() => expect(aside.getAttribute("data-sidebar-overlay")).toBe("true"));
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const button = document.createElement("button");
    dialog.append(button);
    document.body.append(dialog);
    try {
      button.focus();
      await act(async () => { fireEvent.keyDown(button, { key: "Escape" }); });
      expect(aside.getAttribute("data-sidebar-overlay")).toBe("true");
      expect(document.activeElement).toBe(button);
    } finally {
      dialog.remove();
    }
  });

  it("starts folded to the rail on a narrow shell nobody chose a state for, so nothing covers the content", async () => {
    const { container } = await renderApp({ hasApiKey: true, shellWidth: 500, canvasWidth: 500 });
    const { aside, main, band } = await mountShell(container);
    // The shell's width is measured after the first paint; once it is, the list folds.
    await waitFor(() => expect(currentToggle(container).getAttribute("aria-pressed")).toBe("false"));
    expect(aside.hasAttribute("data-sidebar-overlay")).toBe(false);
    expect(main.hasAttribute("data-sidebar-overlay")).toBe(false);
    expectCollapsedGeometry(main, band);
  });

  it("expanding the sidebar on a narrow shell floats the card over the tile", async () => {
    const { container } = await renderApp({ hasApiKey: true, shellWidth: 500, canvasWidth: 500 });
    const { aside, main, band } = await mountShell(container);
    expect(aside.hasAttribute("data-sidebar-overlay")).toBe(false);
    expectCollapsedGeometry(main, band);
    await act(async () => { fireEvent.click(currentToggle(container)); });
    await waitFor(() => expect(aside.getAttribute("data-sidebar-overlay")).toBe("true"));
    expect(main.getAttribute("data-sidebar-overlay")).toBe("true");
    const card = container.querySelector('[data-testid="sidebar-card"]') as HTMLElement;
    expect(card.getAttribute("data-surface")).toBe("card");
    expect(card.style.width).toBe(`${SIDEBAR_DEFAULT_WIDTH}px`);
    expectCollapsedGeometry(main, band);
    expect(card.contains(document.activeElement)).toBe(true);
  });

  it("Escape collapses the narrow overlay and hands focus back to the toggle", async () => {
    const { container } = await renderApp({ hasApiKey: true, shellWidth: 500, canvasWidth: 500, settings: { system: { sidebarState: "expanded" } } });
    const { aside, main, band } = await mountShell(container);
    await waitFor(() => expect(aside.getAttribute("data-sidebar-overlay")).toBe("true"));
    await act(async () => { fireEvent.keyDown(document, { key: "Escape" }); });
    await waitFor(() => expect(aside.hasAttribute("data-sidebar-overlay")).toBe(false));
    const unfold = currentToggle(container);
    expect(unfold.getAttribute("aria-pressed")).toBe("false");
    expect(band.contains(unfold)).toBe(true);
    expect(main.hasAttribute("data-sidebar-overlay")).toBe(false);
    expectCollapsedGeometry(main, band);
    expect(document.activeElement).toBe(unfold);
  });

  it("hands focus to the band's toggle, not the one in the card that is still sliding out", async () => {
    document.documentElement.dataset.motion = "ready";
    // jsdom resolves no keyframes; in the app the exit class names one, so the folded card stays mounted while it exits.
    const realStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      const style = realStyle(element);
      if (!(element instanceof HTMLElement) || element.dataset.testid !== "sidebar-card") return style;
      return new Proxy(style, { get: (target, key) => key === "animationName" ? "ave-exit-start" : Reflect.get(target, key) });
    });
    try {
      const { container } = await renderApp({ hasApiKey: true, shellWidth: 500, canvasWidth: 500, settings: { system: { sidebarState: "expanded" } } });
      const { aside, band } = await mountShell(container);
      await waitFor(() => expect(aside.getAttribute("data-sidebar-overlay")).toBe("true"));
      await act(async () => { fireEvent.keyDown(document, { key: "Escape" }); });
      await waitFor(() => expect(aside.hasAttribute("data-sidebar-overlay")).toBe(false));
      // Both toggles exist while the card exits; focus belongs to the live one in the band.
      expect(container.querySelectorAll('[data-testid="sidebar-collapse-toggle"]')).toHaveLength(2);
      const live = container.querySelector<HTMLElement>('[data-testid="sidebar-collapse-toggle"]:not([data-motion-exiting] *)');
      expect(band.contains(live)).toBe(true);
      expect(document.activeElement).toBe(live);
    } finally {
      delete document.documentElement.dataset.motion;
    }
  });

  it("a pointer down beside the overlay collapses it; one inside the card keeps it open", async () => {
    const { container } = await renderApp({ hasApiKey: true, shellWidth: 500, canvasWidth: 500, settings: { system: { sidebarState: "expanded" } } });
    const { aside, main } = await mountShell(container);
    await waitFor(() => expect(aside.getAttribute("data-sidebar-overlay")).toBe("true"));
    const card = container.querySelector('[data-testid="sidebar-card"]') as HTMLElement;
    await act(async () => { fireEvent.pointerDown(card); });
    expect(aside.getAttribute("data-sidebar-overlay")).toBe("true");
    await act(async () => { fireEvent.pointerDown(main); });
    await waitFor(() => expect(aside.hasAttribute("data-sidebar-overlay")).toBe(false));
    expect(currentToggle(container).getAttribute("aria-pressed")).toBe("false");
  });

  it("the expanded sidebar reserves its width on a wide shell", async () => {
    const { container } = await renderApp({ hasApiKey: true, shellWidth: 1600, canvasWidth: 1200 });
    const { toggle, aside, main, band } = await mountShell(container);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(aside.hasAttribute("data-sidebar-overlay")).toBe(false);
    expect(main.hasAttribute("data-sidebar-overlay")).toBe(false);
    expect(main.classList.contains("pl-(--shell-content-lead)")).toBe(false);
    expect(main.style.paddingLeft).toBe(EXPANDED_MAIN_RESERVE);
    expect(band.style.paddingLeft).toBe(EXPANDED_BAND_LEAD);
    await act(async () => { fireEvent.keyDown(document, { key: "Escape" }); });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(main.style.paddingLeft).toBe(EXPANDED_MAIN_RESERVE);
  });

  it("resizing an expanded sidebar uses a dead band without changing its expanded choice", async () => {
    const view = await renderApp({ hasApiKey: true, shellWidth: 500, canvasWidth: 500, settings: { system: { sidebarState: "expanded" } } });
    const { toggle, aside, main, band } = await mountShell(view.container);
    await waitFor(() => expect(aside.getAttribute("data-sidebar-overlay")).toBe("true"));
    const threshold = COLLAPSED_RAIL_RESERVE + SIDEBAR_DEFAULT_WIDTH + 320;
    await view.resizeContainers({ shellWidth: threshold + 59 });
    expect(aside.getAttribute("data-sidebar-overlay")).toBe("true");
    await view.resizeContainers({ shellWidth: threshold + 60 });
    expect(aside.hasAttribute("data-sidebar-overlay")).toBe(false);
    expect(main.style.paddingLeft).toBe(EXPANDED_MAIN_RESERVE);
    expect(band.style.paddingLeft).toBe(EXPANDED_BAND_LEAD);
    await view.resizeContainers({ shellWidth: threshold });
    expect(aside.hasAttribute("data-sidebar-overlay")).toBe(false);
    await view.resizeContainers({ shellWidth: threshold - 1 });
    expect(aside.getAttribute("data-sidebar-overlay")).toBe("true");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expectCollapsedGeometry(main, band);
  });
});
