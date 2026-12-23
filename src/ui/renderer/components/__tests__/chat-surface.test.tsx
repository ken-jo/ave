// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Card } from "../../../../components/ui/card.js";
import { chatSurface, DECISION_PLATE, DECISION_PLATE_LIFTED } from "../chat-surface.js";
import { ComposerFrame } from "../Composer.js";

const classes = (value: string) => value.split(/\s+/).filter(Boolean);

describe("shell surfaces are shadow-only planes", () => {
  it("lifts the decision plate by stacking the raise on its own layers, so the two strings cannot drift apart", () => {
    const layers = (value: string, prefix: string) => {
      const match = new RegExp(`^${prefix}\\[(.*)\\]$`).exec(value);
      if (!match?.[1]) throw new Error(`not a ${prefix}[…] class: ${value}`);
      return match[1].split(",");
    };
    const plate = layers(DECISION_PLATE, "shadow-");
    expect(layers(DECISION_PLATE_LIFTED, "hover:shadow-")).toEqual([...plate, "var(--depth-raise)"]);
  });

  it("draws a raised chat surface as the depth plane, its border slot transparent so nothing shifts", () => {
    const raised = classes(chatSurface());
    expect(raised).toEqual(expect.arrayContaining(["border", "border-transparent", "shadow-(--depth-plane)"]));
    expect(raised).not.toContain("border-input-bar-border");
    expect(raised.join(" ")).not.toContain("elevation-raised");
  });

  it("draws a flat surface's edge as the base hairline, and leaves a floating one to its shadow's own hairline", () => {
    // Exaggerated-edge sweep (T4): the `ui-line` edge read as a drawn line on every notice and chip.
    expect(classes(chatSurface({ elevation: "flat" }))).toEqual(expect.arrayContaining(["border-border", "shadow-none"]));
    expect(classes(chatSurface({ elevation: "flat", edge: "quiet" }))).toEqual(expect.arrayContaining(["border-border-subtle", "shadow-none"]));
    // `--elevation-floating` already ends in an inset hairline; a drawn border on top doubled it.
    expect(classes(chatSurface({ elevation: "floating" }))).toEqual(expect.arrayContaining(["border-transparent", "shadow-[var(--elevation-floating)]"]));
    for (const elevation of ["raised", "floating", "flat", "well"] as const) {
      expect(classes(chatSurface({ elevation })), elevation).not.toContain("border-input-bar-border");
    }
    const css = readFileSync(join(__dirname, "../../../../styles.css"), "utf8");
    expect(css).toMatch(/--input-bar-border:\s*var\(--border\);/);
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

  it("frames the composer as the well, with a 1px line at once in its own border slot while focus is inside it", () => {
    const frame = render(<ComposerFrame><textarea /></ComposerFrame>).getByTestId("composer-frame");
    const cls = classes(frame.className);
    expect(cls).toEqual(expect.arrayContaining(["bg-sink", "shadow-(--depth-sink)", "border", "border-transparent", "focus-within:border-ui-line", "focus-within:transition-none"]));
    // A system palette paints the resting slot too, so only there an outline marks the focus.
    expect(cls.filter((token) => /outline/.test(token) && !token.startsWith("forced-colors:"))).toEqual([]);
    expect(cls).toEqual(expect.arrayContaining(["forced-colors:focus-within:outline-2", "forced-colors:focus-within:outline-[Highlight]"]));
    expect(cls.filter((token) => /ring-|border-input-bar-focus/.test(token))).toEqual([]);
    expect(frame.getAttribute("data-depth")).toBe("sink");
    expect(frame.getAttribute("data-depth-role")).toBe("composer");
  });

  it("draws the card that needs the user's answer as the plane with the signal halo: no border, no ring edge", () => {
    const signal = classes(chatSurface({ elevation: "signal" }));
    expect(signal).toEqual(expect.arrayContaining(["border-transparent", "bg-input-bar", "shadow-[var(--depth-plane),var(--signal-halo)]"]));
    // The halo rides the shadow slot, so the focus ring still composes over it, and nothing on the card draws a ring.
    expect(signal.filter((token) => /^ring|^outline|^border-(?!transparent$)/.test(token))).toEqual([]);
    // The recipe itself is a glow: its first layer has no spread-only edge.
    const css = readFileSync(join(__dirname, "../../../../styles.css"), "utf8");
    const halo = /--signal-halo:\s*([^;]+);/.exec(css)?.[1] ?? "";
    expect(halo).toMatch(/^0 0 18px 2px hsl\(var\(--signal-fill\)/);
    expect(halo).not.toMatch(/(?:^|,)\s*0 0 0 \d+px/);
    // Glow only: the plane drawn with it carries the one drop shadow.
    expect(halo.split(",")).toHaveLength(1);
  });

  it("gives the card primitive no border, only the plane", () => {
    const card = classes((render(<Card />).container.firstElementChild as HTMLElement).className);
    expect(card).toContain("shadow-(--depth-plane)");
    expect(card).not.toContain("border");
    expect(card).not.toContain("shadow-e1");
  });
});
