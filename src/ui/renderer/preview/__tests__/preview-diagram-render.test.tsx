// @vitest-environment jsdom
/** Diagrams go through the real library here: what it draws, and what it must never let into the page. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PreviewContent } from "../preview-renderers.js";

afterEach(cleanup);

async function diagramDocument(text: string): Promise<Document> {
  render(<PreviewContent descriptor={{ text, path: "flow.mmd" }} />);
  const frame = await screen.findByTestId("chat-side-panel-mermaid-frame", undefined, { timeout: 15_000 });
  expect(frame.getAttribute("sandbox")).toBe("");
  return new DOMParser().parseFromString(frame.getAttribute("srcdoc") ?? "", "text/html");
}

describe("diagram preview", () => {
  it("draws labels, Korean text included", async () => {
    const page = await diagramDocument('flowchart LR\n  A[Start] --> B["두 번째 상자"]');
    const drawn = page.querySelector("svg")?.textContent ?? "";
    expect(drawn).toContain("Start");
    expect(drawn).toContain("두 번째 상자");
  }, 30_000);

  it("typesets TeX between $$ delimiters instead of showing its source", async () => {
    const page = await diagramDocument('flowchart LR\n  A["$$x^2$$"] --> B[End]');
    const drawn = page.querySelector("svg")?.textContent ?? "";
    expect(drawn).toContain("End");
    expect(drawn).not.toContain("$$");
  }, 30_000);

  it("keeps scripts, handlers and script addresses in the source out of the drawing", async () => {
    const page = await diagramDocument([
      '%%{init: {"securityLevel": "loose", "themeCSS": "@import url(https://attacker.example/x.css);"}}%%',
      "flowchart LR",
      '  A["<img src=x onerror=alert(1)><script>alert(2)</script>hi"] --> B["<a href=\'javascript:alert(3)\'>go</a>"]',
      '  click B "javascript:alert(4)"',
    ].join("\n"));
    const svg = page.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.querySelectorAll("script, img, image, iframe, foreignObject")).toHaveLength(0);
    for (const element of svg?.querySelectorAll("*") ?? []) {
      for (const { name, value } of element.attributes) {
        expect(name).not.toMatch(/^on/i);
        expect(value).not.toMatch(/javascript:|attacker\.example/i);
      }
    }
    expect([...page.querySelectorAll("style")].map((style) => style.textContent).join("")).not.toContain("attacker.example");
  }, 30_000);

  it("shows the source when it is not a diagram", async () => {
    render(<PreviewContent descriptor={{ text: "flowchart LR\n  A --> --> B", path: "flow.mmd" }} />);
    const fallback = await screen.findByTestId("chat-side-panel-mermaid-fallback", undefined, { timeout: 15_000 });
    expect(fallback.textContent).toContain("A --> --> B");
  }, 30_000);
});
