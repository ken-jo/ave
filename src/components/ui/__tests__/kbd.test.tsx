// @vitest-environment jsdom
/**
 * The one keycap. Five components each drew their own `<kbd>` with a different border, fill, padding and size; they now
 * all go through `Kbd`, so a keycap looks the same in a hint row, a menu, a settings list and the tour.
 */
import "../../../../test/renderer/setup.js";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Kbd } from "../kbd.js";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sourceFiles(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });
}

describe("Kbd", () => {
  it("draws the keycap surface at the inline size by default", () => {
    const { container } = render(<Kbd>⌘K</Kbd>);
    const key = container.querySelector("kbd");
    expect(key?.textContent).toBe("⌘K");
    const cls = key?.getAttribute("class") ?? "";
    for (const token of ["h-4", "text-tiny", "font-mono", "bg-kbd", "border-kbd-border", "rounded-sm"]) expect(cls).toContain(token);
  });

  it("stands on its own at the md size", () => {
    const cls = render(<Kbd size="md">Esc</Kbd>).container.querySelector("kbd")?.getAttribute("class") ?? "";
    expect(cls).toContain("h-5");
    expect(cls).toContain("text-dense");
    expect(cls).not.toContain("text-tiny");
  });

  it("takes its host's colour in the inherit tone and drops the surface in the plain tone", () => {
    const inherit = render(<Kbd tone="inherit">⇧⌘D</Kbd>).container.querySelector("kbd")?.getAttribute("class") ?? "";
    expect(inherit).toContain("text-current");
    expect(inherit).not.toContain("bg-kbd");
    const plain = render(<Kbd tone="plain">⌘0</Kbd>).container.querySelector("kbd")?.getAttribute("class") ?? "";
    expect(plain).toContain("border-transparent");
    expect(plain).not.toContain("bg-kbd");
  });

  it("passes attributes through and lets a caller add layout", () => {
    const key = render(<Kbd className="ml-1.5" data-testid="keys" aria-label="Command K">⌘K</Kbd>).getByTestId("keys");
    expect(key.getAttribute("aria-label")).toBe("Command K");
    expect(key.getAttribute("class")).toContain("ml-1.5");
  });

  it("is the only place in src that draws a <kbd>", () => {
    const root = join(__dirname, "../../..");
    const offenders = sourceFiles(root)
      .filter((path) => !path.endsWith(join("components", "ui", "kbd.tsx")))
      .filter((path) => /<kbd[\s>]/.test(readFileSync(path, "utf8")))
      .map((path) => relative(root, path));
    expect(offenders).toEqual([]);
  });
});
