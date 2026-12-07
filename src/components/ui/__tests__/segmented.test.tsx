// @vitest-environment jsdom
/**
 * The segmented control (docs/DESIGN.md, Depth): a value track. The track is a recess, the chosen option sits on one raised
 * plate that slides between options, and the others are flat. It is a radio group: one tab stop, arrows move and choose.
 */
import "../../../../test/renderer/setup.js";
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Segmented } from "../segmented.js";

const OPTIONS = [
  { value: "day", label: "Day", testId: "seg-day" },
  { value: "week", label: "Week", testId: "seg-week" },
  { value: "month", label: "Month", testId: "seg-month" },
] as const;

function Harness({ onChange }: { onChange?: (value: string) => void }) {
  const [value, setValue] = useState<"day" | "week" | "month">("week");
  return (
    <Segmented
      aria-label="Range"
      value={value}
      onValueChange={(next) => { setValue(next); onChange?.(next); }}
      options={OPTIONS}
      data-testid="seg"
    />
  );
}

function Tabs({ onChange, refs }: { onChange?: (value: string) => void; refs?: Record<string, HTMLButtonElement | null> }) {
  const [value, setValue] = useState<"day" | "week" | "month">("week");
  return (
    <Segmented
      semantics="tabs"
      aria-label="Stage"
      value={value}
      onValueChange={(next) => { setValue(next); onChange?.(next); }}
      options={OPTIONS.map((option) => ({
        ...option,
        ref: (node: HTMLButtonElement | null) => { if (refs) refs[option.value] = node; },
        attributes: { "data-drop-enabled": option.value !== "month", "data-drop-target": option.value === "day" || undefined },
        className: "data-drop-target:ring-2",
      }))}
      data-testid="tabs"
    />
  );
}

const classes = (element: Element | null): string[] => (element ? Array.from(element.classList) : []);

describe("Segmented", () => {
  it("is a radio group with one checked option and one tab stop", () => {
    render(<Harness />);
    const group = screen.getByRole("radiogroup", { name: "Range" });
    expect(group).toBe(screen.getByTestId("seg"));
    const radios = screen.getAllByRole("radio");
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);
    expect(screen.getByTestId("seg-week")).toBe(radios[1]);
  });

  it("moves and chooses with the arrow keys, wrapping at the ends, and Home and End jump", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const week = screen.getByTestId("seg-week");
    week.focus();
    fireEvent.keyDown(week, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("month");
    expect(document.activeElement).toBe(screen.getByTestId("seg-month"));
    fireEvent.keyDown(screen.getByTestId("seg-month"), { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("day");
    fireEvent.keyDown(screen.getByTestId("seg-day"), { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith("month");
    fireEvent.keyDown(screen.getByTestId("seg-month"), { key: "Home" });
    expect(onChange).toHaveBeenLastCalledWith("day");
    fireEvent.keyDown(screen.getByTestId("seg-day"), { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith("month");
    fireEvent.click(screen.getByTestId("seg-week"));
    expect(onChange).toHaveBeenLastCalledWith("week");
  });

  it("draws the track as a recess and the chosen option on one raised plate, with an outline focus", () => {
    render(<Harness />);
    const group = screen.getByRole("radiogroup");
    expect(classes(group)).toEqual(expect.arrayContaining(["bg-sink", "shadow-(--depth-sink)", "relative"]));
    expect(group.getAttribute("data-depth")).toBe("sink");
    expect(group.getAttribute("data-depth-role")).toBe("track");
    const plate = group.querySelector("[data-selection-plate]");
    expect(plate?.getAttribute("aria-hidden")).toBe("true");
    expect(classes(plate)).toEqual(expect.arrayContaining(["from-raise-top", "to-raise-bottom", "shadow-(--depth-raise)"]));
    expect(plate?.getAttribute("data-depth")).toBe("raise");
    expect(plate?.getAttribute("data-depth-role")).toBe("selected");
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio.getAttribute("data-plate-id")).not.toBeNull();
      expect(classes(radio)).toEqual(expect.arrayContaining(["focus-visible:outline-2", "focus-visible:outline-ring"]));
      expect(classes(radio).filter((token) => /shadow|ring-|border/.test(token))).toEqual([]);
    }
  });

  it("skips a disabled option with the arrows and never chooses it", () => {
    const onChange = vi.fn();
    render(
      <Segmented aria-label="Mode" value="a" onValueChange={onChange}
        options={[{ value: "a", label: "A" }, { value: "b", label: "B", disabled: true }, { value: "c", label: "C" }]} />,
    );
    const [a, b] = screen.getAllByRole("radio");
    expect(b).toHaveAttribute("aria-disabled", "true");
    if (!a) throw new Error("no first option");
    fireEvent.keyDown(a, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("c");
  });

  it("keeps one tab stop when the value is missing or disabled: the first enabled option", () => {
    const options = [{ value: "a", label: "A", disabled: true }, { value: "b", label: "B" }, { value: "c", label: "C" }];
    const { rerender } = render(<Segmented aria-label="Mode" value="gone" onValueChange={() => {}} options={options} />);
    expect(screen.getAllByRole("radio").map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);
    rerender(<Segmented aria-label="Mode" value="a" onValueChange={() => {}} options={options} />);
    expect(screen.getAllByRole("radio").map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);
  });

  it("keeps focus on an option that becomes disabled (a save in flight) and ignores it until enabled", () => {
    const onChange = vi.fn();
    const options = (disabled: boolean) => [{ value: "a", label: "A", disabled }, { value: "b", label: "B", disabled }];
    const { rerender } = render(<Segmented aria-label="Mode" value="a" onValueChange={onChange} options={options(false)} />);
    const [a, b] = screen.getAllByRole("radio");
    if (!a || !b) throw new Error("no options");
    a.focus();
    rerender(<Segmented aria-label="Mode" value="a" onValueChange={onChange} options={options(true)} />);
    expect(document.activeElement).toBe(a);
    expect(a).not.toHaveAttribute("disabled");
    fireEvent.click(b);
    fireEvent.keyDown(a, { key: "ArrowRight" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("wraps its options onto more rows when asked, and clips a filled option's label instead of overflowing", () => {
    const { rerender } = render(<Segmented aria-label="Language" value="a" onValueChange={() => {}} wrap
      options={[{ value: "a", label: "English" }, { value: "b", label: "한국어" }]} data-testid="track" />);
    expect(classes(screen.getByTestId("track"))).toContain("flex-wrap");
    rerender(<Segmented aria-label="Filter" value="a" onValueChange={() => {}} fill
      options={[{ value: "a", label: "All" }, { value: "b", label: "Changed" }]} data-testid="track" />);
    for (const radio of screen.getAllByRole("radio")) expect(classes(radio)).toEqual(expect.arrayContaining(["min-w-0", "overflow-hidden"]));
  });

  describe("in tab semantics", () => {
    it("is a tab list of tabs with one selected tab and one tab stop, on the same recessed track and raised plate", () => {
      render(<Tabs />);
      const list = screen.getByRole("tablist", { name: "Stage" });
      expect(list).toBe(screen.getByTestId("tabs"));
      expect(screen.queryByRole("radiogroup")).toBeNull();
      expect(list.getAttribute("data-depth")).toBe("sink");
      expect(list.querySelector("[data-selection-plate]")?.getAttribute("data-depth")).toBe("raise");
      const tabs = screen.getAllByRole("tab");
      expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
      expect(tabs.every((tab) => !tab.hasAttribute("aria-checked"))).toBe(true);
      expect(tabs.map((tab) => tab.getAttribute("data-state"))).toEqual(["inactive", "active", "inactive"]);
      expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1]);
    });

    it("moves, selects and takes focus with the arrow keys, Home and End", () => {
      const onChange = vi.fn();
      render(<Tabs onChange={onChange} />);
      const week = screen.getByTestId("seg-week");
      week.focus();
      fireEvent.keyDown(week, { key: "ArrowRight" });
      expect(onChange).toHaveBeenLastCalledWith("month");
      expect(document.activeElement).toBe(screen.getByTestId("seg-month"));
      expect(screen.getByTestId("seg-month").getAttribute("aria-selected")).toBe("true");
      expect(screen.getByTestId("seg-month").tabIndex).toBe(0);
      fireEvent.keyDown(screen.getByTestId("seg-month"), { key: "ArrowRight" });
      expect(onChange).toHaveBeenLastCalledWith("day");
      fireEvent.keyDown(screen.getByTestId("seg-day"), { key: "End" });
      expect(onChange).toHaveBeenLastCalledWith("month");
      fireEvent.keyDown(screen.getByTestId("seg-month"), { key: "Home" });
      expect(onChange).toHaveBeenLastCalledWith("day");
    });

    it("hands each option's element to its ref and merges its own marks and classes, keeping the primitive's", () => {
      const refs: Record<string, HTMLButtonElement | null> = {};
      render(<Tabs refs={refs} />);
      expect(refs.day).toBe(screen.getByTestId("seg-day"));
      expect(refs.month).toBe(screen.getByTestId("seg-month"));
      const day = screen.getByTestId("seg-day");
      expect(day.getAttribute("data-drop-target")).toBe("true");
      expect(day.getAttribute("data-drop-enabled")).toBe("true");
      expect(screen.getByTestId("seg-month").getAttribute("data-drop-enabled")).toBe("false");
      expect(screen.getByTestId("seg-week").hasAttribute("data-drop-target")).toBe(false);
      expect(classes(day)).toEqual(expect.arrayContaining(["data-drop-target:ring-2", "focus-visible:outline-ring"]));
      expect(day.getAttribute("data-plate-id")).toBe("day");
      expect(day.getAttribute("role")).toBe("tab");
    });
  });
});
