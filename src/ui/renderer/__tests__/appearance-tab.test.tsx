import { ok as assertPresent } from "node:assert/strict";
import "../../../../test/renderer/setup.js";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { ThemeProvider } from "../theme/ThemeProvider.js";
import { SavedToastProvider } from "../context/SavedToastContext.js";
import { AppearanceTab } from "../tabs/AppearanceTab.js";
import { SCHEMES } from "../theme/index.js";
import { DEFAULT_APPEARANCE, type AppearanceSettings } from "../../../shared/appearance-settings.js";
import { applyInstalledContent, resetInstalledContentForTests } from "../installed-content.js";
import type { InstalledContentView } from "../../../shared/installed-content.js";
import { makeMockAveApi } from "../../../../test/renderer/mock-ave-api.js";
import { rendererShortcutPlatform } from "../hooks/use-shortcuts.js";
import { defaultAccelerator, formatAccelerator } from "../../../shared/shortcuts.js";
import { t, getLocale, setLocale } from "../../../i18n/runtime.js";

import { HOST_FONT_STACK } from "../../../shared/host-font-stack.js";

const FRENCH = { sourceId: "ave", version: "1.0.0", name: "french", locale: "fr", nativeName: "Français", englishName: "French", missingKeys: [] };

function install(content: Partial<InstalledContentView> & { languages?: typeof FRENCH[] }) {
  const view = { languages: [], fonts: [], routineTemplates: [], broken: [], ...content } as InstalledContentView;
  applyInstalledContent(view);
}

beforeEach(() => {
  const { api } = makeMockAveApi();
  (window as unknown as { aveApi: unknown }).aveApi = api;
});

afterEach(() => {
  resetInstalledContentForTests();
  document.documentElement.removeAttribute("data-scheme");
  document.documentElement.removeAttribute("data-shell");
  delete (window as unknown as Record<string, unknown>).aveApi;
  vi.unstubAllGlobals();
});

function renderAppearance(initial: AppearanceSettings = DEFAULT_APPEARANCE) {
  return render(<SavedToastProvider value={() => {}}><ThemeProvider initialAppearance={initial}><AppearanceTab /></ThemeProvider></SavedToastProvider>);
}

describe("Appearance settings", () => {
  it("shows all curated schemes in system mode and selects one per appearance", () => {
    const { container } = renderAppearance();
    expect(container.querySelectorAll("[data-scheme-id]")).toHaveLength(SCHEMES.length);
    for (const id of [DEFAULT_APPEARANCE.darkScheme, DEFAULT_APPEARANCE.lightScheme]) {
      expect(container.querySelector(`[data-scheme-id="${id}"]`)).toHaveAttribute("aria-checked", "true");
    }
  });

  it("limits the picker to the chosen mode and applies a scheme immediately", async () => {
    const { container, getByTestId } = renderAppearance();
    fireEvent.click(getByTestId("appearance-mode-dark"));
    expect(container.querySelectorAll("[data-scheme-id]")).toHaveLength(6);
    const card = container.querySelector('[data-scheme-id="nord"]');
    assertPresent(card);
    fireEvent.click(card);
    await waitFor(() => expect(card).toHaveAttribute("aria-checked", "true"));
    expect(document.documentElement).toHaveAttribute("data-scheme", "nord");
    expect(document.documentElement).toHaveAttribute("data-shell", "dark");
  });

  it("ignores a legacy installed language in the picker", () => {
    install({ languages: [FRENCH] });
    const { queryByTestId } = renderAppearance();
    expect(queryByTestId("language-option-fr")).toBeNull();
    expect(queryByTestId("appearance-tab:language-marketplace-badge:fr")).toBeNull();
  });

  it("keeps compiled locale options after legacy content is reapplied", () => {
    const { getByTestId, queryByTestId } = renderAppearance();
    act(() => install({ languages: [FRENCH] }));
    expect(queryByTestId("language-option-fr")).toBeNull();
    expect(getByTestId("language-option-ko")).toBeTruthy();
  });

  it("does not offer a marketplace language entry point", () => {
    const { queryByTestId, container } = renderAppearance();
    expect(queryByTestId("appearance-tab:marketplace-languages")).toBeNull();
    expect(Array.from(container.querySelectorAll('[data-testid^="language-option-"]')).map((radio) => radio.getAttribute("data-testid"))).toEqual(["language-option-en", "language-option-ko"]);
    expect(container.querySelector('[data-testid="language-option-en"]')).toHaveAttribute("role", "radio");
    expect(container.querySelector('[data-testid="language-option-ko"]')).toHaveAttribute("role", "radio");
    expect(container.querySelector('[data-testid^="appearance-tab:language-marketplace-badge:"]')).toBeNull();
  });

  it("offers Korean without an installed language package", () => {
    const originalLocale = getLocale();
    setLocale("en");
    try {
      const { getByTestId } = renderAppearance();
      expect(getByTestId("language-option-ko")).toHaveTextContent("한국어");
      expect(getByTestId("language-option-ko")).not.toHaveAttribute("data-marketplace-installed");
      fireEvent.click(getByTestId("language-option-ko"));
      expect(getLocale()).toBe("ko");
    } finally {
      setLocale(originalLocale);
    }
  });
});

it("moves one tab stop through mode, scheme and font radio groups with the keyboard", async () => {
  const api = (window as unknown as { aveApi: ReturnType<typeof makeMockAveApi>["api"] }).aveApi;
  const settings = await api.getSettings();
  let releaseSettings!: () => void;
  const settingsReady = new Promise<void>((resolve) => { releaseSettings = resolve; });
  api.getSettings.mockImplementation(async () => { await settingsReady; return settings; });
  const { getByRole, getByTestId, container } = renderAppearance();
  const mode = getByRole("radiogroup", { name: "화면 모드" });
  expect(within(mode).getAllByRole("radio").filter((radio) => radio.tabIndex === 0)).toHaveLength(1);
  const system = getByTestId("appearance-mode-system");
  system.focus();
  fireEvent.keyDown(system, { key: "ArrowRight" });
  expect(getByTestId("appearance-mode-dark")).toHaveFocus();
  expect(getByTestId("appearance-mode-dark")).toHaveAttribute("aria-checked", "true");
  expect(getByTestId("appearance-mode-dark")).toHaveAttribute("tabindex", "0");
  const scheme = container.querySelector('[data-scheme-id="github-dark"]') as HTMLButtonElement;
  scheme.focus();
  fireEvent.keyDown(scheme, { key: "End" });
  const last = container.querySelector('[data-scheme-id="solarized-dark"]');
  expect(last).toHaveFocus();
  expect(last).toHaveAttribute("aria-checked", "true");
  assertPresent(last);
  fireEvent.keyDown(last, { key: "ArrowRight" });
  expect(scheme).toHaveFocus();
  const families = getByTestId("font-family-presets");
  await waitFor(() => expect(within(families).getAllByRole("radio").some((radio) => radio.getAttribute("aria-checked") === "true")).toBe(true));
  expect(getByTestId("appearance-font-controls")).toBeDisabled();
  releaseSettings();
  await waitFor(() => expect(getByTestId("appearance-font-controls")).not.toBeDisabled());
  const [first] = within(families).getAllByRole("radio");
  assertPresent(first);
  first.focus();
  fireEvent.keyDown(first, { key: "ArrowDown" });
  expect(within(families).getAllByRole("radio")[1]).toHaveFocus();
  expect(within(families).getAllByRole("radio").filter((radio) => radio.tabIndex === 0)).toHaveLength(1);
  const sizes = getByTestId("font-size-scale");
  const activeSize = within(sizes).getAllByRole("radio").find((radio) => radio.tabIndex === 0);
  assertPresent(activeSize);
  activeSize.focus();
  fireEvent.keyDown(activeSize, { key: "Home" });
  expect(within(sizes).getAllByRole("radio")[0]).toHaveFocus();
  expect(within(sizes).getAllByRole("radio")[0]).toHaveAttribute("aria-checked", "true");
});

describe("Window glass tint", () => {
  function stubReducedTransparency(reduced: boolean) {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-reduced-transparency") ? reduced : false,
      media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {},
    }));
  }
  // A window on an OS with a material (macOS, Windows 11 22H2+), as preload marks it; `glass` is whether main drew the material.
  function renderWithMaterial(initial: AppearanceSettings, glass: boolean) {
    document.documentElement.setAttribute("data-glass-capable", "");
    if (glass) document.documentElement.setAttribute("data-glass", "");
    const { api } = makeMockAveApi({ settings: { appearance: initial } });
    const view = render(<SavedToastProvider value={() => {}}><ThemeProvider api={api as never} initialAppearance={initial}><AppearanceTab /></ThemeProvider></SavedToastProvider>);
    return { api, view };
  }
  afterEach(() => {
    document.documentElement.removeAttribute("data-glass");
    document.documentElement.removeAttribute("data-glass-capable");
  });

  it("is absent on an OS without a material", () => {
    const { queryByTestId } = renderAppearance();
    expect(queryByTestId("appearance-glass-tint")).toBeNull();
  });

  it("previews while dragging and saves when the drag ends", () => {
    stubReducedTransparency(false);
    const { api, view } = renderWithMaterial({ ...DEFAULT_APPEARANCE, mode: "light" }, true);
    const slider = view.getByRole("slider", { name: "창 유리 틴트" }) as HTMLInputElement;
    expect(slider.disabled).toBe(false);
    expect(slider.value).toBe("40");
    fireEvent.change(slider, { target: { value: "90" } });
    expect(document.documentElement.style.getPropertyValue("--glass-tint-alpha")).toBe("0.9");
    expect(api.updateSettings).not.toHaveBeenCalledWith({ appearance: { glassTint: 90 } });
    fireEvent.pointerUp(slider);
    // The same gesture's lost capture finds nothing pending: one save, not two.
    fireEvent.lostPointerCapture(slider);
    expect(api.updateSettings.mock.calls.filter(([patch]) => (patch as { appearance?: { glassTint?: number } }).appearance?.glassTint === 90)).toHaveLength(1);
  });

  it.each([
    ["lostpointercapture", (el: HTMLElement) => fireEvent.lostPointerCapture(el)],
    ["keyup", (el: HTMLElement) => fireEvent.keyUp(el, { key: "ArrowRight" })],
    ["blur", (el: HTMLElement) => fireEvent.blur(el)],
  ])("saves a previewed tint when the gesture ends in %s", (_name, end) => {
    stubReducedTransparency(false);
    const { api, view } = renderWithMaterial({ ...DEFAULT_APPEARANCE, mode: "dark" }, true);
    const slider = view.getByRole("slider", { name: "창 유리 틴트" });
    fireEvent.change(slider, { target: { value: "41" } });
    end(slider);
    expect(api.updateSettings).toHaveBeenCalledWith({ appearance: { glassTint: 41 } });
  });

  it("restores the committed tint on pointer cancel without saving", () => {
    stubReducedTransparency(false);
    const { api, view } = renderWithMaterial({ ...DEFAULT_APPEARANCE, mode: "dark" }, true);
    const slider = view.getByRole("slider", { name: "창 유리 틴트" }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: "0" } });
    fireEvent.pointerCancel(slider);
    fireEvent.lostPointerCapture(slider);
    expect(slider.value).toBe("40");
    expect(document.documentElement.style.getPropertyValue("--glass-tint-alpha")).toBe("0.4");
    expect(api.updateSettings).not.toHaveBeenCalled();
  });

  it("saves nothing for a key that moved nothing", () => {
    stubReducedTransparency(false);
    const { api, view } = renderWithMaterial(DEFAULT_APPEARANCE, true);
    fireEvent.keyUp(view.getByRole("slider", { name: "창 유리 틴트" }), { key: "Tab" });
    expect(api.updateSettings).not.toHaveBeenCalledWith(expect.objectContaining({ appearance: expect.objectContaining({ glassTint: expect.anything() }) }));
  });

  it("is disabled with the reason when reduce transparency is on", () => {
    stubReducedTransparency(true);
    const { view } = renderWithMaterial(DEFAULT_APPEARANCE, true);
    expect((view.getByRole("slider") as HTMLInputElement).disabled).toBe(true);
    expect(view.getByText(/투명도 줄이기/)).toBeTruthy();
  });

  it("is disabled when the window was created without the material", () => {
    stubReducedTransparency(false);
    const { view } = renderWithMaterial(DEFAULT_APPEARANCE, false);
    expect((view.getByRole("slider") as HTMLInputElement).disabled).toBe(true);
  });
});

it("renders size segments at one body size with nominal pixels and a default", () => {
  const view = renderAppearance();
  const chips = within(view.getByTestId("font-size-scale")).getAllByRole("radio");
  chips.forEach((chip, index) => {
    expect(chip.style.fontSize).toBe("");
    expect(chip).toHaveClass("text-body-sm");
    expect(chip).toHaveTextContent(`${12 + index * 2}px`);
  });
  expect(chips[1]).toHaveTextContent("기본값");
});

it("renders each interface preset in its saved stack with the host default", async () => {
 const view = renderAppearance();
 await waitFor(() => expect(view.getByTestId("appearance-font-controls")).not.toBeDisabled());
 const presets = within(view.getByTestId("font-family-presets")).getAllByRole("radio");
 const expectedStyle = document.createElement("span").style;
 expectedStyle.fontFamily = HOST_FONT_STACK;
 expect(presets[0]?.style.fontFamily).toBe(expectedStyle.fontFamily);
 const api = (window as unknown as { aveApi: ReturnType<typeof makeMockAveApi>["api"] }).aveApi;
 for (const preset of presets.slice(1)) {
   fireEvent.click(preset);
   const patch = api.updateSettings.mock.lastCall?.[0];
   const family = (patch as { appearance?: { font?: { family?: string } } })?.appearance?.font?.family;
   assertPresent(family);
   expect(patch).toEqual({ appearance: { font: { family } } });
   expectedStyle.fontFamily = family;
   expect(preset.style.fontFamily).toBe(expectedStyle.fontFamily);
 }
});

it("offers the zoom row with percent, limits and reset", async () => {
 const view = renderAppearance();
 const zoom = within(view.getByRole("group", { name: t("appearanceTab.zoom") }));
 const platform = rendererShortcutPlatform();
 const shortcutLabel = (id: "menu.zoomIn" | "menu.zoomOut" | "menu.resetZoom", labelKey: string) => {
   const accelerator = defaultAccelerator(id, platform);
   assertPresent(accelerator);
   return t("appearanceTab.shortcutLabel", { label: t(labelKey), shortcut: formatAccelerator(accelerator, platform) });
 };
 const resetName = shortcutLabel("menu.resetZoom", "be_main.menuResetZoom");
 const zoomInName = shortcutLabel("menu.zoomIn", "be_main.menuZoomIn");
 const zoomOutName = shortcutLabel("menu.zoomOut", "be_main.menuZoomOut");
 expect(zoom.getByText("100%")).toBeInTheDocument();
 expect(zoom.getByRole("button", { name: resetName })).toBeDisabled();
 const api = (window as unknown as { aveApi: ReturnType<typeof makeMockAveApi>["api"] }).aveApi;
 for (let i = 0; i < 10; i++) fireEvent.click(zoom.getByRole("button", { name: zoomInName }));
 expect(zoom.getByRole("button", { name: zoomInName })).toBeDisabled();
 expect(zoom.getByText("430%")).toBeInTheDocument();
 expect(api.updateSettings).toHaveBeenLastCalledWith({ appearance: { zoomLevel: 8 } });
 fireEvent.click(zoom.getByRole("button", { name: resetName }));
 expect(zoom.getByText("100%")).toBeInTheDocument();
 expect(api.updateSettings).toHaveBeenLastCalledWith({ appearance: { zoomLevel: 0 } });
 expect(zoom.getByRole("button", { name: resetName })).toBeDisabled();
 for (let i = 0; i < 10; i++) fireEvent.click(zoom.getByRole("button", { name: zoomOutName }));
 expect(zoom.getByRole("button", { name: zoomOutName })).toBeDisabled();
 expect(zoom.getByText("23%")).toBeInTheDocument();
});

it.each(["en", "ko"] as const)("puts the default marker on its own line in %s", (locale) => {
 const previous = getLocale();
 act(() => setLocale(locale));
 try {
  const view = renderAppearance();
  const chip = within(view.getByTestId("font-size-scale")).getAllByRole("radio")[1];
  if (!chip) throw new Error("Missing default chip");
  const marker = within(chip).getByText(locale === "en" ? "Default" : "기본값");
  expect(marker).toHaveClass("block");
  expect(marker).not.toHaveClass("whitespace-nowrap");
  expect(marker).not.toHaveTextContent("14px");
  expect(within(chip).getByText("14px")).not.toBe(marker);
 } finally {
  act(() => setLocale(previous));
 }
});

it('moves language selection with the arrow keys', async () => {
  const view = renderAppearance();
  const radios = within(view.getByRole('radiogroup', { name: /Language|언어/ })).getAllByRole('radio');
  radios[0].focus();
  fireEvent.keyDown(radios[0], { key: 'ArrowRight' });
  await waitFor(() => expect(radios[1]).toHaveFocus());
});
