import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runGateScript, writeFixtureFile as write } from "./gate-script-runner.js";

// One fixture per rule of the motion gate, plus the token forms that stay legal and the test-file exemption.
const SCRIPT = resolve(process.cwd(), "scripts/check-motion-tokens.mjs");
const roots: string[] = [];

function createRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ave-motion-tokens-"));
  roots.push(root);
  write(root, "src/.keep.ts", "");
  for (const [rel, contents] of Object.entries(files)) write(root, rel, contents);
  return root;
}

/** An interpolation as it reads in the fixture's source text. */
const token = (expression: string) => `${"$"}{${expression}}`;

function failsWith(files: Record<string, string>, ...expected: string[]) {
  const result = runGateScript(SCRIPT, createRoot(files));
  expect(result.status).toBe(1);
  for (const line of expected) expect(result.stderr).toContain(line);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("check-motion-tokens", () => {
  it("accepts token durations, named curves, stagger delays and the compositor transitions", () => {
    const root = createRoot({
      "src/ui/renderer/Card.tsx": [
        `const a = "transition-opacity duration-(--motion-fast) ease-standard hover:ease-enter";`,
        `const b = "transition-[transform] duration-(--motion-slow) ease-exit motion-safe:ease-spring";`,
        `const c = "transition-colors delay-(--motion-stagger) delay-[calc(var(--motion-stagger)*2)]";`,
        `const d = { "--ave-motion-ease-in-out": "x" };`,
        `// a transition-all comment and ease-in-out prose are not classes`,
        `const e = "Waiting for the transition to finish";`,
        `const channel = "ave:work-board:transition";`,
        `const f = ["delay-directory-restore", "no-delay-directory-restore"].join(" ");`,
        "",
      ].join("\n"),
      "src/styles.css": [
        `.a { transition: opacity var(--motion-fast) var(--motion-ease-standard), transform var(--motion-base) var(--motion-ease-spring); }`,
        `.b { animation: ave-rise var(--motion-base) var(--motion-ease-out) backwards; }`,
        `.c { transition: none; }`,
        `.ave-anim-expand { transition: max-height var(--motion-slow) var(--motion-ease-standard); }`,
        `.ave-composer-grow { transition: height var(--motion-fast) var(--motion-ease-standard); }`,
        `.browser-loading-line { animation: ave-browser-loading 1.1s linear infinite; }`,
        `@keyframes ave-rise { from { opacity: 0; transform: translateY(4px); } }`,
        "",
      ].join("\n"),
      "src/ui/renderer/__tests__/thing.test.tsx": `const a = "transition-all duration-300 ease-in-out";\n`,
    });
    const result = runGateScript(SCRIPT, root);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[motion-token-check] OK files=3");
  });

  it("rejects the broad transition list, in a class list or forced", () => {
    failsWith(
      { "src/ui/renderer/Chip.tsx": `const a = "rounded-md transition hover:bg-muted";\nconst b = cn("!transition");\nconst c = "transition-all";\n` },
      "src/ui/renderer/Chip.tsx:1  transition",
      "src/ui/renderer/Chip.tsx:2  !transition",
      "src/ui/renderer/Chip.tsx:3  transition-all",
    );
  });

  it("rejects numeric, bracketed and off-scale durations", () => {
    failsWith(
      { "src/ui/renderer/Pane.tsx": `const a = "duration-300";\nconst b = "duration-[var(--motion-base)]";\nconst c = "duration-(--motion-loop)";\n` },
      "src/ui/renderer/Pane.tsx:1  duration-300",
      "src/ui/renderer/Pane.tsx:2  duration-[var(--motion-base)]",
      "src/ui/renderer/Pane.tsx:3  duration-(--motion-loop)",
    );
  });

  it("rejects delays that are not the stagger step", () => {
    failsWith(
      { "src/ui/renderer/List.tsx": `const a = "delay-150";\nconst b = "delay-[40ms]";\n` },
      "src/ui/renderer/List.tsx:1  delay-150",
      "src/ui/renderer/List.tsx:2  delay-[40ms]",
    );
  });

  it("rejects default, linear and arbitrary curves", () => {
    failsWith(
      { "src/ui/renderer/Menu.tsx": `const a = "ease-in-out";\nconst b = "hover:ease-out ease-linear";\nconst c = "ease-[cubic-bezier(0.2,0,0,1)] ease-(--motion-ease-out)";\n` },
      "src/ui/renderer/Menu.tsx:1  ease-in-out",
      "src/ui/renderer/Menu.tsx:2  ease-out",
      "src/ui/renderer/Menu.tsx:2  ease-linear",
      "src/ui/renderer/Menu.tsx:3  ease-[cubic-bezier(0.2,0,0,1)]",
      "src/ui/renderer/Menu.tsx:3  ease-(--motion-ease-out)",
    );
  });

  it("rejects transitions of layout properties outside the named exceptions", () => {
    failsWith(
      {
        "src/ui/renderer/Rail.tsx": `const a = "transition-[width] duration-(--motion-base)";\n`,
        "src/styles.css": `.panel { transition: height var(--motion-base) var(--motion-ease-standard); }\n`,
      },
      "src/ui/renderer/Rail.tsx:1  transition-[width] (width)",
      "src/styles.css:1  transition names height",
    );
  });

  it("rejects the unused animation-library vocabulary", () => {
    failsWith(
      { "src/components/ui/thing.tsx": `const a = "data-[state=open]:animate-in fade-in-0 zoom-in-95 slide-in-from-top-2";\n` },
      "src/components/ui/thing.tsx:1  animate-in",
      "src/components/ui/thing.tsx:1  fade-in-0",
      "src/components/ui/thing.tsx:1  zoom-in-95",
      "src/components/ui/thing.tsx:1  slide-in-from-top-2",
    );
  });

  it("rejects literal times and keyword curves in stylesheet motion, outside keyframes", () => {
    failsWith(
      {
        "src/styles.css": [
          `.a { transition: opacity 150ms var(--motion-ease-standard); }`,
          `.b { animation: ave-x var(--motion-base) ease-out; }`,
          `.c { transition-duration: 0ms; }`,
          `@keyframes ave-x { 50% { opacity: 0.5; } }`,
          "",
        ].join("\n"),
      },
      `src/styles.css:1  transition: literal time in "opacity 150ms var(--motion-ease-standard)"`,
      `src/styles.css:2  animation: curve outside --motion-ease-* in "ave-x var(--motion-base) ease-out"`,
      `src/styles.css:3  transition-duration: literal time in "0ms"`,
    );
  });

  it("rejects the spring on anything but a transform", () => {
    failsWith(
      {
        "src/styles.css": [
          `.a { transition: opacity var(--motion-base) var(--motion-ease-spring); }`,
          `@theme inline { --animate-pop: ave-pop var(--motion-base) var(--motion-ease-spring); }`,
          `@keyframes ave-pop { from { opacity: 0; transform: scale(0.9); } }`,
          "",
        ].join("\n"),
      },
      "src/styles.css:1  spring on opacity",
      "src/styles.css:2  spring on ave-pop (opacity)",
    );
  });

  it("reads the timings in a served <style> block, with token interpolations legal", () => {
    const ok = createRoot({
      "src/main/splash.ts": [
        "const html = `<style>",
        `  .wrap{animation:enter ${token("MOTION_MS.base")}ms ${token("MOTION_EASE.enter")} both}`,
        `  .dot{animation:pulse ${token("MOTION_MS.loop")}ms ${token("MOTION_EASE.standard")} infinite;animation-delay:${token("MOTION_MS.loop / 6")}ms}`,
        "</style>`;",
        "",
      ].join("\n"),
    });
    expect(runGateScript(SCRIPT, ok).status).toBe(0);
    failsWith(
      {
        "src/main/splash.ts": [
          "const html = `<style>",
          "  .wrap{animation:enter 220ms ease-out 60ms both}",
          "</style>`;",
          "",
        ].join("\n"),
      },
      `src/main/splash.ts:2  animation: literal time in "enter 220ms ease-out 60ms both"`,
      `src/main/splash.ts:2  animation: curve outside --motion-ease-* in "enter 220ms ease-out 60ms both"`,
    );
  });

  it("rejects literal script animation options and literal motion constants", () => {
    failsWith(
      {
        "src/components/ui/motion/slide.tsx": [
          `node.animate([{ opacity: 0 }, { opacity: 1 }], {`,
          `  duration: 200,`,
          `  easing: "ease-out",`,
          `});`,
          `export const PANEL_TRANSITION_MS = 240;`,
          `const FADE_ANIMATION_MS: number = 120;`,
          "",
        ].join("\n"),
      },
      "src/components/ui/motion/slide.tsx:2  literal duration beside .animate()",
      "src/components/ui/motion/slide.tsx:3  literal easing beside .animate()",
      "src/components/ui/motion/slide.tsx:5  PANEL_TRANSITION_MS",
      "src/components/ui/motion/slide.tsx:6  FADE_ANIMATION_MS: number",
    );
  });

  it("reads inline style timings and script assignments as declarations", () => {
    const ok = createRoot({
      "src/ui/renderer/Ring.tsx": [
        `const a = <circle style={{ transition: "stroke-dashoffset var(--motion-slow) var(--motion-ease-standard)" }} />;`,
        `const b = <div style={{ transitionDuration: "var(--motion-fast)", transition: "none" }} />;`,
        `node.style.transition = "none";`,
        `node.style.transitionDuration = \`${token("MOTION_MS.fast")}ms\`;`,
        `const options = { transitionDuration: 0 };`,
        "",
      ].join("\n"),
    });
    expect(runGateScript(SCRIPT, ok).stderr).toBe("");
    failsWith(
      {
        "src/ui/renderer/Ring.tsx": [
          `const a = <div style={{ transition: "opacity 200ms ease-out" }} />;`,
          `const b = <div style={{`,
          `  transitionDuration: "300ms",`,
          `}} />;`,
          `node.style.transition = "width var(--motion-base) var(--motion-ease-standard)";`,
          `node.style.transitionDuration = duration;`,
          `node.style.setProperty("transition-timing-function", "ease-in");`,
          "",
        ].join("\n"),
      },
      `src/ui/renderer/Ring.tsx:1  style transition: literal time in "opacity 200ms ease-out"`,
      `src/ui/renderer/Ring.tsx:1  style transition: curve outside --motion-ease-*`,
      `src/ui/renderer/Ring.tsx:3  style transition-duration: literal time in "300ms"`,
      "src/ui/renderer/Ring.tsx:5  style transition names width",
      "src/ui/renderer/Ring.tsx:6  style transition-duration not from the motion tokens: duration",
      `src/ui/renderer/Ring.tsx:7  style transition-timing-function: curve outside --motion-ease-*`,
    );
  });

  it("reports every timed key of one inline style object, not only its first entry", () => {
    failsWith(
      {
        "src/ui/renderer/Ring.tsx": [
          `const a = <div style={{ opacity: 1, transition: "opacity 200ms ease-out", animationDuration: "300ms" }} />;`,
          `const b = <div style={{`,
          `  color: "red",`,
          `  transitionDuration: duration,`,
          `}} />;`,
          "",
        ].join("\n"),
      },
      `src/ui/renderer/Ring.tsx:1  style transition: literal time in "opacity 200ms ease-out"`,
      `src/ui/renderer/Ring.tsx:1  style animation-duration: literal time in "300ms"`,
      "src/ui/renderer/Ring.tsx:4  style transitionDuration not from the motion tokens: duration",
    );
  });

  it("reads .animate() keyframes: no layout property, and the spring only on a transform", () => {
    const ok = createRoot({
      "src/components/ui/motion/slide.tsx": [
        `import { timing } from "./motion-tokens.js";`,
        `node.animate([{ transform: "translate(" + dx + "px, " + dy + "px)" }, { transform: "none" }], timing("base", "spring", false));`,
        `node.animate([{ opacity }, { opacity: 1, offset: 1 }], timing("base", "enter", false));`,
        `node.animate([{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], timing("base", "enter", false));`,
        "",
      ].join("\n"),
    });
    expect(runGateScript(SCRIPT, ok).stderr).toBe("");
    failsWith(
      {
        "src/components/ui/motion/slide.tsx": [
          `import { timing } from "./motion-tokens.js";`,
          `node.animate([{ height: "0px" }, { height: "40px" }], timing("base", "standard", false));`,
          `node.animate([{ opacity: 0 }, { opacity: 1 }], timing("base", "spring", false));`,
          `node.animate([{ transform: "none", marginTop: 4 }], timing("fast", "exit", false));`,
          `node.animate(FRAMES, timing("fast", "exit", false));`,
          "",
        ].join("\n"),
      },
      "src/components/ui/motion/slide.tsx:2  .animate() keyframes move height",
      "src/components/ui/motion/slide.tsx:3  .animate() spring on opacity",
      "src/components/ui/motion/slide.tsx:4  .animate() keyframes move marginTop",
      "src/components/ui/motion/slide.tsx:5  .animate() keyframes not written inline: FRAMES",
    );
  });

  it("rejects layout properties named through transition-property", () => {
    failsWith(
      { "src/styles.css": `.panel { transition-property: opacity, height; transition-duration: var(--motion-base); }\n` },
      "src/styles.css:1  transition-property names height",
    );
  });

  it("pairs a spring longhand with its property, and refuses the spring on a non-transform class list", () => {
    const ok = createRoot({
      "src/styles.css": `.p { transition-property: box-shadow, transform; transition-timing-function: var(--motion-ease-standard), var(--motion-ease-spring); }\n`,
      "src/ui/renderer/Move.tsx": `const a = "transition-transform duration-(--motion-base) ease-spring";\n`,
    });
    expect(runGateScript(SCRIPT, ok).stderr).toBe("");
    failsWith(
      {
        "src/styles.css": `.p { transition-property: opacity; transition-timing-function: var(--motion-ease-spring); }\n`,
        "src/ui/renderer/Fade.tsx": `const a = "transition-opacity duration-(--motion-base) ease-spring";\nconst b = "transition-[transform,opacity] ease-spring";\n`,
      },
      "src/styles.css:1  spring on opacity",
      "src/ui/renderer/Fade.tsx:1  ease-spring on opacity",
      "src/ui/renderer/Fade.tsx:2  ease-spring on opacity",
    );
  });

  it("keeps loops to the working-now set", () => {
    const ok = createRoot({ "src/ui/renderer/Busy.tsx": `const a = "animate-spin";\nconst b = "animate-pulse bg-muted";\nconst c = "animate-none";\n` });
    expect(runGateScript(SCRIPT, ok).stderr).toBe("");
    failsWith(
      { "src/ui/renderer/Busy.tsx": `const a = "animate-bounce";\nconst b = "hover:animate-ping";\nconst c = "animate-[wiggle_1s_ease-in-out_infinite]";\n` },
      "src/ui/renderer/Busy.tsx:1  animate-bounce",
      "src/ui/renderer/Busy.tsx:2  animate-ping",
      "src/ui/renderer/Busy.tsx:3  animate-[wiggle_1s_ease-in-out_infinite]",
    );
  });

  it("rejects an unnamed transition list and a stagger past four steps", () => {
    const ok = createRoot({ "src/ui/renderer/List.tsx": `const a = "delay-[calc(var(--motion-stagger)*4)]";\n` });
    expect(runGateScript(SCRIPT, ok).stderr).toBe("");
    failsWith(
      { "src/ui/renderer/List.tsx": `const a = "transition-(--my-props)";\nconst b = "delay-[calc(var(--motion-stagger)*5)]";\n` },
      "src/ui/renderer/List.tsx:1  transition-(--my-props)",
      "src/ui/renderer/List.tsx:2  delay-[calc(var(--motion-stagger)*5)]",
    );
  });

  it("takes .animate() options only from the motion token module", () => {
    const ok = createRoot({
      "src/components/ui/motion/slide.tsx": [
        `import { timing as t } from "./motion-tokens.js";`,
        `node.animate([{ transform: "translate(1px, 2px)" }, { transform: "none" }], t("base", "spring", false));`,
        "",
      ].join("\n"),
    });
    expect(runGateScript(SCRIPT, ok).stderr).toBe("");
    failsWith(
      {
        "src/components/ui/motion/slide.tsx": [
          `import { SLIDE_OPTIONS } from "./slide-options.js";`,
          `node.animate([{ opacity: 0 }, { opacity: 1 }], SLIDE_OPTIONS);`,
          `node.animate([{ opacity: 0 }], { ...base });`,
          "",
        ].join("\n"),
      },
      "src/components/ui/motion/slide.tsx:2  .animate() options not from the motion token module: SLIDE_OPTIONS",
      "src/components/ui/motion/slide.tsx:3  .animate() options not from the motion token module: { ...base }",
    );
  });

  it("refuses a box-shadow transition on an element with a focus ring", () => {
    const ok = createRoot({ "src/ui/renderer/Card.tsx": `const a = "transition-colors focus-visible:ring-2 focus-visible:ring-ring";\nconst b = "transition-shadow hover:shadow-e2 focus-visible:outline-2";\n` });
    expect(runGateScript(SCRIPT, ok).stderr).toBe("");
    failsWith(
      { "src/ui/renderer/Card.tsx": `const a = "transition-shadow focus-visible:ring-2";\nconst b = "transition-[color,box-shadow] focus-visible:ring-3";\n` },
      "src/ui/renderer/Card.tsx:1  box-shadow transition beside focus-visible:ring",
      "src/ui/renderer/Card.tsx:2  box-shadow transition beside focus-visible:ring",
    );
  });

  it("fails closed when the scan root is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "ave-motion-tokens-empty-"));
    roots.push(root);
    const result = runGateScript(SCRIPT, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot scan src");
  });
});
