// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Card } from "../../../../components/ui/card.js";
import { chatSurface } from "../chat-surface.js";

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

  it("gives the card primitive no border, only the plane", () => {
    const card = classes((render(<Card />).container.firstElementChild as HTMLElement).className);
    expect(card).toContain("shadow-(--depth-plane)");
    expect(card).not.toContain("border");
    expect(card).not.toContain("shadow-e1");
  });
});
