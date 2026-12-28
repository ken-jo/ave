// @vitest-environment jsdom
import { setContainerWidths } from "../../../../../test/renderer/setup.js";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { t } from "../../../../i18n/runtime.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { InputActionBar, type InputActionBarProps } from "../InputActionBar.js";

const showMenu = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../hooks/use-native-context-menu.js", () => ({ useNativeMenu: () => showMenu }));
vi.mock("../../hooks/use-slash-picker-runtime.js", () => ({
  loadSlashPickerRuntime: async () => ({ mcpTools: [], mcpPrompts: [], pluginPrompts: [], skills: [] }),
}));

const originalUrl = window.location.href;
afterEach(() => {
  window.history.replaceState(null, "", originalUrl);
  showMenu.mockClear();
  act(() => setContainerWidths({ canvasWidth: Infinity }));
});

function composer(overrides: Partial<InputActionBarProps> = {}) {
  const props: InputActionBarProps = {
    plugins: [], onSelectPlugin: vi.fn(), onInsertSlashCommand: vi.fn(),
    onRunMcpPrompt: vi.fn(), onRunPluginPrompt: vi.fn(),
    slashPickerOpen: false, onSlashPickerOpenChange: vi.fn(),
    onAttach: vi.fn(), attachDisabled: false,
    rolePresets: [], activePresetId: "default", onSelectPreset: vi.fn(),
    isBusy: false, isSendDisabled: false, hasDraft: false, onSend: vi.fn(), onCancel: vi.fn(),
    ...overrides,
  };
  const view = (open: boolean) => <TooltipProvider><InputActionBar {...props} slashPickerOpen={open} /></TooltipProvider>;
  const { rerender } = render(view(false));
  const resize = (canvasWidth: number) => act(() => setContainerWidths({ canvasWidth }));
  resize(336);
  return { props, resize, user: userEvent.setup(), requestCommands: () => rerender(view(true)) };
}

describe("main composer leading actions", () => {
  it("collapses only in narrow composers and keeps attachment first in the two-item menu", async () => {
    const { user, props, resize } = composer();
    const leading = within(screen.getByTestId("iab-leading"));
    expect(leading.getAllByRole("button")).toHaveLength(1);
    await user.click(leading.getByRole("button", { name: t("inputActionBar.addActions") }));
    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAccessibleName(t("inputActionBar.attachFile"));
    expect(items[1]).toHaveAccessibleName(t("inputActionBar.commandsAndRoles"));
    await user.click(screen.getByTestId("iab-attach-button"));
    expect(props.onAttach).toHaveBeenCalledOnce();
    expect(showMenu).not.toHaveBeenCalled();
    resize(410);
    expect(leading.getByTestId("iab-add-button")).toBeTruthy();
    resize(420);
    expect(leading.getAllByRole("button")).toEqual([
      leading.getByTestId(TEST_IDS.slashPickerTrigger), leading.getByTestId("iab-attach-button"),
    ]);
  });

  it("shows the disabled reason and keeps commands keyboard accessible with focus returning on Escape", async () => {
    const { user, props } = composer({ attachDisabled: true });
    const add = screen.getByTestId("iab-add-button");
    add.focus();
    await user.keyboard("{Enter}");
    const attach = screen.getByTestId("iab-attach-button");
    expect(attach).toHaveAttribute("aria-disabled", "true");
    expect(attach).toHaveTextContent(t("inputActionBar.attachDisabledLimit"));
    await user.click(attach);
    expect(props.onAttach).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(add).toHaveFocus());
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(screen.getByTestId(TEST_IDS.slashPickerTrigger)).toHaveFocus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(showMenu).toHaveBeenCalledOnce());
  });

  it("dismisses the Add menu when widening and restores the direct command action without reopening on shrink", async () => {
    const { user, resize } = composer();
    await user.click(screen.getByTestId("iab-add-button"));
    expect(screen.getByRole("menu")).toBeTruthy();
    resize(791);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByTestId("iab-add-button")).toBeNull();
    await waitFor(() => expect(screen.getByTestId(TEST_IDS.slashPickerTrigger)).toHaveFocus());
    await user.click(screen.getByTestId(TEST_IDS.slashPickerTrigger));
    await waitFor(() => expect(showMenu).toHaveBeenCalledOnce());
    resize(336);
    expect(screen.getByTestId("iab-add-button")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("iab-add-button")).toHaveFocus();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens the requested native menu once from the visible Add anchor, bypassing the two-item menu", async () => {
    const { requestCommands, props } = composer();
    vi.spyOn(screen.getByTestId("iab-add-button"), "getBoundingClientRect").mockReturnValue(new DOMRect(12, 30, 26, 26));
    requestCommands();
    await waitFor(() => expect(showMenu).toHaveBeenCalledOnce());
    expect(showMenu).toHaveBeenCalledWith({ x: 12, y: 56 }, expect.any(Array));
    expect(props.onSlashPickerOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps the sole remote action directly accessible without exposing native commands", async () => {
    window.history.replaceState(null, "", "?aveWindow=remote");
    const { props, user, requestCommands } = composer();
    await user.click(screen.getByTestId("iab-attach-button"));
    expect(props.onAttach).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("iab-add-button")).toBeNull();
    requestCommands();
    expect(props.onSlashPickerOpenChange).toHaveBeenCalledWith(false);
    expect(showMenu).not.toHaveBeenCalled();
  });
});
