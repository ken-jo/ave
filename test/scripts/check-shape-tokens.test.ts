import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runGateScript, writeFixtureFile as write } from "./gate-script-runner.js";

// Fixtures cover stock and literal shadows, literal and oversize radii, the token forms that stay legal,
// the bare `shadow` word outside a class list, and the test-file exemption.
const SCRIPT = resolve(process.cwd(), "scripts/check-shape-tokens.mjs");
const roots: string[] = [];

function createRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ave-shape-tokens-"));
  roots.push(root);
  write(root, "src/.keep.ts", "");
  for (const [rel, contents] of Object.entries(files)) write(root, rel, contents);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("check-shape-tokens", () => {
  it("accepts elevation and radius tokens", () => {
    const root = createRoot({
      "src/ui/renderer/Card.tsx": [
        `const a = "rounded-lg border bg-card shadow-e1 hover:shadow-e2";`,
        `const b = "shadow-none shadow-(--elevation-pane) shadow-[var(--elevation-raised)] shadow-spotlight";`,
        `const c = "rounded-(--shape-radius-xs) rounded-[inherit] rounded-[calc(var(--radius)*0.6)] rounded-control-sm rounded-xl";`,
        `const d = { "--shadow-sm-offsets": "0 1px 2px" };`,
        `if (mode === "shadow") { /* the shadow mode */ }`,
        `<option value="shadow">x</option>`,
        `const e = ["etc", "shadow"]; const f = { mode: "shadow" };`,
        "",
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[shape-token-check] OK files=2");
  });

  it("rejects stock shadow steps, including variant and important forms", () => {
    const root = createRoot({
      "src/ui/renderer/Toast.tsx": `const a = "rounded-md shadow-lg";\nconst b = cn("hover:shadow-md", "!shadow-sm");\nconst c = "shadow-2xl";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/ui/renderer/Toast.tsx:1  shadow-lg");
    expect(result.stderr).toContain("src/ui/renderer/Toast.tsx:2  shadow-md");
    expect(result.stderr).toContain("src/ui/renderer/Toast.tsx:2  shadow-sm");
    expect(result.stderr).toContain("src/ui/renderer/Toast.tsx:3  shadow-2xl");
  });

  it("rejects the bare stock shadow inside a class list", () => {
    const root = createRoot({ "src/ui/renderer/Chip.tsx": `const a = "absolute rounded-md border shadow";\n` });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/ui/renderer/Chip.tsx:1  shadow");
  });

  it("rejects literal shadows and radii, and stock radii above the floating cap", () => {
    const root = createRoot({
      "src/components/ui/thing.tsx": [
        `const a = "shadow-[0_1px_2px_rgba(0,0,0,0.2)]";`,
        `const b = "rounded-[10px]";`,
        `const c = "rounded-t-[3px]";`,
        `const d = "rounded-2xl";`,
        "",
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/components/ui/thing.tsx:1  shadow-[0_1px_2px_rgba(0,0,0,0.2)]");
    expect(result.stderr).toContain("src/components/ui/thing.tsx:2  rounded-[10px]");
    expect(result.stderr).toContain("src/components/ui/thing.tsx:3  rounded-t-[3px]");
    expect(result.stderr).toContain("src/components/ui/thing.tsx:4  rounded-2xl");
  });

  it("rejects opacity-modified stock shadows, which paint the same fixed step", () => {
    const root = createRoot({ "src/ui/renderer/Pop.tsx": `const a = "shadow-md/20 rounded-md";\nconst b = "hover:shadow-lg/[.3]";\n` });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/ui/renderer/Pop.tsx:1  shadow-md");
    expect(result.stderr).toContain("src/ui/renderer/Pop.tsx:2  shadow-lg");
  });

  it("rejects a lone bare shadow where it can only be a class", () => {
    const root = createRoot({
      "src/ui/renderer/Lone.tsx": [
        `const a = <div className="shadow" />;`,
        `const b = cn("shadow", active && "ring-1");`,
        `const c = "hover:shadow";`,
        `const d = "shadow/20";`,
        "",
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    for (const at of ["Lone.tsx:1  shadow", "Lone.tsx:2  shadow", "Lone.tsx:3  hover:shadow", "Lone.tsx:4  shadow/20"]) {
      expect(result.stderr).toContain(`src/ui/renderer/${at}`);
    }
  });

  it("rejects a radius that mixes a token with a literal length", () => {
    const root = createRoot({
      "src/components/ui/mixed.tsx": `const a = "rounded-[calc(var(--x)+6px)]";\nconst b = "data-[size=sm]:rounded-[min(var(--radius-md),10px)]";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/components/ui/mixed.tsx:1  rounded-[calc(var(--x)+6px)]");
    expect(result.stderr).toContain("src/components/ui/mixed.tsx:2  rounded-[min(var(--radius-md),10px)]");
  });

  it("treats every length unit, in any case, as a literal inside a token radius", () => {
    const units = ["10PX", "1ch", "2dvh", "2svh", "2lvh", "3pt", "1cm", "4mm", "0.1in", "1Rem"];
    const root = createRoot({
      "src/components/ui/units.tsx": `${units.map((u, i) => `const r${i} = "rounded-[min(var(--radius-md),${u})]";`).join("\n")}\nconst ok = "rounded-[calc(var(--radius)*0.6)]";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    for (const [i, u] of units.entries()) expect(result.stderr).toContain(`src/components/ui/units.tsx:${i + 1}  rounded-[min(var(--radius-md),${u})]`);
    expect(result.stderr).not.toContain(`units.tsx:${units.length + 1}`);
  });

  it("checks utilities a stylesheet pulls in with @apply, not its comments or declarations", () => {
    const root = createRoot({
      "src/styles.css": [
        "/* @apply shadow-md would be wrong here */",
        ".card { box-shadow: var(--shadow-e1); --shadow-sm-offsets: 0 1px 2px; }",
        ".pop { @apply rounded-md shadow-md; }",
        ".chip { @apply shadow rounded-2xl; }",
        "",
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/styles.css:3  shadow-md");
    expect(result.stderr).toContain("src/styles.css:4  rounded-2xl");
    expect(result.stderr).toContain("src/styles.css:4  shadow");
    expect(result.stderr).not.toContain("src/styles.css:1");
    expect(result.stderr).not.toContain("src/styles.css:2");
  });

  it("leaves test files to assert whatever class names they need", () => {
    const root = createRoot({ "src/ui/renderer/__tests__/Toast.test.tsx": `expect(el.className).toContain("shadow-lg rounded-[10px]");\n` });
    expect(runGateScript(SCRIPT, root).status).toBe(0);
  });

  it("fails closed when the source root is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "ave-shape-tokens-"));
    roots.push(root);
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot scan src");
  });
});
