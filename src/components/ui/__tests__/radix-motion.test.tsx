// @vitest-environment jsdom
/**
 * Radix content animates through `.ave-float` and `.ave-dialog-*` (styles.css). The earlier `animate-in` classes came from
 * a stylesheet that was never imported and the `[data-radix-dialog-*]` selectors matched nothing, so every dialog, menu
 * and select opened and closed without motion. These tests hold the hooks the stylesheet keys on.
 */
import "../../../../test/renderer/setup.js";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../dialog.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../dropdown-menu.js";
import { Popover, PopoverContent, PopoverTrigger } from "../popover.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../select.js";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../tooltip.js";

const DEAD_VOCABULARY = /(^|\s)(?:[a-z-]+:)*(?:animate-in|animate-out|fade-in-\d+|fade-out-\d+|zoom-in-\d+|zoom-out-\d+|slide-in-from-\S+)(?=\s|$)/;

function expectFloat(element: Element | null, origin: string) {
  expect(element).not.toBeNull();
  const cls = element?.getAttribute("class") ?? "";
  expect(cls.split(/\s+/)).toContain("ave-float");
  expect(cls).toContain(`origin-(${origin})`);
  expect(cls).not.toMatch(DEAD_VOCABULARY);
}

describe("Radix motion hooks", () => {
  it("dialog overlay and content carry the dialog motion classes", () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>t</DialogTitle>
          <DialogDescription>d</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    const content = screen.getByRole("dialog");
    expect(content).toHaveClass("ave-dialog-content");
    expect(content).toHaveAttribute("data-state", "open");
    expect(content.className).not.toMatch(DEAD_VOCABULARY);
    const overlay = document.querySelector(".ave-dialog-overlay");
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute("class")).not.toMatch(DEAD_VOCABULARY);
  });

  it("popover, menu and tooltip content float from their Radix origin", () => {
    render(
      <TooltipProvider>
        <Popover open>
          <PopoverTrigger>p</PopoverTrigger>
          <PopoverContent data-testid="popover">body</PopoverContent>
        </Popover>
        <DropdownMenu open modal={false}>
          <DropdownMenuTrigger>m</DropdownMenuTrigger>
          <DropdownMenuContent data-testid="menu"><DropdownMenuItem>i</DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu>
        <Tooltip open>
          <TooltipTrigger>t</TooltipTrigger>
          <TooltipContent data-testid="tooltip">tip</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    expectFloat(screen.getByTestId("popover"), "--radix-popover-content-transform-origin");
    expectFloat(screen.getByTestId("menu"), "--radix-dropdown-menu-content-transform-origin");
    const tooltip = screen.getByTestId("tooltip");
    expectFloat(tooltip, "--radix-tooltip-content-transform-origin");
    expect(tooltip).toHaveClass("ave-float-quick");
    // Tooltip content states are `delayed-open`/`instant-open`, which the stylesheet's open rule lists.
    expect(tooltip.getAttribute("data-state")).toMatch(/^(?:delayed|instant)-open$/);
  });

  it("select content floats from its Radix origin", () => {
    render(
      <Select open value="a">
        <SelectTrigger><SelectValue /></SelectTrigger>
        <SelectContent data-testid="select"><SelectItem value="a">A</SelectItem></SelectContent>
      </Select>,
    );
    expectFloat(screen.getByTestId("select"), "--radix-select-content-transform-origin");
  });
});
