import { ThemeProvider } from "../../src/ui/renderer/theme/ThemeProvider.js";
import { DEFAULT_APPEARANCE } from "../../src/shared/appearance-settings.js";
// Panel tab changes must report to the embedding consumer without an unstable feedback loop.
import { setContainerWidths } from "./setup.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { DEFAULT_APP_INFO, makeMockAveApi, makeMockAveNamespace } from "./mock-ave-api.js";
import { activeSettingsTab, clickSettingsTab, settingsTabTrigger, withGettingStarted } from "./helpers.js";
import { t } from "../../src/i18n/runtime.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

type Embedder = "content" | "inline";

async function renderWithConsumer(embedder: Embedder, prepare?: (api: ReturnType<typeof makeMockAveApi>["api"]) => void) {
  const { api } = makeMockAveApi();
  prepare?.(api);
  vi.stubGlobal("ave", makeMockAveNamespace().ns);
  vi.stubGlobal("aveApi", api);
  (window as unknown as { aveApi: typeof api }).aveApi = api;

  const { SettingsContent } = await import("../../src/ui/renderer/SettingsContent.js");
  const { SettingsInlineView } = await import("../../src/ui/renderer/SettingsInlineView.js");
  const { TooltipProvider } = await import("../../src/components/ui/tooltip.js");

  // Model the app's controlled tab seed and read-back state.
  function Consumer() {
    const [settingsTab, setSettingsTab] = useState("llm");
    return (
      <ThemeProvider initialAppearance={DEFAULT_APPEARANCE}><TooltipProvider>
        <div data-testid="consumer-tab">{settingsTab}</div>
        {withGettingStarted(embedder === "content" ? (
          <SettingsContent
            api={api as never}

            onSaved={() => {}}
            initialTab={settingsTab}
            onTabChange={setSettingsTab}
          />
        ) : (
          <SettingsInlineView
            api={api as never}

            onSaved={() => {}}
            initialTab={settingsTab}
            onTabChange={setSettingsTab}
          />
        ))}
      </TooltipProvider></ThemeProvider>
    );
  }

  const result = render(<Consumer />);
  await waitFor(() => expect(settingsTabTrigger(result.container, "permissions")).toBeTruthy());
  return { ...result, api };
}

function consumerTab(container: HTMLElement): string {
  return container.querySelector('[data-testid="consumer-tab"]')?.textContent ?? "";
}

describe("settings navigation footer", () => {
  it("names the version main reports, not a literal typed at some release", async () => {
    const { container, api } = await renderWithConsumer("content");
    const footer = container.querySelector('[data-testid="settings-nav-app-version"]');
    expect(footer).toBeTruthy();
    await waitFor(() => expect(footer?.textContent).toBe(`v${DEFAULT_APP_INFO.version}`));
    expect(api.getAppInfo).toHaveBeenCalled();
  });
});

describe.each<Embedder>(["content", "inline"])("settings tab read-back (%s)", (embedder) => {
  it("hands the new tab to the consumer when the user moves inside the panel", async () => {
    const { container } = await renderWithConsumer(embedder);

    expect(consumerTab(container)).toBe("llm");
    expect(activeSettingsTab(container)).toBe("llm");

    clickSettingsTab(container, "permissions");

    // Assert the outside state so a panel-only navigation cannot hide missing read-back.
    await waitFor(() => expect(consumerTab(container)).toBe("permissions"));
  });

  it("does not bounce the selection when the consumer echoes the value back as the seed", async () => {
    const { container } = await renderWithConsumer(embedder);

    clickSettingsTab(container, "permissions");
    await waitFor(() => expect(consumerTab(container)).toBe("permissions"));

    // Feeding read-back into initialTab must not reset or oscillate the selection.
    await waitFor(() => expect(activeSettingsTab(container)).toBe("permissions"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(activeSettingsTab(container)).toBe("permissions");
    expect(consumerTab(container)).toBe("permissions");
  });

  it("also reports a move the panel makes on the user's behalf", async () => {
    const { container } = await renderWithConsumer(embedder);

    // Internal marketplace links must report tab changes too.
    const marketplaceButton = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-testid="llm-tab:marketplace-providers"]');
      if (!el) throw new Error("marketplace affordance not rendered");
      return el;
    });
    fireEvent.click(marketplaceButton);

    await waitFor(() => expect(consumerTab(container)).toBe("marketplace"));
    expect(activeSettingsTab(container)).toBe("marketplace");
  });
});


it("filters settings in place and announces how many sections match", async () => {
  // Search keeps every tab's sections mounted, so the surfaces other tabs read must answer too.
  const { container, getByRole } = await renderWithConsumer("content", (api) => Object.assign(api, {
    telegramConnection: { snapshot: vi.fn(async () => ({ ok: false, error: "connection-unavailable" })), onChanged: vi.fn(() => () => undefined) },
    tailnetObserver: { snapshot: vi.fn(async () => ({ ok: false, error: "observer-unavailable" })) },
    tailnetSharing: { snapshot: vi.fn(async () => ({ ok: false, error: "tailnet-sharing-unavailable" })), onChanged: vi.fn(() => () => {}) },
    getUsageRange: vi.fn(async () => { throw new Error("Usage fixture unavailable"); }),
  }));
  const search = getByRole("searchbox", { name: t("settingsContent.search") });
  // The search field is an input, so it is the recessed input primitive (docs/DESIGN.md, Depth), not a bordered box.
  expect(search.getAttribute("data-depth")).toBe("sink");
  expect(search.getAttribute("data-depth-role")).toBe("input");
  fireEvent.change(search, { target: { value: "터미널" } });
  const announcement = await waitFor(() => {
    const status = container.querySelector<HTMLElement>('[role="status"][aria-live="polite"]:not([data-notice-live])');
    expect(status).toBeTruthy();
    return status as HTMLElement;
  });
  await waitFor(() => {
    const visible = [...container.querySelectorAll<HTMLElement>("[data-settings-section]")].filter((section) => !section.hidden);
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.map((section) => section.dataset.settingsSection)).toContain("appearance-terminal");
    expect(announcement.textContent).toBe(t("settingsEditor.filteredCount", { count: visible.length }));
  });
  fireEvent.change(getByRole("searchbox", { name: t("settingsContent.search") }), { target: { value: "unmatchable search phrase" } });
  await waitFor(() => expect(announcement.textContent).toBe(t("settingsContent.searchEmpty")));
  expect([...container.querySelectorAll<HTMLElement>("[data-settings-section]")].every((section) => section.hidden)).toBe(true);
});

describe("plugin settings target", () => {
  it("opens plugin settings with the asked plugin selected and reports the one-shot target as applied", async () => {
    const card = (id: string) => ({ id, name: id, description: "", sampleTools: [], capabilities: [], tools: [], loadStatus: "loaded", active: true });
    const { api } = makeMockAveApi({ pluginCards: [card("first-plugin"), card("second-plugin")] });
    vi.stubGlobal("ave", makeMockAveNamespace().ns);
    vi.stubGlobal("aveApi", api);
    (window as unknown as { aveApi: typeof api }).aveApi = api;
    const { SettingsInlineView } = await import("../../src/ui/renderer/SettingsInlineView.js");
    const { TooltipProvider } = await import("../../src/components/ui/tooltip.js");
    const applied = vi.fn();
    const view = (target: { pluginId: string }) => (
      <ThemeProvider initialAppearance={DEFAULT_APPEARANCE}><TooltipProvider>
        {withGettingStarted(
          <SettingsInlineView
            api={api as never}
            onSaved={() => {}}
            initialTab="plugin-config"
            onTabChange={() => {}}
            pluginTarget={target}
            onPluginTargetApplied={applied}
          />,
        )}
      </TooltipProvider></ThemeProvider>
    );
    const { findByTestId, queryByTestId, rerender } = render(view({ pluginId: "second-plugin" }));
    expect(await findByTestId("plugin-config:enabled-toggle:second-plugin")).toBeInTheDocument();
    expect(queryByTestId("plugin-config:enabled-toggle:first-plugin")).toBeNull();
    expect(applied).toHaveBeenCalledTimes(1);

    // A second Review for the same plugin selects it again after the user moved to another one.
    fireEvent.click(await findByTestId("plugin-config:row:first-plugin"));
    expect(await findByTestId("plugin-config:enabled-toggle:first-plugin")).toBeInTheDocument();
    rerender(view({ pluginId: "second-plugin" }));
    expect(await findByTestId("plugin-config:enabled-toggle:second-plugin")).toBeInTheDocument();
    expect(applied).toHaveBeenCalledTimes(2);
  });

  it("lands on the plugin's page, not the category list, in the narrow layout", async () => {
    const card = (id: string) => ({ id, name: id, description: "", sampleTools: [], capabilities: [], tools: [], loadStatus: "loaded", active: true });
    const { api } = makeMockAveApi({ pluginCards: [card("first-plugin"), card("second-plugin")] });
    vi.stubGlobal("ave", makeMockAveNamespace().ns);
    vi.stubGlobal("aveApi", api);
    (window as unknown as { aveApi: typeof api }).aveApi = api;
    const { SettingsInlineView } = await import("../../src/ui/renderer/SettingsInlineView.js");
    const { TooltipProvider } = await import("../../src/components/ui/tooltip.js");
    const view = (target: { pluginId: string } | null) => (
      <ThemeProvider initialAppearance={DEFAULT_APPEARANCE}><TooltipProvider>
        {withGettingStarted(
          <SettingsInlineView api={api as never} onSaved={() => {}} initialTab="plugin-config" onTabChange={() => {}} pluginTarget={target} />,
        )}
      </TooltipProvider></ThemeProvider>
    );
    setContainerWidths({ canvasWidth: 500 });
    try {
      const { findByTestId, rerender } = render(view(null));
      const list = await findByTestId("settings-mobile-list");
      expect(list).not.toHaveClass("hidden");
      rerender(view({ pluginId: "second-plugin" }));
      await waitFor(() => expect(list).toHaveClass("hidden"));
      expect(await findByTestId("plugin-config:enabled-toggle:second-plugin")).toBeInTheDocument();
    } finally {
      setContainerWidths({ canvasWidth: Infinity });
    }
  });
});
