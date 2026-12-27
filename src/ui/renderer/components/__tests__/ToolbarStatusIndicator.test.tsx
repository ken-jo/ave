// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { ToolbarStatusIndicator, type ToolbarStatusItem } from "../ToolbarStatusIndicator.js";

const FAILED: ToolbarStatusItem = {
  id: "bootstrap", tone: "destructive", icon: AlertTriangle, label: "Failed", message: "It failed.", detail: { text: "raw one", raw: true },
  actions: [{ label: "Retry", onClick: vi.fn(), testId: "retry" }],
  dismiss: { label: "Dismiss this notice", onClick: vi.fn(), testId: "dismiss" },
};
const UPDATE: ToolbarStatusItem = {
  id: "app-update", tone: "info", icon: RefreshCw, label: "v2", message: "Version 2 is available.",
  actions: [{ label: "Download", onClick: vi.fn(), testId: "download" }],
};
const RUNNING: ToolbarStatusItem = { id: "bootstrap", tone: "muted", icon: RefreshCw, busy: true, label: "Installing", message: "Installing." };

function Harness({ items, iconOnly, onEmptied }: { items: ToolbarStatusItem[]; iconOnly?: boolean; onEmptied?: () => void }) {
  return <TooltipProvider delayDuration={0}><ToolbarStatusIndicator items={items} iconOnly={iconOnly} onEmptied={onEmptied} /></TooltipProvider>;
}

describe("ToolbarStatusIndicator", () => {
  it("labels itself with the most serious state and how many more wait, and draws no number on the icon", () => {
    const { rerender } = render(<Harness items={[UPDATE, FAILED]} />);
    const pill = screen.getByTestId("toolbar-status-indicator");
    expect(pill).toHaveTextContent("Failed+1");
    rerender(<Harness items={[UPDATE, FAILED]} iconOnly />);
    expect(pill.textContent).toBe("");
    expect(pill).toHaveAccessibleName(/It failed\..*1/);
    rerender(<Harness items={[UPDATE]} />);
    expect(screen.queryByTestId("toolbar-status-more")).toBeNull();
  });

  it("clears a state only through its worded action: nothing in the popover looks like closing it", async () => {
    const user = userEvent.setup();
    render(<Harness items={[FAILED]} />);
    await user.click(screen.getByTestId("toolbar-status-indicator"));
    expect(screen.getAllByRole("button", { hidden: false }).filter((button) => button.closest("[role=dialog]")).map((button) => button.textContent))
      .toEqual(["Retry", "자세히", "Dismiss this notice"]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(screen.getByTestId("toolbar-status-indicator"));
    await user.click(document.body);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(FAILED.dismiss?.onClick).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("toolbar-status-indicator"));
    await user.click(screen.getByTestId("dismiss"));
    await waitFor(() => expect(FAILED.dismiss?.onClick).toHaveBeenCalledOnce());
  });

  it("makes only the first row's action solid", async () => {
    render(<Harness items={[UPDATE, FAILED]} />);
    await userEvent.setup().click(screen.getByTestId("toolbar-status-indicator"));
    expect(screen.getByTestId("retry").className).toContain("text-primary-foreground");
    expect(screen.getByTestId("download").className).not.toContain("text-primary-foreground");
  });

  it("keeps opened details through a repeat of the state and closes them when their text changes", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Harness items={[FAILED]} />);
    await user.click(screen.getByTestId("toolbar-status-indicator"));
    await user.click(screen.getByTestId("toolbar-status-details"));
    rerender(<Harness items={[{ ...FAILED, message: "It failed again." }]} />);
    expect(screen.getByTestId("toolbar-status-detail")).toHaveTextContent("raw one");
    rerender(<Harness items={[{ ...FAILED, detail: { text: "raw two", raw: true } }]} />);
    expect(screen.queryByTestId("toolbar-status-detail")).toBeNull();
    expect(screen.getByTestId("toolbar-status-details")).toHaveAttribute("aria-expanded", "false");
  });

  it("hands focus on when the last state ends while its open explanation holds focus, and not when focus is elsewhere", async () => {
    const user = userEvent.setup();
    const onEmptied = vi.fn();
    // jsdom reports no document focus while a blur is dispatched; a browser window in front does.
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { rerender } = render(<Harness items={[RUNNING]} onEmptied={onEmptied} />);
    await user.click(screen.getByTestId("toolbar-status-indicator"));
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    rerender(<Harness items={[]} onEmptied={onEmptied} />);
    expect(onEmptied).toHaveBeenCalledOnce();

    rerender(<Harness items={[RUNNING]} onEmptied={onEmptied} />);
    rerender(<Harness items={[]} onEmptied={onEmptied} />);
    expect(onEmptied).toHaveBeenCalledOnce();
  });

  it("shows the tooltip on a keyboard visit but not when focus returns from the popover", async () => {
    const user = userEvent.setup();
    render(<Harness items={[FAILED]} />);
    const pill = screen.getByTestId("toolbar-status-indicator");
    act(() => pill.focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent("It failed.");
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(pill).toHaveFocus());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
