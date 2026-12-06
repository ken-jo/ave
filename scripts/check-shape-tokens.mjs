#!/usr/bin/env node
// Require the elevation and radius tokens for renderer shadows and corners. Tailwind's stock
// `shadow-sm|md|lg…` paint a fixed black shadow that ignores the scheme's `--overlay` and the
// e1–e4 ladder, and a fixed `rounded-[10px]` ignores the radius scale and the 8px card cap in
// docs/DESIGN.md. The scan covers what styles.css's `@source "./**/*.{ts,tsx,html}"` feeds
// Tailwind, plus `@apply` in stylesheets. A missing scan root fails closed rather than reporting a clean tree.
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { walkSourceFiles } from "./lib/source-walk.mjs";

const SCAN_DIRS = ["src"];

// Left boundary: not part of a longer name or a CSS variable (`--shadow-sm-offsets`), so variant and
// important prefixes (`hover:shadow-md`, `!shadow-lg`) still match.
const LEFT = String.raw`(?<![A-Za-z0-9_\-[(/.$])`;
// Right boundary: the end of the class, or an opacity modifier (`shadow-md/20`, `shadow-lg/[.3]`, `shadow-md/(--x)`),
// which paints the same stock step. Any other `/` (a path segment) still ends the match without a hit.
const RIGHT = String.raw`(?:(?=/[0-9[(])|(?![A-Za-z0-9_\-[(/]))`;

// Stock shadow steps. Use `shadow-e1`…`shadow-e4` or `shadow-(--elevation-*)`; `shadow-none` stays legal.
const STOCK_SHADOW = new RegExp(`${LEFT}shadow-(?:2xs|xs|sm|md|lg|xl|2xl|inner)${RIGHT}`, "g");
// Arbitrary shadows must name a token: `shadow-[var(--elevation-floating)]` passes, a literal does not.
const ARBITRARY_SHADOW = new RegExp(`${LEFT}shadow-\\[(?!var\\(--)[^\\]\\s]*\\]`, "g");
// Arbitrary radii must be built from tokens alone or inherit the parent's corner. A token mixed with a literal length
// (`rounded-[calc(var(--radius)+6px)]`, `rounded-[min(var(--radius-md),10px)]`) still fixes a size outside the scale;
// name that expression as a radius token in src/styles.css instead. Unitless factors (`calc(var(--radius)*0.6)`) are fine.
const ARBITRARY_RADIUS = new RegExp(
  `${LEFT}rounded(?:-(?:[trblse]|[trbl][lr]|s[se]|e[se]))?-\\[(?!inherit\\])[^\\]\\s]*\\]`,
  "g",
);
// Any CSS length unit, in any case (`10PX` is still 10px).
const LITERAL_LENGTH = /(?<![A-Za-z0-9_-])[0-9.]+(?:px|rem|em|ex|ch|cap|ic|lh|rlh|%|vh|vw|vmin|vmax|dvh|dvw|svh|svw|lvh|lvw|cqw|cqh|cqi|cqb|cqmin|cqmax|pt|pc|cm|mm|q|in)(?![A-Za-z0-9_-])/i;
function literalRadius(value) {
  if (!value.includes("var(--")) return true;
  return LITERAL_LENGTH.test(value.replace(/var\(--[A-Za-z0-9_-]+\)/g, ""));
}
// Stock radii above the 12px floating-surface cap.
const OVERSIZE_RADIUS = new RegExp(`${LEFT}rounded(?:-(?:[trblse]|[trbl][lr]|s[se]|e[se]))?-(?:2xl|3xl|4xl)${RIGHT}`, "g");
// The bare stock `shadow` is also an ordinary word ("shadow" mode, `/etc/shadow`, comments), so it counts where it can
// only be a class: inside a string literal that reads as a class list (another token beside it), with a variant,
// important or opacity form (`hover:shadow`, `!shadow`, `shadow/20`), or alone as a `className`/class-merge argument.
const STRING_LITERAL = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`/g;
const BARE_SHADOW_TOKEN = /^(?:[a-z0-9-]+:)*!?shadow(?:\/\S+)?$/;
const CLASS_ONLY_SHADOW = /^(?:(?:[a-z0-9-]+:)+!?shadow(?:\/\S+)?|!shadow(?:\/\S+)?|shadow\/\S+)$/;
const LONE_CLASS_SHADOW = /(?:\bclass(?:Name)?=\{?\s*|\b(?:cn|cva|clsx|twMerge)\((?:[^()]*,\s*)?)(["'`])shadow\1/g;

const TEST_FILE = /\.(?:test|spec)\.tsx?$/;

function parseArgs(argv) {
  const flag = argv.indexOf("--root");
  if (flag === -1) return { root: process.cwd() };
  const value = argv[flag + 1];
  if (value === undefined || value.startsWith("--")) {
    console.error("[shape-token-check] FAIL — `--root` needs a directory, e.g. `--root /path/to/checkout`.");
    process.exit(1);
  }
  return { root: value };
}

function toPosix(p) {
  return sep === "/" ? p : p.split(sep).join("/");
}

function bareShadows(line) {
  const hits = [];
  for (const m of line.matchAll(STRING_LITERAL)) {
    const tokens = (m[1] ?? m[2] ?? m[3] ?? "").split(/\s+/).filter(Boolean);
    if (tokens.length < 2) {
      if (tokens.length === 1 && CLASS_ONLY_SHADOW.test(tokens[0])) hits.push(tokens[0]);
      continue;
    }
    for (const token of tokens) if (BARE_SHADOW_TOKEN.test(token)) hits.push(token);
  }
  for (const _ of line.matchAll(LONE_CLASS_SHADOW)) hits.push("shadow");
  return hits;
}

// Stylesheets reach Tailwind utilities only through `@apply`, so those lines get the same class checks.
function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}
function shapeViolations(text) {
  const found = [];
  for (const re of [STOCK_SHADOW, ARBITRARY_SHADOW, OVERSIZE_RADIUS]) for (const m of text.matchAll(re)) found.push(m[0]);
  for (const m of text.matchAll(ARBITRARY_RADIUS)) if (literalRadius(m[0])) found.push(m[0]);
  return found;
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
    console.error(`[shape-token-check] FAIL — cannot scan ${toPosix(dir)}: ${error.message}`);
    process.exit(1);
  }
  for (const p of files) {
    scanned += 1;
    const rel = toPosix(relative(root, p));
    const text = readFileSync(p, "utf8");
    if (p.endsWith(".css")) {
      stripCssComments(text).split("\n").forEach((line, i) => {
        const apply = /@apply\s+([^;]*)/.exec(line);
        if (!apply) return;
        const classes = apply[1];
        for (const hit of shapeViolations(classes)) violations.push(`${rel}:${i + 1}  ${hit}`);
        for (const token of classes.split(/\s+/)) if (BARE_SHADOW_TOKEN.test(token)) violations.push(`${rel}:${i + 1}  ${token}`);
      });
      continue;
    }
    text.split("\n").forEach((line, i) => {
      const at = `${rel}:${i + 1}`;
      for (const hit of shapeViolations(line)) violations.push(`${at}  ${hit}`);
      for (const token of bareShadows(line)) violations.push(`${at}  ${token}`);
    });
  }
}

if (violations.length > 0) {
  console.error(
    "[shape-token-check] FAIL — stock or literal shadows/radii found.\n" +
      "Shadows: shadow-e1…shadow-e4, shadow-(--depth-*) or shadow-(--elevation-floating); shadow-none is fine. " +
      "Radii: rounded-sm|md|lg (cards stay at rounded-lg or less), rounded-xl for floating surfaces, " +
      "or a token such as rounded-(--shape-radius-xs). See Shape/radius/elevation in docs/DESIGN.md.\n",
  );
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(`[shape-token-check] OK files=${scanned}`);
