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
    expect(b).toBeDisabled();
    if (!a) throw new Error("no first option");
    fireEvent.keyDown(a, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("c");
  });
});
