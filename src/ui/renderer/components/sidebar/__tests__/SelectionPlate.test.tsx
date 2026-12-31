// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TooltipProvider } from "../../../../../components/ui/tooltip.js";
import { Rail, RailButton } from "../Rail.js";
import { PlateList, plateRow } from "../SelectionPlate.js";
import { treeRowTone } from "../SurfaceRow.js";

// The plate's fill is `selection-plate`, a solved ground a step from both the card and the glass surface in every scheme; the
// raise gradient's top is the plane itself in a light scheme, so a plate drawn with it vanished on the card. The raise shadow
// keeps it convex.
const RAISE = ["bg-selection-plate", "shadow-(--depth-raise)"];

function rail(selectedId: string | null) {
  return (
    <TooltipProvider>
      <Rail
        selectedId={selectedId}
        project={null}
        launchers={null}
        views={(
          <>
            <RailButton label="Work board" icon={<span />} plateId="work-board" current={selectedId === "work-board"} data-testid="board" />
            <RailButton label="Memory" icon={<span />} plateId="memory" current={selectedId === "memory"} data-testid="memory" />
          </>
        )}
        footer={<RailButton label="Settings" icon={<span />} plateId="settings" current={selectedId === "settings"} data-testid="settings" />}
      />
    </TooltipProvider>
  );
}

const plateOf = (container: HTMLElement) => container.querySelector<HTMLElement>("[data-selection-plate]");

describe("selection plate", () => {
  it("draws the rail's current view on one convex plate, with the button itself flat and no side bar", () => {
    const view = render(rail("memory"));
    const plate = plateOf(view.container);
    expect(plate?.className.split(/\s+/)).toEqual(expect.arrayContaining(RAISE));
    expect(plate).toHaveAttribute("aria-hidden", "true");
    expect(plate?.style.visibility).toBe("visible");
    const current = screen.getByTestId("memory");
    expect(current).toHaveAttribute("aria-current", "page");
    expect(current).toHaveAttribute("data-plate-id", "memory");
    expect(current.className).toContain("text-foreground");
    expect(current.className).not.toMatch(/bg-primary|text-primary/);
    // The left selection bar is gone: the raise is the selection.
    expect(current.querySelector(".w-0\\.5")).toBeNull();
    // The rail plate itself is a plane, borderless.
    expect(screen.getByTestId("sidebar-rail").className).toContain("shadow-(--depth-plane)");
    // A shell card: forced colours give it the shared edge as an outline.
    expect(screen.getByTestId("sidebar-rail").className).toContain("ave-shell-card");
    expect(screen.getByTestId("sidebar-rail").className).not.toContain("ave-surface-raised");
  });

  it("hides the plate when no rail view is current", () => {
    const view = render(rail(null));
    expect(plateOf(view.container)?.style.visibility).toBe("hidden");
    view.rerender(rail("settings"));
    expect(plateOf(view.container)?.style.visibility).toBe("visible");
  });

  it("gives a plain list one plate under the row it names", () => {
    const view = render(
      <PlateList selectedId="b">
        <button type="button" {...plateRow("a")}>a</button>
        <button type="button" {...plateRow("b")}>b</button>
      </PlateList>,
    );
    expect(view.container.querySelectorAll("[data-selection-plate]")).toHaveLength(1);
    expect(plateOf(view.container)?.style.visibility).toBe("visible");
  });

  it("keeps both selected recent items flat and paints only the row without a moving plate", () => {
    expect(treeRowTone(false, false)).toBe("text-muted-foreground hover:bg-muted hover:text-foreground");
    expect(treeRowTone(true, true)).toBe("font-medium text-foreground");
    expect(treeRowTone(true, false)).toBe("bg-selection-plate font-medium text-foreground");
  });

  it("hands the rail's buttons and plate the corner of the conversation rows", () => {
    const view = render(rail("memory"));
    const classes = screen.getByTestId("sidebar-rail").className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["[--r-outer:var(--radius-md)]", "[--r-pad:0px]"]));
    expect(screen.getByTestId("memory").className).toContain("rounded-nested");
    expect(plateOf(view.container)?.className).toContain("rounded-nested");
  });
});
