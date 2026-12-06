import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runGateScript, writeFixtureFile as write } from "./gate-script-runner.js";

// Fixtures cover the stylesheet scan the gate gained: CSS literals fail, theme-token colours, comments and the
// reasoned allow-list pass, and a tree without stylesheets fails closed. The TSX scan is pinned by one case each way.
const SCRIPT = resolve(process.cwd(), "scripts/check-color-tokens.mjs");
const roots: string[] = [];

function createRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ave-color-tokens-"));
  roots.push(root);
  write(root, "src/ui/.keep.ts", "");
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
        "  --hairline: rgb(9 9 11 / 0.07);",
        "      #000 0.875rem,",
        "",
      ].join("\n"),
      "src/ui/Row.tsx": `const a = "text-file-add-fg bg-file-add-bg";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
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

  it("still rejects a hex literal in renderer source", () => {
    const root = createRoot({ "src/styles.css": ".a {}\n", "src/ui/Row.tsx": `const c = "#ff0000";\n` });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`src/ui/Row.tsx:1  [hex-literal] "#ff0000"`);
  });

  it("fails closed when there is no stylesheet to scan", () => {
    const result = runGateScript(SCRIPT, createRoot({}));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot scan stylesheets");
  });
});
