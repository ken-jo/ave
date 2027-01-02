import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runGateScript, writeFixtureFile as write } from "./gate-script-runner.js";

// Fixtures cover each way a meaning colour can leave its roles, the forms that stay legal, and the test-file exemption.
const SCRIPT = resolve(process.cwd(), "scripts/check-control-tokens.mjs");
const roots: string[] = [];

function createRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ave-control-tokens-"));
  roots.push(root);
  write(root, "src/.keep.ts", "");
  for (const [rel, contents] of Object.entries(files)) write(root, rel, contents);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("check-control-tokens", () => {
  it("accepts a mark, a tint, ink words, and a filled control that names its ink", () => {
    const root = createRoot({
      "src/ui/renderer/Note.tsx": `export const Note = () => <div className="border border-warning-fill bg-warning-wash text-foreground"><Icon className="text-warning-fill" /></div>;\n`,
      "src/ui/renderer/Row.tsx": `export const Row = () => <p className="ave-mark-destructive text-micro">failed</p>;\n`,
      "src/components/ui/button.tsx": `export const cls = "bg-destructive text-destructive-foreground hover:opacity-90";\n`,
      "src/ui/renderer/Dot.tsx": `export const Dot = () => <span className="size-2 rounded-full bg-success-fill" />;\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[control-token-check] OK files=5");
  });

  it("rejects a word written in a meaning colour, with or without a variant", () => {
    const root = createRoot({
      "src/ui/renderer/Row.tsx": `export const a = "text-micro text-warning";\nexport const b = "hover:text-destructive";\nexport const c = cond && "text-success";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/ui/renderer/Row.tsx:1  text-warning");
    expect(result.stderr).toContain("src/ui/renderer/Row.tsx:2  hover:text-destructive");
    expect(result.stderr).toContain("src/ui/renderer/Row.tsx:3  text-success");
    expect(result.stderr).toContain("ave-mark-warning");
  });

  it("rejects a meaning colour at a strength, whatever it paints and however the strength is written", () => {
    const root = createRoot({
      "src/ui/renderer/Box.tsx": [
        `export const a = "bg-warning/(--opacity-soft)";`,
        `export const b = "border-destructive/40";`,
        `export const c = "text-info/[.6]";`,
        `export const d = "bg-success-wash/50";`,
        ``,
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    for (const line of [1, 2, 3, 4]) expect(result.stderr).toContain(`src/ui/renderer/Box.tsx:${line}  `);
    expect(result.stderr).toContain("bg-warning-wash for a tint");
  });

  it("rejects a line in the text-capable colour, on any side and on a ring or an outline", () => {
    const root = createRoot({
      "src/ui/renderer/Box.tsx": `export const a = "border border-warning";\nexport const b = "border-l-destructive";\nexport const c = "aria-invalid:outline-destructive";\nexport const d = "ring-info";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/ui/renderer/Box.tsx:1  border-warning (a line is the mark: border-warning-fill)");
    expect(result.stderr).toContain("src/ui/renderer/Box.tsx:2  border-l-destructive");
    expect(result.stderr).toContain("src/ui/renderer/Box.tsx:3  aria-invalid:outline-destructive");
    expect(result.stderr).toContain("src/ui/renderer/Box.tsx:4  ring-info");
  });

  it("rejects a solid ground without its ink in the same class list", () => {
    const root = createRoot({
      "src/ui/renderer/Dot.tsx": `export const Dot = () => <span className="size-2 rounded-full bg-destructive" />;\nexport const ok = "bg-warning text-warning-foreground";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/ui/renderer/Dot.tsx:1  bg-destructive");
    expect(result.stderr).not.toContain("Dot.tsx:2");
  });

  it("rejects a glyph or a graphic in the text-capable colour, in a class or read in code, outside the theme layer", () => {
    const root = createRoot({
      "src/ui/renderer/Ring.tsx": `const stroke = pct < 80 ? "hsl(var(--warning))" : "hsl(var(--destructive-fill))";\nexport const cls = "stroke-success";\n`,
      "src/ui/renderer/theme/host-theme-tokens.ts": `export const source = "hsl(var(--warning))";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/ui/renderer/Ring.tsx:1  var(--warning) (a graphic is the mark: var(--warning-fill))");
    expect(result.stderr).toContain("src/ui/renderer/Ring.tsx:2  stroke-success");
    expect(result.stderr).not.toContain("destructive-fill) (");
    expect(result.stderr).not.toContain("host-theme-tokens.ts");
  });

  it("rejects a button that draws its own box and a raw select", () => {
    const root = createRoot({
      "src/ui/renderer/Bad.tsx": [
        `export const a = <Button size="sm" className="h-6 px-2 text-dense gap-1">x</Button>;`,
        "export const b = <Button",
        `  variant="ghost"`,
        `  className={cn("w-7", on && "rounded-full", "hover:py-1")}`,
        ">y</Button>;",
        `export const c = <select className="x"><option /></select>;`,
        "",
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a control draws a box of its own");
    expect(result.stderr).toContain(`src/ui/renderer/Bad.tsx:1  <Button className="… h-6 px-2 text-dense …">`);
    expect(result.stderr).toContain(`src/ui/renderer/Bad.tsx:2  <Button className="… w-7 rounded-full py-1 …">`);
    expect(result.stderr).toContain("src/ui/renderer/Bad.tsx:6  <select>");
  });

  it("rejects a raw button that holds only an icon, and lets rows, roles and named files be", () => {
    const root = createRoot({
      "src/ui/renderer/Bad.tsx": [
        `export const a = <button type="button" className="rounded p-0.5" aria-label="x"><X className="h-3 w-3" /></button>;`,
        `export const b = <button type="button" onClick={() => go()}>`,
        `  {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}`,
        `</button>;`,
        "",
      ].join("\n"),
      "src/ui/renderer/Good.tsx": [
        `export const row = <button type="button" className="w-full text-left"><Icon />{label}</button>;`,
        `export const tab = <button type="button" role="tab"><Icon /></button>;`,
        "",
      ].join("\n"),
      // A file the gate names keeps its raw icon button.
      "src/ui/renderer/components/McpAppPipPanel.tsx": `export const c = <button type="button"><X /></button>;\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/ui/renderer/Bad.tsx:1  <button> with only an icon");
    expect(result.stderr).toContain("src/ui/renderer/Bad.tsx:2  <button> with only an icon");
    expect(result.stderr).not.toContain("Good.tsx");
    expect(result.stderr).not.toContain("McpAppPipPanel.tsx");
  });

  it("lets a button fill or limit its width, join a pair, wrap as a row, and sit in the window chrome", () => {
    const root = createRoot({
      "src/ui/renderer/Good.tsx": [
        `export const a = <Button className="w-full max-w-[40%] min-w-0 shrink-0 gap-2 rounded-r-none text-muted-foreground">x</Button>;`,
        `export const b = <Button className="h-auto justify-start px-2 py-1.5 text-body-sm">a row whose label wraps</Button>;`,
        `export const c = <Button size="icon" className="h-(--chrome-icon-button) w-(--chrome-icon-button) p-0">c</Button>;`,
        `export const d = <div className="h-6 px-2 rounded-full text-dense" />;`,
        "",
      ].join("\n"),
      "src/components/ui/native-select.tsx": `export const s = <select className="h-8" />;\n`,
      "src/components/ui/button.tsx": `export const b = <Button className="h-8 px-3" />;\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("reads a stylesheet only through @apply, and leaves custom properties and test files alone", () => {
    const root = createRoot({
      "src/styles.css": `.a { color: hsl(var(--warning)); --color-warning: hsl(var(--warning)); }\n/* text-warning in a comment */\n.b { @apply text-warning; }\n`,
      "src/ui/renderer/__tests__/Row.test.tsx": `expect(el).toHaveClass("text-destructive");\n`,
      "src/ui/renderer/Row.spec.ts": `const cls = "border-warning";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/styles.css:3  text-warning");
    expect(result.stderr).not.toContain("styles.css:1");
    expect(result.stderr).not.toContain("styles.css:2");
    expect(result.stderr).not.toContain("Row.test.tsx");
    expect(result.stderr).not.toContain("Row.spec.ts");
  });

  it("fails closed when the scan root is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "ave-control-tokens-empty-"));
    roots.push(root);
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("[control-token-check] FAIL — cannot scan src");
  });
});
