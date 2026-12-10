import { describe, expect, it } from "vitest";
import { cn } from "../utils.js";

/** Classify theme text-scale utilities as font sizes so merging preserves text colors. */
describe("cn — theme type scale vs colour", () => {
  for (const size of ["text-body", "text-body-sm", "text-caption", "text-micro", "text-dense", "text-tiny"]) {
    it(`keeps a colour utility alongside ${size}`, () => {
      const merged = cn("bg-primary text-primary-foreground", `h-6 ${size}`);
      expect(merged).toContain("text-primary-foreground");
      expect(merged).toContain(size);
    });

    it(`still lets a later colour override an earlier one with ${size} present`, () => {
      const merged = cn(`text-primary-foreground ${size}`, "text-destructive");
      expect(merged).toContain("text-destructive");
      expect(merged).not.toContain("text-primary-foreground");
      expect(merged).toContain(size);
    });
  }

  it("still collapses two type-scale sizes down to the last one", () => {
    expect(cn("text-body", "text-caption")).toBe("text-caption");
  });

  it("still merges a scale step against the stock title steps above it", () => {
    expect(cn("text-micro", "text-lg")).toBe("text-lg");
    expect(cn("text-xl", "text-body-sm")).toBe("text-body-sm");
  });
});

describe("cn — elevation steps are shadows", () => {
  for (const step of ["shadow-e1", "shadow-e2", "shadow-e3", "shadow-e4",
    "shadow-depth-plane", "shadow-depth-raise", "shadow-depth-sink", "shadow-depth-sink-soft", "shadow-depth-primary"]) {
    it(`lets shadow-none replace ${step}`, () => {
      expect(cn(step, "shadow-none")).toBe("shadow-none");
      expect(cn("shadow-none", step)).toBe(step);
    });

    it(`keeps ${step} beside a shadow colour`, () => {
      expect(cn(step, "shadow-black/20")).toBe(`${step} shadow-black/20`);
    });
  }

  it("merges token shadows with the elevation steps, last one winning", () => {
    expect(cn("shadow-e1", "shadow-[var(--elevation-floating)]")).toBe("shadow-[var(--elevation-floating)]");
    expect(cn("shadow-[var(--elevation-floating)]", "shadow-e2")).toBe("shadow-e2");
    expect(cn("shadow-[var(--elevation-floating)]", "shadow-none")).toBe("shadow-none");
    expect(cn("shadow-e3", "shadow-(--depth-plane)")).toBe("shadow-(--depth-plane)");
    expect(cn("shadow-(--depth-plane)", "shadow-[var(--elevation-floating)]")).toBe("shadow-[var(--elevation-floating)]");
    expect(cn("shadow-[var(--elevation-floating)]", "shadow-black/20")).toBe("shadow-[var(--elevation-floating)] shadow-black/20");
  });

  it("lets a pressed sink replace the raise, and keeps the focus ring beside either", () => {
    expect(cn("shadow-depth-raise", "active:shadow-depth-sink")).toBe("shadow-depth-raise active:shadow-depth-sink");
    expect(cn("shadow-depth-raise", "shadow-(--depth-sink)")).toBe("shadow-(--depth-sink)");
    expect(cn("shadow-depth-raise", "focus-visible:ring-2", "ring-ring")).toBe("shadow-depth-raise focus-visible:ring-2 ring-ring");
  });

  it("collapses two elevation steps down to the last one", () => {
    expect(cn("shadow-e1", "shadow-e3")).toBe("shadow-e3");
  });
});

describe("cn — named radius tokens are radii", () => {
  it("merges rounded-control-sm with the other corner steps", () => {
    expect(cn("rounded-control-sm", "rounded-none")).toBe("rounded-none");
    expect(cn("rounded-lg", "rounded-control-sm")).toBe("rounded-control-sm");
  });

  it("merges the concentric radii with the stock steps, so a Button's md corner yields to them", () => {
    expect(cn("rounded-md", "rounded-nested")).toBe("rounded-nested");
    expect(cn("rounded-md", "rounded-chrome-control")).toBe("rounded-chrome-control");
    expect(cn("rounded-nested", "rounded-full")).toBe("rounded-full");
    expect(cn("rounded-md", "rounded-(--r-outer)")).toBe("rounded-(--r-outer)");
  });

  it("keeps a container's concentric declarations beside its own corner", () => {
    const merged = cn("rounded-(--r-outer) [--r-outer:var(--radius-md)] [--r-pad:--spacing(1)]", "w-56");
    expect(merged).toBe("rounded-(--r-outer) [--r-outer:var(--radius-md)] [--r-pad:--spacing(1)] w-56");
  });
});
