import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runGateScript, writeFixtureFile as write } from "./gate-script-runner.js";

// Fixtures cover the role map (allowed files, wrong files, the press-only button sink), the raw box-shadow ban,
// the token source's own definitions, the test-file exemption, and failing closed without DESIGN.md or a role row.
const SCRIPT = resolve(process.cwd(), "scripts/check-depth-roles.mjs");
const DESIGN = readFileSync(resolve(process.cwd(), "docs/DESIGN.md"), "utf8");
const roots: string[] = [];

function createRoot(files: Record<string, string>, design: string | null = DESIGN): string {
  const root = mkdtempSync(join(tmpdir(), "ave-depth-roles-"));
  roots.push(root);
  write(root, "src/.keep.ts", "");
  if (design !== null) write(root, "docs/DESIGN.md", design);
  for (const [rel, contents] of Object.entries(files)) write(root, rel, contents);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("check-depth-roles", () => {
  it("passes a tree that uses no role-bound depth token, against the repository's own DESIGN.md", () => {
    const result = runGateScript(SCRIPT, createRoot({}));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[depth-role-check] OK files=1");
  });

  it("accepts each token in a file that owns one of its roles, and plane and hairline anywhere", () => {
    const root = createRoot({
      "src/components/ui/input.tsx": `const a = "bg-sink shadow-(--depth-sink) focus-visible:ring-2 ring-ring";\n`,
      "src/components/ui/button.tsx": [
        `const primary = "bg-linear-to-b from-primary-top to-primary shadow-depth-primary";`,
        `const secondary = "shadow-(--depth-raise) active:shadow-(--depth-sink)";`,
        `const outline = "shadow-[var(--depth-raise)] active:shadow-[var(--depth-sink)]";`,
        "",
      ].join("\n"),
      "src/ui/renderer/components/WorkBoardPanel.tsx": `const lane = "bg-sink-soft shadow-(--depth-sink-soft)"; const needs = "shadow-[var(--depth-plane),var(--signal-halo)]";\n`,
      "src/ui/renderer/components/sidebar/Rail.tsx": `const current = "from-raise-top to-raise-bottom shadow-depth-raise";\n`,
      "src/ui/renderer/components/ProjectHomeView.tsx": `const card = "shadow-(--depth-plane)"; const chip = "shadow-(--depth-hairline)";\n`,
      "src/styles.css": [
        "@theme inline {",
        "  --shadow-depth-sink: var(--depth-sink);",
        "}",
        ":root {",
        "  --depth-sink: inset 0 1.5px 3px hsl(var(--shadow-ink) / var(--depth-a-sink));",
        "  --elevation-raised: var(--depth-plane);",
        "}",
        "/* A comment may name box-shadow: var(--depth-sink). */",
        ".ave-surface-raised { box-shadow: var(--elevation-raised); }",
        "",
      ].join("\n"),
      "src/ui/renderer/components/__tests__/Panel.test.tsx": `const a = "shadow-(--depth-sink)";\n`,
      "src/ui/renderer/components/Panel.test.tsx": `const a = "shadow-depth-raise";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("rejects a token outside its roles, in every spelling", () => {
    const root = createRoot({
      "src/ui/renderer/components/PaneFrame.tsx": `const frame = "bg-surface-main shadow-(--depth-sink)";\n`,
      "src/components/ui/badge.tsx": `const a = "shadow-depth-raise"; const b = "shadow-[var(--depth-primary)]";\n`,
      "src/ui/renderer/components/Composer.tsx": `const a = "shadow-(--depth-sink-soft)"; const b = "shadow-(--signal-halo)";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/ui/renderer/components/PaneFrame.tsx:1  --depth-sink outside its roles");
    expect(result.stderr).toContain("src/components/ui/badge.tsx:1  shadow-depth-raise outside its roles");
    expect(result.stderr).toContain("src/components/ui/badge.tsx:1  --depth-primary outside its roles");
    expect(result.stderr).toContain("src/ui/renderer/components/Composer.tsx:1  --depth-sink-soft outside its roles");
    expect(result.stderr).toContain("src/ui/renderer/components/Composer.tsx:1  --signal-halo outside its roles");
  });

  it("allows the button's sink only as the momentary press", () => {
    const root = createRoot({
      "src/components/ui/button.tsx": `const latched = "shadow-(--depth-sink)";\nconst hover = "hover:shadow-depth-sink";\nconst press = "active:shadow-depth-sink";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/components/ui/button.tsx:1  --depth-sink in src/components/ui/button.tsx is only the momentary press");
    expect(result.stderr).toContain("src/components/ui/button.tsx:2  shadow-depth-sink in src/components/ui/button.tsx is only the momentary press");
    expect(result.stderr).not.toContain("button.tsx:3");
  });

  it("refuses a depth token in a raw box-shadow, which would replace the focus ring", () => {
    const root = createRoot({
      "src/styles.css": ".composer { box-shadow: var(--depth-sink); }\n.card { box-shadow: var(--depth-plane); }\n",
      "src/components/ui/input.tsx": `const style = { boxShadow: "var(--depth-sink)" };\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/styles.css:1  raw box-shadow with a depth token");
    expect(result.stderr).toContain("src/styles.css:2  raw box-shadow with a depth token");
    expect(result.stderr).toContain("src/components/ui/input.tsx:1  raw box-shadow with a depth token");
  });

  it("fails closed without DESIGN.md, without its role table, or without a role row the map needs", () => {
    const missing = runGateScript(SCRIPT, createRoot({}, null));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("docs/DESIGN.md is missing");

    const noTable = runGateScript(SCRIPT, createRoot({}, "# Design\n"));
    expect(noTable.status).toBe(1);
    expect(noTable.stderr).toContain("docs/DESIGN.md has no depth-roles table");

    const noRow = runGateScript(SCRIPT, createRoot({}, DESIGN.replace(/^\| `pending-slot` .*\n/m, "")));
    expect(noRow.status).toBe(1);
    expect(noRow.stderr).toContain("no depth-roles row `pending-slot` for `sink-soft`");
  });

  it("fails closed when the source root is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "ave-depth-roles-"));
    roots.push(root);
    write(root, "docs/DESIGN.md", DESIGN);
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("[depth-role-check] FAIL — cannot scan src");
  });
});
