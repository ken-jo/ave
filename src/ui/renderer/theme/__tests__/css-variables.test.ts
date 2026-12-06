/**
 * Every CSS custom property the renderer reads must be written somewhere. An undefined `var(--x)` does not fail: the
 * declaration that uses it is silently dropped (or a `color-mix()` around it is invalidated), so a typo or a retired
 * name paints the browser default with no error. Retired names are listed with their replacement and may not be
 * read or written again.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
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
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" || name === "node_modules" ? [] : sourceFiles(path);
    return /\.(?:css|tsx?|html)$/.test(name) && !/\.(?:test|spec)\.tsx?$/.test(name) ? [path] : [];
  });
}

const NAME = "--[A-Za-z0-9_-]+";
const RENDERER_WRITERS = ["src/ui/", "src/components/", "src/lib/"];
const DECLARED = new RegExp(String.raw`(?<![\w-])(${NAME})["']?\s*:`, "g");
const QUOTED = new RegExp(String.raw`["'\`](${NAME})["'\`]`, "g");
// `var(--x` in CSS and TS, and Tailwind's `-(--x)` / `:(--x)` shorthand in class strings.
const READ = new RegExp(String.raw`var\(\s*(${NAME})(?![\w-])|[-:]\((${NAME})\)`, "g");

function scan() {
  const defined = new Set<string>([
    ...[...THEME_TOKEN_NAMES, ...THEME_SURFACE_NAMES].map((name) => `--${name}`),
    ...Object.keys(STATIC_DESIGN_TOKENS),
    ...SCHEMES.flatMap((scheme) => Object.keys(resolveTheme(scheme).glassStatus)).map((name) => `--glass-${name}`),
  ]);
  const reads: { name: string; at: string }[] = [];
  for (const path of sourceFiles(join(ROOT, "src"))) {
    const rel = relative(ROOT, path);
    // Comments that show an example (`hsl(var(--token))`) are not reads; blank them keeping line numbers.
    const text = readFileSync(path, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
      .replace(/(?<![:"'`\\])\/\/[^\n]*/g, "");
    text.split("\n").forEach((line, i) => {
      for (const [, name = ""] of line.matchAll(DECLARED)) defined.add(name);
      // A quoted name only counts as a writer in renderer code (setProperty, style objects); elsewhere under src a
      // quoted `--name` is a command-line flag.
      if (RENDERER_WRITERS.some((dir) => rel.startsWith(dir))) for (const [, name = ""] of line.matchAll(QUOTED)) defined.add(name);
      for (const [, call, shorthand] of line.matchAll(READ)) reads.push({ name: call ?? shorthand ?? "", at: `${rel}:${i + 1}` });
    });
  }
  return { defined, reads };
}

describe("CSS custom properties", () => {
  const { defined, reads } = scan();

  it("are written somewhere for every one the renderer reads", () => {
    expect(reads.length).toBeGreaterThan(100);
    const undefinedReads = reads
      .filter(({ name }) => !defined.has(name) && !EXTERNAL_PREFIXES.some((prefix) => name.startsWith(prefix)))
      .map(({ name, at }) => `${at} ${name}`);
    expect(undefinedReads).toEqual([]);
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
