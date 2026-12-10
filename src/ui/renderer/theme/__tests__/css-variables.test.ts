/**
 * Every CSS custom property the renderer reads must be written somewhere. An undefined `var(--x)` does not fail: the
 * declaration that uses it is silently dropped (or a `color-mix()` around it is invalidated), so a typo or a retired
 * name paints the browser default with no error. Retired names are listed with their replacement and may not be
 * read or written again.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { THEME_SURFACE_NAMES, THEME_TOKEN_NAMES } from "../../../../shared/theme-tokens.js";
import { STATIC_DESIGN_TOKENS } from "../design-tokens.js";
import { resolveTheme } from "../resolve-theme.js";
import { SCHEMES } from "../schemes/index.js";

const ROOT = resolve(__dirname, "../../../../..");

/** Written by a library at runtime, not by Ave: Tailwind's internal properties and Radix's measured sizes. */
const EXTERNAL_PREFIXES = ["--tw-", "--radix-"];

/** Retired names and what replaced them. Shrink-only in spirit: a name lands here when it is renamed, and stays. */
const RETIRED = new Map<string, string>([
  ["--file-change-add-fg", "--file-add-fg"], ["--file-change-add-bg", "--file-add-bg"],
  ["--file-change-delete-fg", "--file-delete-fg"], ["--file-change-delete-bg", "--file-delete-bg"],
  ["--file-change-modify-fg", "--file-modify-fg"], ["--file-change-modify-bg", "--file-modify-bg"],
  ["--file-change-session-fg", "--file-session-fg"], ["--file-change-session-bg", "--file-session-bg"],
  ["--file-change-selection-bg", "--file-selection-bg"],
  ["--diff-add", "--diff-add-bg"], ["--diff-remove", "--diff-remove-bg"],
  // A resting card, plate or pane is the depth plane; a flat edge is the depth hairline (docs/DESIGN.md, Depth).
  ["--elevation-pane", "--depth-plane"], ["--elevation-raised", "--depth-plane"], ["--surface-hairline", "--depth-hairline"],
  // The main panel's light inner edge gave way to the shell cards' one edge (owner, 2026-12-10).
  ["--depth-frost-edge", "--shell-card-edge"], ["--depth-a-frost", "--depth-a-edge"],
]);

/**
 * Optional knobs: read only with a fallback (`var(--x, value)`) and set by a consumer when it wants another value, so
 * no writer is required. Each needs a reason, and every read of it must carry the fallback.
 */
const OPTIONAL = new Map<string, string>([
  ["--expand-max-h", "upper bound of .ave-anim-expand; an ancestor or the element may override the 1200px default"],
]);

/**
 * Reads whose name is built at runtime (`var(--${name})`) cannot be checked by name. Each is listed by file and the
 * exact template, with the closed set it draws from.
 */
const TEMPLATE_READS = new Map<string, string>([
  ["src/ui/renderer/components/MemoryView.tsx var(--${", "MEMORY_SOURCE_TOKENS values: chart-1..chart-5"],
  ["src/ui/renderer/components/MemoryViewWin32.tsx var(--${", "MEMORY_SOURCE_TOKENS values: chart-1..chart-5"],
  ["src/ui/renderer/components/memory-graph-renderer.ts var(--${", "MEMORY_SOURCE_TOKENS values: chart-1..chart-5"],
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" || name === "node_modules" ? [] : sourceFiles(path);
    return /\.(?:css|tsx?|html)$/.test(name) && !/\.(?:test|spec)\.tsx?$/.test(name) ? [path] : [];
  });
}

const NAME = "--[A-Za-z0-9_-]+";
// Writers: a CSS declaration or a style-object key (`--x: …`, `"--x": …`, `["--x" as string]: …`), or
// `setProperty("--x", …)`.
const DECLARED = new RegExp(String.raw`(?<![\w-])(${NAME})(?:["'\`](?:\s+as\s+\w+)?\]?)?\s*:(?!:)`, "g");
const SET_PROPERTY = new RegExp(String.raw`setProperty\(\s*["'\`](${NAME})["'\`]`, "g");
// Reads: `var(--x` (with or without a fallback), Tailwind's `-(--x)`, `:(--x)` and `/(--x)` shorthands, and
// `getPropertyValue("--x")`.
const READ = new RegExp(String.raw`var\(\s*(${NAME})(?![\w-])(\s*,)?|[-:/]\((${NAME})\)|getPropertyValue\(\s*["'\`](${NAME})["'\`]`, "g");
const TEMPLATE_READ = /var\(\s*--[A-Za-z0-9_-]*\$\{/g;

interface Source { rel: string; text: string }
interface Read { name: string; at: string; fallback: boolean }

function stripComments(text: string): string {
  // Comments that show an example (`hsl(var(--token))`) are not reads; blank them keeping line numbers.
  return text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/(?<![:"'`\\])\/\/[^\n]*/g, "");
}

function scan(sources: readonly Source[]) {
  const defined = new Set<string>([
    ...[...THEME_TOKEN_NAMES, ...THEME_SURFACE_NAMES].map((name) => `--${name}`),
    ...Object.keys(STATIC_DESIGN_TOKENS),
    ...SCHEMES.flatMap((scheme) => Object.keys(resolveTheme(scheme).glassStatus)).map((name) => `--glass-${name}`),
  ]);
  const reads: Read[] = [];
  const templates: string[] = [];
  for (const { rel, text } of sources) {
    stripComments(text).split("\n").forEach((line, i) => {
      for (const [, name = ""] of line.matchAll(DECLARED)) defined.add(name);
      for (const [, name = ""] of line.matchAll(SET_PROPERTY)) defined.add(name);
      for (const [, call, fallback, shorthand, computed] of line.matchAll(READ)) {
        reads.push({ name: call ?? shorthand ?? computed ?? "", at: `${rel}:${i + 1}`, fallback: fallback !== undefined });
      }
      for (const m of line.matchAll(TEMPLATE_READ)) templates.push(`${rel} ${m[0].replace(/^var\(\s*/, "var(")}`);
    });
  }
  const undefinedReads = reads
    .filter(({ name }) => !defined.has(name) && !OPTIONAL.has(name) && !EXTERNAL_PREFIXES.some((prefix) => name.startsWith(prefix)))
    .map(({ name, at }) => `${at} ${name}`);
  return { defined, reads, templates, undefinedReads };
}

function repoSources(): Source[] {
  return sourceFiles(join(ROOT, "src")).map((path) => ({ rel: relative(ROOT, path).split(sep).join("/"), text: readFileSync(path, "utf8") }));
}

describe("CSS custom properties", () => {
  const sources = repoSources();
  const { defined, reads, templates, undefinedReads } = scan(sources);

  it("are written somewhere for every one the renderer reads", () => {
    expect(reads.length).toBeGreaterThan(500);
    expect(undefinedReads).toEqual([]);
  });

  it("catch an undefined name in every read form, including the opacity shorthand", () => {
    const probe = { rel: "src/ui/Probe.tsx", text: [
      `const a = "bg-muted/(--opacity-halff)";`,
      `const b = "w-(--panel-widthh) data-[x]:h-(--panel-heightt)";`,
      `const c = { color: "var(--foregroundd)" };`,
      `const d = getComputedStyle(el).getPropertyValue("--shell-card-gapp");`,
      `const e = { "--probe-written": "1px" }; const f = "w-(--probe-written)";`,
      `el.style.setProperty("--probe-set", "2px"); const g = "h-(--probe-set)";`,
      `const h = isFlag("--probe-flag"); const i = "h-(--probe-flag)";`,
    ].join("\n") };
    expect(scan([...sources, probe]).undefinedReads).toEqual([
      "src/ui/Probe.tsx:1 --opacity-halff",
      "src/ui/Probe.tsx:2 --panel-widthh",
      "src/ui/Probe.tsx:2 --panel-heightt",
      "src/ui/Probe.tsx:3 --foregroundd",
      "src/ui/Probe.tsx:4 --shell-card-gapp",
      "src/ui/Probe.tsx:7 --probe-flag",
    ]);
  });

  it("list every runtime-built name they read, with the set it draws from", () => {
    expect([...new Set(templates)].sort()).toEqual([...TEMPLATE_READS.keys()].sort());
  });

  it("read an optional knob only with its fallback", () => {
    for (const [name, reason] of OPTIONAL) {
      const uses = reads.filter((read) => read.name === name);
      expect(uses.length, `${name} (${reason}) is no longer read; drop it from OPTIONAL`).toBeGreaterThan(0);
      expect(uses.filter(({ fallback }) => !fallback).map(({ at }) => at), `${name} without a fallback`).toEqual([]);
    }
  });

  it("define the depth recipes, the signal layers and the run marks, with every alpha they read", () => {
    const recipes = ["--depth-plane", "--depth-raise", "--depth-sink", "--depth-sink-soft", "--depth-primary", "--depth-hairline",
      "--signal-halo", "--signal-dot-ring", "--mark-queued", "--mark-scheduled"];
    for (const name of [...recipes, "--depth-edge-ink", "--glass-signal", "--glass-signal-fill", "--glass-signal-foreground"]) expect(defined.has(name), name).toBe(true);
    const alphas = new Set(reads.filter(({ name }) => name.startsWith("--depth-a-")).map(({ name }) => name));
    expect(alphas.size).toBeGreaterThan(10);
    for (const name of alphas) expect(defined.has(name), name).toBe(true);
  });

  it("give every shell card one edge: the plane's ring, and the same ink thicker and firmer for the focused pane", () => {
    const css = readFileSync(join(ROOT, "src/styles.css"), "utf8");
    const value = (name: string) => {
      const match = new RegExp(`\\s${name}:\\s*([^;]+);`).exec(css);
      if (!match) throw new Error(`${name} is not declared`);
      return (match[1] ?? "").replace(/\s+/g, " ").trim();
    };
    expect(value("--depth-edge")).toBe("hsl(var(--depth-edge-ink) / var(--depth-a-edge))");
    // The rail, the list card and a floating side panel are planes: the plane's first layer is the shell edge.
    expect(value("--depth-plane").startsWith("0 0 0 1px var(--depth-edge),")).toBe(true);
    expect(value("--shell-card-edge-width")).toBe("1px");
    expect(value("--shell-card-edge-focus-width")).toBe("2px");
    expect(value("--shell-card-edge")).toBe("0 0 0 var(--shell-card-edge-width) var(--depth-edge)");
    // The focused pane's ring: the same ink, a step firmer.
    expect(value("--depth-edge-focus")).toBe("hsl(var(--depth-edge-ink) / var(--depth-a-edge-focus))");
    expect(value("--shell-card-edge-focus")).toBe("0 0 0 var(--shell-card-edge-focus-width) var(--depth-edge-focus)");
    // Forced colours drop box shadows: the shell cards draw the same widths as outlines in system colours.
    const forced = css.slice(css.indexOf("@media (forced-colors: active) {\n  .ave-shell-card"));
    expect(forced).toMatch(/\.ave-shell-card \{\s*outline: var\(--shell-card-edge-width\) solid CanvasText;/);
    expect(forced).toMatch(/\.ave-shell-card\[data-shell-card-focus\] \{\s*outline-width: var\(--shell-card-edge-focus-width\);\s*outline-color: Highlight;/);
  });

  it("do not use a retired name", () => {
    const retired = reads.filter(({ name }) => RETIRED.has(name)).map(({ name, at }) => `${at} ${name} (use ${RETIRED.get(name)})`);
    expect(retired).toEqual([]);
    for (const [name, replacement] of RETIRED) {
      expect(defined.has(name), `${name} is declared again; use ${replacement}`).toBe(false);
      expect(defined.has(replacement), `${replacement} must exist`).toBe(true);
    }
  });
});
