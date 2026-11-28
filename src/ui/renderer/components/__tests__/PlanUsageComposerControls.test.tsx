// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { fakeAppSettings } from "../../../../../test/renderer/fake-app-settings.js";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";
import * as subscriptionRuntime from "../../../../shared/subscription-runtime.js";
import type { AppSettings } from "../../types.js";
import { PlanUsageComposerControls } from "../PlanUsageComposerControls.js";

const getSettings = vi.fn();
const updateSettings = vi.fn();
const openExternalUrl = vi.fn(async () => ({ ok: true }));
let broadcast: ((settings: AppSettings) => void) | null = null;
const onSettingsUpdated = vi.fn((cb: (settings: AppSettings) => void) => {
  broadcast = cb;
  return () => { broadcast = null; };
});
let apiReady = true;
vi.mock("../../api-client.js", () => ({
  getApi: () => {
    if (!apiReady) throw new Error("aveApi not initialized");
    return { getSettings, updateSettings, onSettingsUpdated, openExternalUrl };
  },
}));

function planSettings(model: string, speed?: "instant" | "medium" | "high"): AppSettings {
  return fakeAppSettings({
    llm: {
      activeChatRuntime: { kind: "subscription", provider: "chatgpt-plan", model },
      ...(speed ? { subscriptionReasoningSpeed: speed } : {}),
    },
  });
}

/** Radix popovers open on pointerdown. */
function openPicker() {
  fireEvent.pointerDown(screen.getByTestId("iab-status-plan-speed"), { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(screen.getByTestId("iab-status-plan-speed"));
  return screen.findByTestId("plan-speed-picker");
}

const initialLocale = getLocale();
afterEach(() => {
  vi.restoreAllMocks();
  setLocale(initialLocale);
});
beforeEach(() => {
  getSettings.mockReset();
  updateSettings.mockReset();
  openExternalUrl.mockClear();
  broadcast = null;
  apiReady = true;
});

describe("PlanUsageComposerControls", () => {
  it.each([
    ["en", "ChatGPT", "ChatGPT plan"],
    ["ko", "ChatGPT", "ChatGPT 플랜"],
    ["en", "Example", "Example plan"],
    ["ko", "Example", "Example 플랜"],
  ])("shows the %s plan label for %s on the speed trigger and in the picker", async (locale, planName, label) => {
    setLocale(locale);
    const resolveDescriptor = subscriptionRuntime.subscriptionRuntimeDescriptor;
    vi.spyOn(subscriptionRuntime, "subscriptionRuntimeDescriptor").mockImplementation((id) => {
      const descriptor = resolveDescriptor(id);
      return id === "chatgpt-plan" ? { ...descriptor, planName } : descriptor;
    });
    getSettings.mockResolvedValue(planSettings("gpt-6.1-sol"));
    render(<PlanUsageComposerControls />);
    const planLabel = await screen.findByTestId("iab-status-plan-in-use");
    const trigger = screen.getByTestId("iab-status-plan-speed");
    const speedTitle = t("bottomActionRow.planSpeed");
    const speed = t("bottomActionRow.planSpeedMedium");

    expect.soft(planLabel.textContent).toBe(label);
    expect.soft(trigger).toHaveAccessibleName(`${label} · ${speedTitle}: ${speed}`);
    expect(trigger).toHaveAttribute("data-speed", "medium");

    const picker = await openPicker();
    const usageRow = within(picker).getByTestId("plan-usage-in-use");
    expect(within(usageRow).getByText(label)).toBeInTheDocument();
  });

  it("renders nothing, without throwing, on a surface that has no renderer api", () => {
    apiReady = false;
    const { container } = render(<PlanUsageComposerControls />);
    expect(container).toBeEmptyDOMElement();
    expect(getSettings).not.toHaveBeenCalled();
  });

  it.each([
    ["en", "claude-code", "Claude plan"],
    ["ko", "claude-code", "Claude 플랜"],
    ["en", "kimi-code", "Kimi plan"],
    ["ko", "kimi-code", "Kimi 플랜"],
  ] as const)("shows a static %s plan label for %s", async (locale, provider, label) => {
    setLocale(locale);
    getSettings.mockResolvedValue(fakeAppSettings({ llm: { activeChatRuntime: { kind: "subscription", provider } } }));
    render(<PlanUsageComposerControls />);
    expect(await screen.findByText(label)).toBeVisible();
    expect(screen.queryByTestId("iab-status-plan-speed")).not.toBeInTheDocument();
  });

  it.each(["en", "ko"])("renders nothing on an API route in %s", async (locale) => {
    setLocale(locale);
    const settings = Promise.resolve(fakeAppSettings({ llm: { activeChatRuntime: { kind: "api" } } }));
    getSettings.mockReturnValue(settings);
    const { container } = render(<PlanUsageComposerControls />);
    await act(async () => { await settings; });
    expect(container).toBeEmptyDOMElement();
  });

  it("offers Instant, Medium and High, saves a pick, and links to Manage usage", async () => {
    getSettings.mockResolvedValue(planSettings("gpt-6.1-sol"));
    updateSettings.mockResolvedValue({ ok: true });
    render(<PlanUsageComposerControls />);
    await screen.findByTestId("iab-status-plan-speed");
    const picker = await openPicker();
    expect(within(picker).getByTestId("plan-speed-option:instant")).toBeInTheDocument();
    expect(within(picker).getByTestId("plan-speed-option:high")).toBeInTheDocument();
    fireEvent.click(within(picker).getByTestId("plan-speed-option:high"));
    await waitFor(() => expect(updateSettings).toHaveBeenCalledWith({ llm: { subscriptionReasoningSpeed: "high" } }));
    broadcast?.(planSettings("gpt-6.1-sol", "high"));
    await waitFor(() => expect(screen.getByTestId("iab-status-plan-speed")).toHaveAttribute("data-speed", "high"));
    const reopened = await openPicker();
    fireEvent.click(within(reopened).getByTestId("plan-usage-manage"));
    expect(openExternalUrl).toHaveBeenCalledWith("https://chatgpt.com/settings/usage");
  });

  it("says when the model runs a speed at another level instead of clamping it silently", async () => {
    // gpt-6.1-sol accepts low..max but not none, so Instant runs at low.
    getSettings.mockResolvedValue(planSettings("gpt-6.1-sol"));
    render(<PlanUsageComposerControls />);
    await screen.findByTestId("iab-status-plan-speed");
    const picker = await openPicker();
    expect(within(picker).getByTestId("plan-speed-note:instant")).toHaveTextContent(
      t("bottomActionRow.planSpeedRunsAt", { speed: t("bottomActionRow.planSpeedInstant"), effort: "low" }),
    );
    expect(within(picker).queryByTestId("plan-speed-note:medium")).not.toBeInTheDocument();
    expect(within(picker).queryByTestId("plan-speed-note:high")).not.toBeInTheDocument();
  });

  it("says the speed does not apply to a model that takes no reasoning setting", async () => {
    getSettings.mockResolvedValue(planSettings("gpt-4o"));
    render(<PlanUsageComposerControls />);
    await screen.findByTestId("iab-status-plan-speed");
    const picker = await openPicker();
    expect(within(picker).getByTestId("plan-speed-note:medium")).toHaveTextContent(t("bottomActionRow.planSpeedNotApplicable"));
  });
});
