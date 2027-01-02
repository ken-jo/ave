import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runGateScript, writeFixtureFile as write } from "./gate-script-runner.js";

// Fixtures cover the role map (allowed files, wrong files, the press-only button sink), every spelling of a depth,
// ground or signal token, the raw box-shadow ban in each of its forms, names built at run time, the depth ink, the
// token source's own definitions, the test-file exemption, and failing closed without DESIGN.md, a role row, a mapped
// file or any file to scan.
const SCRIPT = resolve(process.cwd(), "scripts/check-depth-roles.mjs");
const DESIGN = readFileSync(resolve(process.cwd(), "docs/DESIGN.md"), "utf8");
const roots: string[] = [];
/** The gate's ROLE_MAP files: each must exist, so every fixture tree carries them (empty unless a test fills one). */
const MAPPED_FILES = [
  "src/components/ui/input.tsx", "src/components/ui/textarea.tsx", "src/components/ui/native-select.tsx",
  "src/components/ui/select.tsx", "src/components/ui/switch.tsx", "src/components/ui/slider.tsx", "src/components/ui/segmented.tsx", "src/components/ui/progress.tsx", "src/ui/renderer/tabs/PluginConfigTab.tsx",
  "src/components/ui/button.tsx", "src/ui/renderer/components/chat-surface.ts", "src/ui/renderer/components/WorkBoardPanel.tsx",
  "src/ui/renderer/components/work-approvals/WorkApprovalStack.tsx", "src/ui/renderer/components/sidebar/SelectionPlate.tsx",
  "src/ui/renderer/components/PaneFrame.tsx", "src/ui/renderer/App.tsx", "src/ui/renderer/components/CustomTitleBar.tsx",
  "src/ui/renderer/components/PendingAnswerDot.tsx", "src/ui/renderer/components/sidebar/SurfaceRow.tsx",
  "src/ui/renderer/components/work-board/LiveRunPanel.tsx", "src/ui/renderer/components/ChatSidePanel.tsx",
  "src/ui/renderer/components/ChatSidePanelLayout.tsx", "src/ui/renderer/components/SidebarPreview.tsx",
  "src/ui/renderer/components/ChatComposerDock.tsx", "src/ui/renderer/components/MessageQueuePanel.tsx", "src/ui/renderer/components/AskUserQuestionCard.tsx",
  "src/ui/renderer/components/sidebar/ProjectTree.tsx",
  "src/ui/renderer/components/project-home/run-track.tsx", "src/ui/renderer/components/project-home/HomeRoutineCard.tsx",
  "src/ui/renderer/components/project-home/HomeAwayCard.tsx", "src/ui/renderer/components/project-home/HomeNextDayCard.tsx",
  "src/ui/renderer/components/schedule/BoardScheduleCards.tsx", "src/ui/renderer/components/schedule/ScheduleChatChip.tsx",
  "src/ui/renderer/components/schedule/ScheduleRecentRuns.tsx", "src/ui/renderer/components/schedule/SchedulePanel.tsx",
  "src/styles.css", "src/api/tailnet-web-work-reviews.ts", "src/api/tailnet-page-colours.ts",
];

function createRoot(files: Record<string, string>, design: string | null = DESIGN, scaffold = MAPPED_FILES): string {
  const root = mkdtempSync(join(tmpdir(), "ave-depth-roles-"));
  roots.push(root);
  if (design !== null) write(root, "docs/DESIGN.md", design);
  for (const rel of scaffold) write(root, rel, "");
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
    expect(result.stdout).toContain(`[depth-role-check] OK files=${MAPPED_FILES.length}`);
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
      // The live step panel's steer field is an input well.
      "src/ui/renderer/components/work-board/LiveRunPanel.tsx": `const steer = "bg-sink shadow-(--depth-sink)"; const waiting = "bg-signal-fill";\n`,
      "src/ui/renderer/components/sidebar/SelectionPlate.tsx": `const plate = "from-raise-top to-raise-bottom shadow-depth-raise";\n`,
      "src/components/ui/segmented.tsx": `const track = "bg-sink shadow-(--depth-sink)"; const thumb = "from-raise-top to-raise-bottom shadow-(--depth-raise)";\n`,
      "src/ui/renderer/components/PaneFrame.tsx": `const dot = "bg-signal-fill shadow-(--signal-dot-ring)"; const label = "text-signal"; const badge = "text-signal-foreground"; const frame = "bg-surface-main shadow-(--shell-card-edge)"; const asks = "shadow-[var(--shell-card-edge),var(--signal-halo-gap)]";\n`,
      "src/ui/renderer/App.tsx": `const main = "bg-canvas";\n`,
      "src/ui/renderer/components/CustomTitleBar.tsx": `const band = "bg-canvas";\n`,
      // A command-line flag and a word in a comment are not tokens.
      "src/tools/timeout.ts": `const values = ["-s", "--signal", "--kill-after"]; // the shadow-sink warning guard\n`,
      "src/ui/renderer/components/ProjectHomeView.tsx": `const card = "shadow-(--depth-plane)"; const chip = "shadow-(--depth-hairline)";\n`,
      "src/styles.css": [
        "@theme inline {",
        "  --shadow-depth-sink: var(--depth-sink);",
        "}",
        ":root {",
        "  --depth-sink: inset 0 1.5px 3px hsl(var(--shadow-ink) / var(--depth-a-sink));",
        "  --depth-raise:",
        "    0 1px 2px hsl(var(--shadow-ink) / var(--depth-a-raise)),",
        "    inset 0 1px 0 hsl(var(--depth-lip) / var(--depth-a-lip));",
        "}",
        "/* A comment may name box-shadow: var(--depth-sink). */",
        "body { background-color: hsl(var(--canvas)); }",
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
      "src/ui/renderer/components/sidebar/Rail.tsx": `const current = "from-raise-top shadow-(--depth-raise)";\n`,
      "src/ui/renderer/components/Sidebar.tsx": `const card = "bg-surface-main";\n`,
      "src/ui/renderer/components/ChatView.tsx": `const a = "bg-sink"; const b = "bg-signal text-signal"; const c = "shadow-[var(--depth-primary)]"; const d = "bg-canvas border-raise-top";\n`,
      "src/components/ui/badge.tsx": `const a = "shadow-depth-raise"; const b = "shadow-[var(--depth-primary)]";\n`,
      "src/ui/renderer/components/Composer.tsx": `const a = "shadow-(--depth-sink-soft)"; const b = "shadow-(--signal-halo)"; const c = "shadow-(--signal-halo-gap)";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/ui/renderer/components/PaneFrame.tsx:1  --depth-sink outside its roles");
    expect(result.stderr).toContain("src/components/ui/badge.tsx:1  shadow-depth-raise outside its roles");
    expect(result.stderr).toContain("src/components/ui/badge.tsx:1  --depth-primary outside its roles");
    expect(result.stderr).toContain("src/ui/renderer/components/Composer.tsx:1  --depth-sink-soft outside its roles");
    expect(result.stderr).toContain("src/ui/renderer/components/Composer.tsx:1  --signal-halo outside its roles");
    expect(result.stderr).toContain("src/ui/renderer/components/Composer.tsx:1  --signal-halo-gap outside its roles");
    // The main panel is flat: its own file may not recess it, and no other file takes its ground.
    expect(result.stderr).not.toContain("src/ui/renderer/components/PaneFrame.tsx:1  bg-surface-main");
    expect(result.stderr).toContain("src/ui/renderer/components/Sidebar.tsx:1  bg-surface-main outside its roles (main-panel)");
    // The rows of a list stay flat: only the selection plate raises.
    expect(result.stderr).toContain("src/ui/renderer/components/sidebar/Rail.tsx:1  from-raise-top outside its roles (pressable, selected, hover-lift)");
    for (const spelling of ["bg-sink", "bg-signal", "text-signal", "--depth-primary", "bg-canvas", "border-raise-top"]) {
      expect(result.stderr).toContain(`src/ui/renderer/components/ChatView.tsx:1  ${spelling} outside its roles`);
    }
  });

  it("gates every file kind: CSS modules, HTML and plain JavaScript", () => {
    const root = createRoot({
      "src/x/b.module.css": ".m { background: hsl(var(--sink)); color: hsl(var(--signal)); }\n",
      "src/x/page.html": `<div style="background: hsl(var(--sink-soft))"></div>\n`,
      "src/x/legacy.js": `export const a = "bg-signal-wash";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/x/b.module.css:1  --sink outside its roles");
    expect(result.stderr).toContain("src/x/b.module.css:1  --signal outside its roles");
    expect(result.stderr).toContain("src/x/page.html:1  --sink-soft outside its roles");
    expect(result.stderr).toContain("src/x/legacy.js:1  bg-signal-wash outside its roles");
  });

  it("keeps the depth ink to the recipes in the token source", () => {
    const root = createRoot({
      "src/x/a.tsx": `const rebuilt = "shadow-[inset_0_1.5px_3px_hsl(var(--shadow-ink)/0.1)]"; const lip = "border-(--depth-lip)";\n`,
      "src/styles.css": ":root {\n  --depth-sink: inset 0 1.5px 3px hsl(var(--shadow-ink) / var(--depth-a-sink));\n}\n.x { color: hsl(var(--depth-edge-ink) / var(--depth-a-edge)); }\n",
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/x/a.tsx:1  --shadow-ink is the depth ink");
    expect(result.stderr).toContain("src/x/a.tsx:1  --depth-lip is the depth ink");
    expect(result.stderr).toContain("src/styles.css:4  --depth-edge-ink is the depth ink");
    expect(result.stderr).toContain("src/styles.css:4  --depth-a-edge is the depth ink");
    expect(result.stderr).not.toContain("src/styles.css:2");
  });

  it("refuses a depth or signal name built at run time", () => {
    const root = createRoot({
      "src/x/a.tsx": [
        "const t = `shadow-(--depth-$" + "{k})`;",
        `const c = "shadow-(--depth-" + "raise)";`,
        `const s = "bg-" + "signal";`,
        "const r = `ring-signal-$" + "{tone}`;",
        `const v = "var(--" + "depth-sink)";`,
        "",
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    for (const line of [1, 2, 3, 4, 5]) expect(result.stderr).toContain(`src/x/a.tsx:${line}  a depth or signal name built at run time`);
  });

  it("allows the button's sink only as the momentary press", () => {
    const root = createRoot({
      "src/components/ui/button.tsx": `const latched = "shadow-(--depth-sink)";\nconst hover = "hover:shadow-depth-sink";\nconst press = "active:shadow-depth-sink";\nconst dark = "dark:active:shadow-(--depth-sink)";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/components/ui/button.tsx:1  --depth-sink in src/components/ui/button.tsx is only the momentary press");
    expect(result.stderr).toContain("src/components/ui/button.tsx:2  shadow-depth-sink in src/components/ui/button.tsx is only the momentary press");
    expect(result.stderr).not.toContain("button.tsx:3");
    expect(result.stderr).not.toContain("button.tsx:4");
  });

  it("refuses a depth token in a raw box-shadow, which would replace the focus ring", () => {
    const root = createRoot({
      "src/styles.css": ".composer { box-shadow: var(--depth-sink); }\n.card { box-shadow: var(--depth-plane); }\n",
      "src/components/ui/input.tsx": `const style = { boxShadow: "var(--depth-sink)" };\n`,
      "src/components/ui/button.tsx": `const a = "active:[box-shadow:var(--depth-sink)]";\nconst b = { "boxShadow": "var(--depth-raise)" };\n`,
      "src/x/a.tsx": `el.style.setProperty("box-shadow", "var(--depth-raise)");\nconst d = { "boxShadow": "var(--signal-dot-ring)" };\n`,
      "src/x/m.module.css": ".m { box-shadow: var(--depth-sink) !important; }\n",
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    for (const at of ["src/styles.css:1", "src/styles.css:2", "src/components/ui/input.tsx:1", "src/components/ui/button.tsx:1",
      "src/components/ui/button.tsx:2", "src/x/a.tsx:1", "src/x/a.tsx:2", "src/x/m.module.css:1"]) {
      expect(result.stderr).toContain(`${at}  raw box-shadow with a depth or signal token`);
    }
  });

  it("reads a token carried through a local custom property outside the token blocks", () => {
    const root = createRoot({
      "src/styles.css": [
        ":root { --depth-sink: inset 0 1px 2px black; }",
        "@theme inline { --shadow-depth-sink: var(--depth-sink); }",
        "html[data-glass] .ave-glass-tint { --signal: 330 80% 60%; }",
        ".panel { --x: var(--depth-sink); box-shadow: var(--x); }",
        ".chip {",
        "  --tone: hsl(var(--signal));",
        "}",
        "",
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/styles.css:4  --depth-sink in src/styles.css is only the press-depth utility");
    expect(result.stderr).toContain("src/styles.css:6  --signal outside its roles");
    for (const line of [1, 2, 3]) expect(result.stderr).not.toContain(`src/styles.css:${line} `);
  });

  it("counts only the exact token selectors as token blocks, never a rule under them or a longer class", () => {
    const root = createRoot({
      "src/styles.css": [
        ":root[data-scheme] { --depth-sink: inset 0 1px 2px black; }",
        "html[data-glass] .ave-glass-tint { --signal: 330 80% 60%; }",
        ":root .foo { --x: var(--depth-sink); }",
        ":root[data-scheme] .card { --x: var(--depth-sink); }",
        ".ave-glass-tint .child { --x: hsl(var(--signal)); }",
        ".ave-glass-tint-x { --x: hsl(var(--signal)); }",
        "",
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    for (const line of [3, 4, 5, 6]) expect(result.stderr).toContain(`src/styles.css:${line}  `);
    for (const line of [1, 2]) expect(result.stderr).not.toContain(`src/styles.css:${line}  `);
  });

  it("lets the token source draw raise and sink only for the press-depth utility", () => {
    const root = createRoot({
      "src/styles.css": [
        ".ave-press { --plate-top: hsl(var(--raise-top)); --tw-shadow: var(--depth-raise); }",
        ".ave-press:active:not(:disabled) { --plate-top: hsl(var(--sink)); --tw-shadow: var(--depth-sink); }",
        ".ave-press-ghost:hover { --tw-shadow: var(--depth-raise); }",
        ".ave-press { --tw-shadow: var(--depth-sink); }",
        ".toolbar { --tw-shadow: var(--depth-raise); }",
        ".ave-press-primary { --tw-shadow: var(--depth-primary); }",
        ".banner { --tw-shadow: var(--depth-primary); }",
        "",
      ].join("\n"),
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/styles.css:4  --depth-sink in src/styles.css is only the press-depth utility (`.ave-press` while held)");
    expect(result.stderr).toContain("src/styles.css:5  --depth-raise in src/styles.css is only the press-depth utility (`.ave-press`)");
    expect(result.stderr).toContain("src/styles.css:7  --depth-primary in src/styles.css is only the press-depth utility (`.ave-press-primary`)");
    for (const line of [1, 2, 3, 6]) expect(result.stderr).not.toContain(`src/styles.css:${line} `);
  });

  it("keeps the canvas's pressed ground to the held press on the canvas", () => {
    const root = createRoot({
      "src/styles.css": [
        "[data-press-ground=\"canvas\"] .ave-press:not(.ave-press-primary):active:not(:disabled) { --plate-top: hsl(var(--canvas-sink)); }",
        ".title-band { background: hsl(var(--canvas-sink)); }",
        "",
      ].join("\n"),
      "src/ui/renderer/components/ChatView.tsx": `const a = "bg-canvas-sink";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/styles.css:2  --canvas-sink in src/styles.css is only the press-depth utility (`.ave-press` while held)");
    expect(result.stderr).toContain("src/ui/renderer/components/ChatView.tsx:1");
    expect(result.stderr).not.toContain("src/styles.css:1 ");
  });

  it("reads no name in comments, test ids or unrelated words that only end in a token name", () => {
    const root = createRoot({
      "src/x/a.tsx": [
        "const a = `accessibility-signal-$" + "{id}`;",
        `const b = p + "-signal";`,
        `const c = <div data-testid="text-signal" />;`,
        `const d = { testId: "to-canvas" };`,
        `const e = screen.getByTestId('from-sink');`,
        `const f = <li data-testid={'accent-signal'} />;`,
        `const g = { "data-testid": "from-sink" };`,
        `const h = { 'data-testid': 'to-signal' };`,
        `// the dot reads hsl(var(--signal)) here`,
        `/* and shadow-(--depth-sink) there */`,
        "",
      ].join("\n"),
      "src/shared/test-ids.ts": `export const TEST_IDS = {\n  signal: "text-signal",\n} as const;\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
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

  it("fails closed on a mapped file that does not exist and on a scan that reads nothing", () => {
    const missing = runGateScript(SCRIPT, createRoot({}, DESIGN, MAPPED_FILES.filter((file) => !file.endsWith("slider.tsx"))));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("src/components/ui/slider.tsx  is allowed `sink` (value-track) but does not exist");

    const root = mkdtempSync(join(tmpdir(), "ave-depth-roles-"));
    roots.push(root);
    write(root, "docs/DESIGN.md", DESIGN.replace(/<!-- depth-roles:start -->[\s\S]*<!-- depth-roles:end -->/, "<!-- depth-roles:start -->\n<!-- depth-roles:end -->"));
    write(root, "src/notes.txt", "");
    const empty = runGateScript(SCRIPT, root);
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain("scanned no source file under src");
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
