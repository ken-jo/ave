// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Card } from "../../../../components/ui/card.js";
import { chatSurface } from "../chat-surface.js";
import { ComposerFrame } from "../Composer.js";

const classes = (value: string) => value.split(/\s+/).filter(Boolean);

describe("shell surfaces are shadow-only planes", () => {
  it("draws a raised chat surface as the depth plane, its border slot transparent so nothing shifts", () => {
    const raised = classes(chatSurface());
    expect(raised).toEqual(expect.arrayContaining(["border", "border-transparent", "shadow-(--depth-plane)"]));
    expect(raised).not.toContain("border-input-bar-border");
    expect(raised.join(" ")).not.toContain("elevation-raised");
  });

  it("keeps the drawn edge on flat and floating surfaces, in both edge weights", () => {
    expect(classes(chatSurface({ elevation: "floating" }))).toEqual(expect.arrayContaining(["border-input-bar-border", "shadow-[var(--elevation-floating)]"]));
    expect(classes(chatSurface({ elevation: "flat", edge: "quiet" }))).toEqual(expect.arrayContaining(["border-border-subtle", "shadow-none"]));
    expect(classes(chatSurface({ elevation: "flat" }))).not.toContain("border-transparent");
  });

  it("draws the composer well as the one recess, on the sink ground, with no colour transition the outline could ride", () => {
    const well = classes(chatSurface({ elevation: "well" }));
    expect(well).toEqual(expect.arrayContaining(["border-transparent", "bg-sink", "shadow-(--depth-sink)"]));
    expect(well).not.toContain("bg-input-bar");
    expect(well.filter((token) => /^transition(?:-colors|-all)?$/.test(token))).toEqual([]);
    for (const elevation of ["raised", "floating", "flat"] as const) {
      expect(classes(chatSurface({ elevation })), elevation).toContain("bg-input-bar");
      expect(classes(chatSurface({ elevation })), elevation).not.toContain("bg-sink");
    }
  });

  it("frames the composer as the well, with the 2px foreground outline while focus is inside it", () => {
    const frame = render(<ComposerFrame><textarea /></ComposerFrame>).getByTestId("composer-frame");
    const cls = classes(frame.className);
    expect(cls).toEqual(expect.arrayContaining(["bg-sink", "shadow-(--depth-sink)", "focus-within:outline-2", "focus-within:outline-offset-2", "focus-within:outline-ring"]));
    expect(cls.filter((token) => /ring-|border-input-bar-focus/.test(token))).toEqual([]);
    expect(frame.getAttribute("data-depth")).toBe("sink");
    expect(frame.getAttribute("data-depth-role")).toBe("composer");
  });

  it("gives the card primitive no border, only the plane", () => {
    const card = classes((render(<Card />).container.firstElementChild as HTMLElement).className);
    expect(card).toContain("shadow-(--depth-plane)");
    expect(card).not.toContain("border");
    expect(card).not.toContain("shadow-e1");
  });
});
