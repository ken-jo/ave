#!/usr/bin/env node
// Hold the meaning colours to their roles (docs/DESIGN.md, Meaning colours). Danger, caution, success and information
// are shown by a mark and a tint, and their words are ink. A status colour that has to be read as text is darkened until
// a yellow is brown, and a tint made of it is beige, so none of these may come back:
//   - a word written in a meaning colour (`text-warning`): write the words in ink, with `ave-mark-warning` where they
//     have no tint or line of their own, or give an icon `text-warning-fill`;
//   - a meaning colour at a strength (`bg-warning/20`, `border-destructive/(--opacity-medium)`): the tint is
//     `bg-warning-wash` and the line is `border-warning-fill`, each solved per scheme;
//   - a line in the text-capable colour (`border-warning`): the line is the mark, `border-warning-fill`;
//   - a solid ground in the text-capable colour without its ink (`bg-destructive` with no `text-destructive-foreground`
//     in the same class list): a dot or a bar is the mark, `bg-destructive-fill`;
//   - a glyph or a graphic in the text-capable colour (`stroke-warning`, `hsl(var(--warning))` in code): the mark again.
// The scan covers what styles.css's `@source "./**/*.{ts,tsx,html}"` feeds Tailwind, plus `@apply` in stylesheets. A
// missing scan root fails closed rather than reporting a clean tree.
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { walkSourceFiles } from "./lib/source-walk.mjs";

const SCAN_DIRS = ["src"];
const MEANING = "destructive|warning|success|info";
// Left boundary: not part of a longer name or a CSS variable, so variant and important prefixes still match.
const LEFT = String.raw`(?<![A-Za-z0-9_\-[(/.$])`;
const STRENGTH = String.raw`\/(?:\(--[\w-]+\)|\[[^\]\s]+\]|[0-9]+)`;
const PAINT = "bg|text|border(?:-[trblxyse])?|ring|outline|divide|fill|stroke|from|via|to|decoration|caret|accent|shadow";

const COLOURED_WORD = new RegExp(`${LEFT}((?:[\\w\\[\\]=&>-]+:)*)text-(${MEANING})(?![\\w/-])`, "g");
const AT_A_STRENGTH = new RegExp(`${LEFT}((?:[\\w\\[\\]=&>-]+:)*)(${PAINT})-(${MEANING})(?:-(?:fill|wash|foreground))?${STRENGTH}`, "g");
const TEXT_COLOUR_LINE = new RegExp(`${LEFT}((?:[\\w\\[\\]=&>-]+:)*)(border(?:-[trblxyse])?|ring|outline|divide)-(${MEANING})(?![\\w/-])`, "g");
const SOLID_GROUND = new RegExp(`${LEFT}((?:[\\w\\[\\]=&>-]+:)*)bg-(${MEANING})(?![\\w/-])`, "g");
const CLASS_LIST = /(["'`])((?:(?!\1)[^\n\\]|\\.)*)\1/g;

// A graphic drawn in code (an svg stroke, a canvas, an inline style) reads the custom property itself: the text-capable
// colour is not a graphic's colour either.
const VAR_IN_CODE = new RegExp(`var\\(--(${MEANING})\\)`, "g");
const GLYPH_PAINT = new RegExp(`${LEFT}((?:[\\w\\[\\]=&>-]+:)*)(fill|stroke)-(${MEANING})(?![\\w/-])`, "g");
// The theme layer defines and projects the custom properties; it names them by right.
const THEME_FILE = /^src\/ui\/renderer\/(?:theme\/|components\/mcp-app-host-context\.ts$)/;

const TEST_FILE = /\.(?:test|spec)\.tsx?$/;

function parseArgs(argv) {
  const flag = argv.indexOf("--root");
  if (flag === -1) return { root: process.cwd() };
  const value = argv[flag + 1];
  if (value === undefined || value.startsWith("--")) {
    console.error("[control-token-check] FAIL — `--root` needs a directory, e.g. `--root /path/to/checkout`.");
    process.exit(1);
  }
  return { root: value };
}

function toPosix(p) {
  return sep === "/" ? p : p.split(sep).join("/");
}

const { root } = parseArgs(process.argv.slice(2));
const violations = [];
let scanned = 0;

for (const dir of SCAN_DIRS) {
  let files;
  try {
    files = walkSourceFiles(join(root, dir), {
      skipDirs: new Set(["__tests__", "node_modules"]),
      extensions: [".ts", ".tsx", ".html", ".css"],
      accept: (p) => !TEST_FILE.test(p),
    });
  } catch (error) {
    console.error(`[control-token-check] FAIL — cannot scan ${toPosix(dir)}: ${error.message}`);
    process.exit(1);
  }
  for (const p of files) {
    scanned += 1;
    const rel = toPosix(relative(root, p));
    const text = readFileSync(p, "utf8");
    // A stylesheet reaches the utilities only through `@apply`; its declarations and comments are not classes.
    const lines = p.endsWith(".css")
      ? text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).split("\n").map((line) => /@apply\s+([^;]*)/.exec(line)?.[1] ?? "")
      : text.split("\n");
    lines.forEach((line, i) => {
      const at = `${rel}:${i + 1}`;
      for (const m of line.matchAll(COLOURED_WORD)) violations.push(`${at}  ${m[0]} (words are ink: ave-mark-${m[2]} for the words, text-${m[2]}-fill for an icon)`);
      for (const m of line.matchAll(AT_A_STRENGTH)) violations.push(`${at}  ${m[0]} (no strengths: bg-${m[3]}-wash for a tint, border-${m[3]}-fill for a line)`);
      for (const m of line.matchAll(TEXT_COLOUR_LINE)) violations.push(`${at}  ${m[0]} (a line is the mark: ${m[2]}-${m[3]}-fill)`);
      for (const m of line.matchAll(GLYPH_PAINT)) violations.push(`${at}  ${m[0]} (a glyph is the mark: ${m[2]}-${m[3]}-fill)`);
      if (!p.endsWith(".css") && !THEME_FILE.test(rel)) {
        for (const m of line.matchAll(VAR_IN_CODE)) violations.push(`${at}  ${m[0]} (a graphic is the mark: var(--${m[1]}-fill))`);
      }
      // A solid ground keeps its pair: the class list that names it also names its ink.
      const lists = p.endsWith(".css") ? [line] : [...line.matchAll(CLASS_LIST)].map((m) => m[2]);
      for (const list of lists) {
        for (const m of list.matchAll(SOLID_GROUND)) {
          if (!new RegExp(`text-${m[2]}-foreground(?![\\w-])`).test(list)) violations.push(`${at}  ${m[0]} (a dot or a bar is the mark: bg-${m[2]}-fill; a filled control names text-${m[2]}-foreground beside it)`);
        }
      }
    });
  }
}

if (violations.length > 0) {
  console.error(
    "[control-token-check] FAIL — a meaning colour is used outside its roles.\n" +
      "A meaning is a mark (…-fill) and a tint (…-wash); its words are ink. See Meaning colours in docs/DESIGN.md.\n",
  );
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(`[control-token-check] OK files=${scanned}`);
