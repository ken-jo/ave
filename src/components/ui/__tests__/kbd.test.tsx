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
  it("keeps the text-sized chord on the themed line height", () => {
    const key = render(<Kbd size="text" className="ml-auto">Ctrl+Shift+O</Kbd>).getByText("Ctrl+Shift+O");
    expect(key.tagName).toBe("KBD");
    expect(key.className.split(" ").sort()).toEqual(["ml-auto", "text-tiny"]);
  });

  it("draws the keycap surface at the inline size by default", () => {
    const { container } = render(<Kbd>⌘K</Kbd>);
    const key = container.querySelector("kbd");
    expect(key?.textContent).toBe("⌘K");
    const cls = key?.getAttribute("class") ?? "";
    for (const token of ["h-4", "text-tiny", "font-mono", "bg-kbd", "rounded-sm"]) expect(cls).toContain(token);
  });

  it("is flat: no drawn side edge, only the faint lip under it (docs/DESIGN.md, Depth: keycap hints are flat)", () => {
    const cls = (render(<Kbd>⌘K</Kbd>).container.querySelector("kbd")?.getAttribute("class") ?? "").split(/\s+/);
    expect(cls).toContain("shadow-(--kbd-lip)");
    expect(cls.filter((token) => /^border(?:-|$)/.test(token) && token !== "border-0")).toEqual([]);
    expect(cls.filter((token) => /depth|inset/.test(token))).toEqual([]);
    // The stylesheet's own <kbd> rule agrees: no border, the same lip.
    const css = readFileSync(join(__dirname, "../../../styles.css"), "utf8");
    const rule = /\n {2}kbd \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).not.toMatch(/\bborder:/);
    expect(rule).toMatch(/box-shadow:\s*var\(--kbd-lip\)/);
    expect(css).toMatch(/--kbd-lip:\s*0 1px 0 0 hsl\(var\(--kbd-border\)\)/);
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
    expect(plain).toContain("shadow-none");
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

  it("draws approval-surface keycaps in the one keycap face", () => {
    // A question card and a surface approval card ask for the same decision at the same moment; their keys must not
    // switch between the mono keycap face and the sans label face.
    const root = join(__dirname, "../../..");
    for (const rel of ["ui/renderer/components/AskUserQuestionCard.tsx", "ui/renderer/components/permissions/UserOwnedSurfaceApprovalCard.tsx"]) {
      const keycaps = [...readFileSync(join(root, rel), "utf8").matchAll(/<Kbd\b[^>]*>/g)].map((m) => m[0]);
      expect(keycaps.length, rel).toBeGreaterThan(0);
      for (const tag of keycaps) {
        expect(tag, rel).not.toContain('tone="plain"');
        expect(tag, rel).not.toMatch(/font-(?:sans|mono)/);
      }
    }
    for (const tone of ["default", "inherit"] as const) {
      expect(render(<Kbd tone={tone}>Enter</Kbd>).container.querySelector("kbd")?.getAttribute("class"), tone).toContain("font-mono");
    }
  });
});
