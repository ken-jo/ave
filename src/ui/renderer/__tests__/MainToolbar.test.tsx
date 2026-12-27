import { setContainerWidths } from "../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TooltipProvider } from "../../../components/ui/tooltip.js";
import { MainToolbar } from "../MainToolbar.js";
import { ThemeProvider } from "../theme/ThemeProvider.js";
import { DEFAULT_APPEARANCE } from "../../../shared/appearance-settings.js";
import { userEvent } from "@testing-library/user-event";
import { TEST_IDS } from "../../../shared/test-ids.js";
import { defaultAccelerator, formatAccelerator } from "../../../shared/shortcuts.js";
import { t } from "../../../i18n/runtime.js";
import { rendererShortcutPlatform } from "../hooks/use-shortcuts.js";

function defaultProps(overrides: Partial<Parameters<typeof MainToolbar>[0]> = {}) {
  return {
    streaming: false,
    hasApiKey: true as boolean | null,
    viewNav: {
      segments: [{ key: "home", label: "대화" }],
      canGoBack: false,
      canGoForward: false,
      onBack: vi.fn(),
      onForward: vi.fn(),
      onSelectSegment: vi.fn(),
    },
    ...overrides,
  };
}

function renderWithProvider(props: Parameters<typeof MainToolbar>[0]) {
  return render(
    <TooltipProvider>
      <MainToolbar {...props} />
    </TooltipProvider>,
  );
}

const FAILED = { phase: "complete" as const, installed: [], failed: [{ id: "local-indexer", error: "npm run postinstall" }] };

function DismissibleFailure() {
  const [status, setStatus] = useState<typeof FAILED | null>(FAILED);
  return <TooltipProvider><MainToolbar {...defaultProps({ bootstrapStatus: { status, onDismiss: () => setStatus(null), onRetry: vi.fn(), onOpenPermissions: vi.fn() } })} /></TooltipProvider>;
}

describe("MainToolbar", () => {
  // The band hosts right-aligned lifecycle and development controls. The search / star / export controls + the
  // collapse toggle moved into the floating sidebar's cluster strip next to the
  // traffic lights (see Sidebar.tsx / Sidebar tests).
  it("explains an app update before anything runs, in a wide band too", async () => {
    const onInstall = vi.fn();
    const onSkip = vi.fn();
    renderWithProvider(defaultProps({ appUpdateState: { kind: "downloaded", version: "9.9.9" }, onInstallAppUpdate: onInstall, onSkipAppUpdate: onSkip }));
    const user = userEvent.setup();
    expect(screen.queryByTestId("toolbar-more-menu-trigger")).toBeNull();
    await user.click(screen.getByRole("button", { name: /9\.9\.9/ }));
    expect(onInstall).not.toHaveBeenCalled();
    expect(screen.getByTestId("app-update-skip")).toHaveAccessibleName(t("mainToolbar.skipUpdateAriaLabel", { version: "9.9.9" }));
    expect(screen.getByTestId("app-update-skip")).toHaveAttribute("title", t("mainToolbar.skipUpdateTitle", { version: "9.9.9" }));
    await user.click(screen.getByTestId("app-update-badge-downloaded"));
    await waitFor(() => expect(onInstall).toHaveBeenCalledOnce());
    expect(onSkip).not.toHaveBeenCalled();
  });

  it("asks for the direct-send targets again when the narrow menu opens", async () => {
    await act(async () => { setContainerWidths({ canvasWidth: 360 }); });
    vi.stubGlobal("__aveDevMode", true);
    const targets = vi.fn(async () => ({ ok: true, targets: [] as Array<{ targetAgentId: number; label: string }> }));
    vi.stubGlobal("aveApi", { remoteA2a: { targets, status: vi.fn(async () => ({ ok: false })) } });
    renderWithProvider(defaultProps({ onOpenDevTools: vi.fn() }));
    await waitFor(() => expect(targets).toHaveBeenCalledOnce());
    targets.mockResolvedValue({ ok: true, targets: [{ targetAgentId: 7, label: "Peer" }] });
    await userEvent.setup().click(await screen.findByTestId("toolbar-more-menu-trigger"));
    expect(await screen.findByTestId("remote-a2a-trigger")).toBeVisible();
    expect(targets).toHaveBeenCalledTimes(2);
  });

  it("puts back / forward and then the location on its leading edge", () => {
    // The band carries route history and the path: the sidebar is a rail of launchers and views now, with no strip for history.
    renderWithProvider(defaultProps());
    const crumb = document.querySelector("[data-testid='view-path-breadcrumb']");
    expect(crumb).toBeTruthy();
    expect(crumb!.textContent).toContain("대화");
    const back = screen.getByTestId(TEST_IDS.viewPathBack);
    expect(back.compareDocumentPosition(crumb!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // Search lives on the rail, and the band's unfold button belongs to App, not to the toolbar.
  it("does not render the search / star / export controls", () => {
    renderWithProvider(defaultProps());
    expect(screen.queryByTitle("통합 검색 (Cmd/Ctrl+F)")).toBeNull();
    expect(screen.queryByTitle("현재 세션 핀 고정")).toBeNull();
    expect(screen.queryByTestId("toolbar-export")).toBeNull();
  });

  it("does not render the sidebar collapse toggle itself", () => {
    renderWithProvider(defaultProps());
    expect(screen.queryByTestId("sidebar-collapse-toggle")).toBeNull();
  });

  const UPDATE = { key: { sourceId: "ave", kind: "plugin" as const, name: "meeting" }, displayName: "Meeting", from: "1.0.0", to: "2.0.0", state: "manual" as const };

  it("folds every state into one icon on narrow screens, the most serious in front, and keeps each action", async () => {
    await act(async () => { setContainerWidths({ canvasWidth: 360 }); });
    const onReview = vi.fn();
    const onDownload = vi.fn();
    renderWithProvider(defaultProps({
      appUpdateState: { kind: "available", version: "9.9.9" }, onDownloadAppUpdate: onDownload,
      pluginUpdates: { updates: [UPDATE], onSkip: vi.fn(), onReview },
      bootstrapStatus: { status: FAILED, onDismiss: vi.fn(), onRetry: vi.fn(), onOpenPermissions: vi.fn() },
    }));
    const user = userEvent.setup();
    const indicator = await screen.findByTestId("toolbar-status-indicator");
    await waitFor(() => expect(indicator.textContent).toBe(""));
    expect(indicator).toHaveAccessibleName(/local-indexer.*2/);
    // No command to offer, so there is no menu, and none of the states hides in one.
    expect(screen.queryByTestId("toolbar-more-menu-trigger")).toBeNull();
    expect(screen.queryByTestId("marketplace-update-action")).toBeNull();
    await user.click(indicator);
    expect(screen.getAllByTestId("toolbar-status-row").map((row) => row.dataset.status)).toEqual(["bootstrap", "app-update", "extension-updates"]);
    await user.click(screen.getByTestId("marketplace-update-action"));
    await waitFor(() => expect(onReview).toHaveBeenCalledWith([UPDATE]));
    await user.click(indicator);
    await user.click(screen.getByTestId("app-update-badge-available"));
    await waitFor(() => expect(onDownload).toHaveBeenCalledOnce());
  });

  it("holds only commands in the narrow menu and gives it no number", async () => {
    await act(async () => { setContainerWidths({ canvasWidth: 360 }); });
    vi.stubGlobal("__aveDevMode", true);
    renderWithProvider(defaultProps({
      onOpenDevTools: vi.fn(),
      bootstrapStatus: { status: FAILED, onDismiss: vi.fn(), onRetry: vi.fn(), onOpenPermissions: vi.fn() },
    }));
    const user = userEvent.setup();
    const trigger = await screen.findByTestId("toolbar-more-menu-trigger");
    expect(trigger.textContent).toBe("");
    expect(trigger).toHaveAccessibleName("더 많은 메뉴");
    await user.click(trigger);
    expect(screen.getAllByRole("menuitem").map((item) => item.dataset.testid)).toEqual(["dev-tools-toggle"]);
  });

  it("closes the explanation with Escape back to the indicator, and hands focus to the notices button when the state is closed", async () => {
    render(<DismissibleFailure />);
    const user = userEvent.setup();
    const indicator = screen.getByTestId("toolbar-status-indicator");
    indicator.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("toolbar-status-indicator-popover")).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(indicator).toHaveFocus());
    await user.keyboard("{Enter}");
    await user.click(screen.getByTestId("bootstrap-status-dismiss"));
    await waitFor(() => expect(screen.queryByTestId("toolbar-status-indicator")).toBeNull());
    expect(screen.getByTestId("notification-bell")).toHaveFocus();
  });

  it("keeps popup commands usable from the narrow menu", async () => {
    await act(async () => { setContainerWidths({ canvasWidth: 360 }); });
    render(<TooltipProvider><ThemeProvider initialAppearance={{ ...DEFAULT_APPEARANCE, zoomLevel: 1 }}><MainToolbar {...defaultProps()} /></ThemeProvider></TooltipProvider>);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId("toolbar-more-menu-trigger"));
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getByTestId("zoom-controls")).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("zoom-controls")).toBeNull();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("toolbar-more-menu")).toBeNull();
  });

  it("gives a wide band one labelled indicator for every state too", async () => {
    renderWithProvider(defaultProps({
      appUpdateState: { kind: "available", version: "9.9.9" },
      pluginUpdates: { updates: [UPDATE], onSkip: vi.fn(), onReview: vi.fn() },
      bootstrapStatus: { status: FAILED, onDismiss: vi.fn(), onRetry: vi.fn(), onOpenPermissions: vi.fn() },
    }));
    const indicator = screen.getByTestId("toolbar-status-indicator");
    expect(indicator).toHaveTextContent("익스텐션 설치 실패+2");
    expect(screen.queryByTestId("app-update-badge-available")).toBeNull();
    await userEvent.setup().click(indicator);
    expect(screen.getAllByTestId("toolbar-status-row").map((row) => row.dataset.status)).toEqual(["bootstrap", "app-update", "extension-updates"]);
  });

  it("keeps the indicator out of the band while every subject is at rest", () => {
    renderWithProvider(defaultProps({
      pluginUpdates: {
        updates: [],
        onSkip: vi.fn(),
        onReview: vi.fn(),
      },
      bootstrapStatus: { status: null, onDismiss: vi.fn(), onRetry: vi.fn(), onOpenPermissions: vi.fn() },
    }));

    expect(screen.queryByTestId("toolbar-status-indicator")).toBeNull();
  });

  it("draws the Dev badge as the band's shared status pill, keyboard hint and all", () => {
    // The keyboard hint uses the shared pill's trailing slot without changing the control's accessible name.
    vi.stubGlobal("__aveDevMode", true);
    const onOpenDevTools = vi.fn();
    renderWithProvider(defaultProps({ onOpenDevTools }));

    const pill = screen.getByTestId("dev-tools-toggle");
    expect(pill.getAttribute("aria-label")).toBe("Dev Tools (Cmd/Ctrl+Shift+D)");
    expect(pill.textContent).toContain("Dev");
    expect(pill.textContent).toContain("⇧⌘D");

    fireEvent.click(pill);
    expect(onOpenDevTools).toHaveBeenCalledOnce();
  });

  it("no longer renders the work-panel toggle (each chat group owns its panel)", () => {
    // One window-level button cannot mean the right thing once more than one conversation is on screen, so the control moved
    // into the group header.
    renderWithProvider(defaultProps());
    expect(screen.queryByTestId(TEST_IDS.panePanelToggle)).toBeNull();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("shows the title zoom popover only away from the default level", () => {
 const view = render(<TooltipProvider><ThemeProvider initialAppearance={{ ...DEFAULT_APPEARANCE, zoomLevel: 1 }}><MainToolbar {...defaultProps()} /></ThemeProvider></TooltipProvider>);
 const indicator = screen.getByTestId("zoom-indicator");
 expect(indicator).toHaveClass("h-(--chrome-icon-button)", "w-(--chrome-icon-button)", "p-0");
 expect(indicator).not.toHaveClass("h-10", "w-10");
 expect(indicator).toHaveAttribute("aria-label", expect.stringContaining("120%"));
 fireEvent.click(indicator);
 expect(screen.getByText("120%")).toBeInTheDocument();
 // The reset action names the platform's own shortcut, as the settings zoom controls do.
 const platform = rendererShortcutPlatform();
 const resetAccelerator = defaultAccelerator("menu.resetZoom", platform);
 if (resetAccelerator === null) throw new Error("Expected a reset zoom shortcut");
 expect(screen.getByRole("button", { name: t("appearanceTab.shortcutLabel", { label: t("be_main.menuResetZoom"), shortcut: formatAccelerator(resetAccelerator, platform) }) })).toBeEnabled();
 view.unmount();
 render(<TooltipProvider><ThemeProvider initialAppearance={DEFAULT_APPEARANCE}><MainToolbar {...defaultProps()} /></ThemeProvider></TooltipProvider>);
 expect(screen.queryByTestId("zoom-indicator")).toBeNull();
});
