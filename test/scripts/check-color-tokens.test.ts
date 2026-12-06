import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runGateScript, writeFixtureFile as write } from "./gate-script-runner.js";

// Fixtures cover the stylesheet scan: CSS literals (hex, named colours, every colour function with literal channels)
// fail; theme-token colours, relative colours from a token, comments and the reasoned allow-list pass; a tree
// without renderer sources or stylesheets fails closed. The TSX scan is pinned by one case each way.
const SCRIPT = resolve(process.cwd(), "scripts/check-color-tokens.mjs");
const roots: string[] = [];

function createRoot(files: Record<string, string>, { renderer = true } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "ave-color-tokens-"));
  roots.push(root);
  if (renderer) write(root, "src/ui/.keep.ts", "");
  for (const [rel, contents] of Object.entries(files)) write(root, rel, contents);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("check-color-tokens", () => {
  it("accepts theme-token colours, comments and the allow-listed lines in a stylesheet", () => {
    const root = createRoot({
      "src/styles.css": [
        "/* A comment may name #166534 or rgb(0, 0, 0). */",
        ":root { --file-add-fg: 137.5610 70.6897% 22.7451%; }",
        ".a { color: hsl(var(--file-add-fg)); background: color-mix(in srgb, hsl(var(--success)) 15%, hsl(var(--surface))); }",
        "  --hairline: hsl(var(--depth-edge-ink) / var(--depth-a-hairline));",
        "      #000 0.875rem,",
        "",
      ].join("\n"),
      "src/ui/Row.tsx": `const a = "text-file-add-fg bg-file-add-bg";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("no longer exempts the fixed hairline ink, which now draws with the depth ink token", () => {
    const root = createRoot({ "src/styles.css": ":root {\n  --hairline: rgb(9 9 11 / 0.07);\n}\n" });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/styles.css:2  [css-rgb-literal] rgb(9");
  });

  it("rejects hex, rgb() and hsl() literals in a stylesheet", () => {
    const root = createRoot({
      "src/styles.css": ":root {\n  --file-change-add-fg: #166534;\n  --x: color-mix(in srgb, #2ea043 16%, hsl(var(--surface)));\n  --y: rgba(0, 0, 0, 0.5);\n  --z: hsl(210 20% 50%);\n}\n",
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/styles.css:2  [css-hex-literal] #166534");
    expect(result.stderr).toContain("src/styles.css:3  [css-hex-literal] #2ea043");
    expect(result.stderr).toContain("src/styles.css:4  [css-rgb-literal] rgba(0");
    expect(result.stderr).toContain("src/styles.css:5  [css-hsl-literal] hsl(2");
  });

  it("rejects named colours and oklch/oklab/lab/lch/hwb/color() literals, including in a value that spans lines", () => {
    const root = createRoot({
      "src/styles.css": [
        ".a { color: white; white-space: nowrap; }",
        ".b { border-color: Red; }",
        ".c {",
        "  mask-image: linear-gradient(",
        "    to right,",
        "    transparent,",
        "    black 1rem",
        "  );",
        "}",
        ".d { --x: oklch(0.7 0.1 200); --y: lab(50% 40 59); --z: hwb(12 50% 0%); }",
        ".e { --p: color(display-p3 1 0 0); --q: oklab(.6 .1 .1); --r: lch(52 72 56); }",
        "",
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/styles.css:1  [css-named-color] white");
    expect(result.stderr).not.toContain("src/styles.css:1  [css-named-color] white-space");
    expect(result.stderr).toContain("src/styles.css:2  [css-named-color] Red");
    expect(result.stderr).toContain("src/styles.css:7  [css-named-color] black");
    expect(result.stderr).toContain("src/styles.css:10  [css-color-function-literal] oklch(0");
    expect(result.stderr).toContain("src/styles.css:10  [css-color-function-literal] lab(5");
    expect(result.stderr).toContain("src/styles.css:10  [css-color-function-literal] hwb(1");
    expect(result.stderr).toContain("src/styles.css:11  [css-color-space-literal] color(display-p3 1");
    expect(result.stderr).toContain("src/styles.css:11  [css-color-function-literal] oklab(.");
    expect(result.stderr).toContain("src/styles.css:11  [css-color-function-literal] lch(5");
  });

  it("matches colour functions in any case", () => {
    const root = createRoot({ "src/styles.css": ".a { color: RGB(0 0 0); background: Hsl(210 20% 50%); border-color: OKLCH(0.5 0.1 20); outline-color: Color(srgb 1 0 0); }\n" });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    for (const hit of ["[css-rgb-literal] RGB(0", "[css-hsl-literal] Hsl(2", "[css-color-function-literal] OKLCH(0", "[css-color-space-literal] Color(srgb 1"]) {
      expect(result.stderr).toContain(`src/styles.css:1  ${hit}`);
    }
  });

  it("accepts relative colours from a token, colour words in names, selectors and strings", () => {
    const root = createRoot({
      "src/styles.css": [
        ".text-red:hover { color: oklch(from hsl(var(--destructive)) l c h / 0.5); }",
        ".a { --tone-white-ink: hsl(var(--foreground)); font-family: \"Gold Sans\"; background: url(red.png); }",
        "@media (prefers-color-scheme: dark) { .b { color: currentColor; background: transparent; } }",
        "",
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("still rejects a hex literal in renderer source", () => {
    const root = createRoot({ "src/styles.css": ".a {}\n", "src/ui/Row.tsx": `const c = "#ff0000";\n` });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`src/ui/Row.tsx:1  [hex-literal] "#ff0000"`);
  });

  it("fails closed when the renderer source tree is missing", () => {
    const result = runGateScript(SCRIPT, createRoot({ "src/styles.css": ".a {}\n" }, { renderer: false }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot scan renderer sources");
    expect(result.stdout).not.toContain("OK");
  });

  it("fails closed when there is no stylesheet to scan", () => {
    const result = runGateScript(SCRIPT, createRoot({}));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot scan stylesheets");
  });
});
