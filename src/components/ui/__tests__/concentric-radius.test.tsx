// @vitest-environment jsdom
/**
 * Concentric corners (docs/DESIGN.md, Shape): inner radius = outer radius − border − padding.
 *
 * A container declares its corner as `--r-outer` and the border plus padding to its rounded child as `--r-pad`; the
 * child takes `rounded-nested`. jsdom does not compute `calc()`/`max()`, so these assertions pin the contract — the
 * formula in src/styles.css and which primitive declares and consumes what — and the concentric e2e
 * (test/e2e/ui/concentric-radius.spec.ts) measures the rendered corners at two type scales.
 */
import "../../../../test/renderer/setup.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { chatSurface } from "../../../ui/renderer/components/chat-surface.js";
import { HEADER_BUTTON_CLASS } from "../../../ui/renderer/components/PaneFrame.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../dropdown-menu.js";
import { Segmented } from "../segmented.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../select.js";
import { Tabs, TabsList, TabsTrigger, VerticalTabsList } from "../tabs.js";

const css = readFileSync(join(__dirname, "../../../styles.css"), "utf8");

function declaration(name: string): string {
  const match = new RegExp(`${name}:\\s*([^;]+);`).exec(css);
  if (!match) throw new Error(`styles.css declares no ${name}`);
  return (match[1] ?? "").replace(/\s+/g, " ").trim();
}

function query(selector: string, root: ParentNode = document): Element {
  const element = root.querySelector(selector);
  if (!element) throw new Error(`Nothing matches ${selector}`);
  return element;
}

/** The container's `--r-outer`/`--r-pad` declarations, as written in its class list. */
function nestingOf(element: Element): { outer: string | undefined; pad: string | undefined; ownCorner: boolean } {
  const classes = element.className.split(/\s+/);
  const value = (name: string) => classes.find((c) => c.startsWith(`[${name}:`))?.slice(name.length + 2, -1);
  return { outer: value("--r-outer"), pad: value("--r-pad"), ownCorner: classes.includes("rounded-(--r-outer)") };
}

describe("concentric radius tokens", () => {
  it("derives a nested corner from the container's corner and gap, with a 1.5px floor and the md step as its cap", () => {
    expect(declaration("--radius-nested")).toBe("min(var(--radius-md), max(1.5px, calc(var(--r-outer) - var(--r-pad))))");
  });

  it("gives a shell card's header-band controls the same rule, with the band's own gap", () => {
    expect(declaration("--radius-chrome-control")).toBe(
      "min(var(--radius-md), max(1.5px, calc(var(--shell-card-radius) - (var(--chrome-band-height) - var(--chrome-icon-button)) / 2)))",
    );
  });

  it("derives the shell card corner from the OS window corner less the card inset, per platform", () => {
    expect(declaration("--shell-card-radius")).toBe("max(4px, calc(var(--window-radius) - var(--shell-card-inset)))");
    expect(declaration("--window-radius")).toBe("0px");
    expect(css).toMatch(/html\[data-platform="darwin"\]\s*\{\s*--window-radius:\s*16px;\s*\}/);
    expect(css).toMatch(/html\[data-platform="win32"\]\s*\{\s*--window-radius:\s*8px;\s*\}/);
  });

  it("derives the composer box outward from its corner button, so the button's md corner is concentric", () => {
    expect(declaration("--composer-pad")).toBe("calc(1px + var(--composer-corner-gap))");
    expect(declaration("--composer-radius")).toBe("calc(var(--radius-md) + var(--composer-pad))");
    const frame = chatSurface({ elevation: "well", shape: "composer" });
    expect(frame).toContain("rounded-(--r-outer)");
    expect(frame).toContain("[--r-outer:var(--composer-radius)]");
    expect(frame).toContain("[--r-pad:var(--composer-pad)]");
    expect(frame).not.toContain("rounded-xl");
  });

  it("rounds the pane header band's controls with the chrome-control step", () => {
    expect(HEADER_BUTTON_CLASS.split(" ")).toContain("rounded-chrome-control");
  });
});

describe("primitives that nest a rounded child", () => {
  it("dropdown: the 1px border and p-1 sit between the md box and its rows", () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger>open</DropdownMenuTrigger>
        <DropdownMenuContent data-testid="content">
          <DropdownMenuItem data-testid="item">Row</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    expect(nestingOf(screen.getByTestId("content"))).toEqual({ outer: "var(--radius-md)", pad: "calc(--spacing(1)+1px)", ownCorner: true });
    expect(screen.getByTestId("item").className.split(" ")).toContain("rounded-nested");
  });

  it("select: the ring draws outside the lg box, so only p-1 sits between it and its rows", () => {
    render(
      <Select open defaultValue="a">
        <SelectTrigger><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="a" data-testid="item">A</SelectItem>
        </SelectContent>
      </Select>,
    );
    const content = query('[data-slot="select-content"]');
    expect(nestingOf(content)).toEqual({ outer: "var(--radius-lg)", pad: "--spacing(1)", ownCorner: true });
    expect(screen.getByTestId("item").className.split(" ")).toContain("rounded-nested");
  });

  it("tabs: p-1 sits between the md list and its triggers; a boxless vertical list hands them the sm step", () => {
    render(
      <Tabs defaultValue="a">
        <TabsList data-testid="list">
          <TabsTrigger value="a" data-testid="trigger">A</TabsTrigger>
        </TabsList>
        <VerticalTabsList data-testid="vertical">
          <TabsTrigger value="b">B</TabsTrigger>
        </VerticalTabsList>
      </Tabs>,
    );
    expect(nestingOf(screen.getByTestId("list"))).toEqual({ outer: "var(--radius-md)", pad: "--spacing(1)", ownCorner: true });
    expect(screen.getByTestId("trigger").className.split(" ")).toContain("rounded-nested");
    const vertical = nestingOf(screen.getByTestId("vertical"));
    expect({ outer: vertical.outer, pad: vertical.pad }).toEqual({ outer: "var(--radius-sm)", pad: "0px" });
  });

  it("segmented: p-0.5 sits between the md track and both its plate and its options", () => {
    render(
      <Segmented
        aria-label="Range"
        value="day"
        onValueChange={() => {}}
        options={[{ value: "day", label: "Day", testId: "seg-day" }, { value: "week", label: "Week", testId: "seg-week" }]}
        data-testid="seg"
      />,
    );
    const track = screen.getByTestId("seg");
    expect(nestingOf(track)).toEqual({ outer: "var(--radius-md)", pad: "--spacing(0.5)", ownCorner: true });
    expect(query("[data-selection-plate]", track).className.split(" ")).toContain("rounded-nested");
    expect(screen.getByTestId("seg-day").className.split(" ")).toContain("rounded-nested");
  });
});
