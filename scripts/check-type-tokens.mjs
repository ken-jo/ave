#!/usr/bin/env node
// Require the named type scale for renderer text sizes; an arbitrary length ignores the
// appearance font-size scale, and Tailwind's stock steps are second names for a scale step.
// The scan covers what styles.css's `@source "./**/*.{ts,tsx,html}"` feeds Tailwind, plus `@apply` in stylesheets. A missing scan root fails closed rather than reporting a clean tree.
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { walkSourceFiles } from "./lib/source-walk.mjs";

const SCAN_DIRS = ["src"];

// Matches `text-[11px]`, `text-[0.7rem]`, `text-[length:1.1em]`, any unit case, and variant or
// important forms such as `sm:!text-[9px]`. Colour forms (`text-[hsl(...)]`, `text-[CanvasText]`,
// `text-[var(--x)]`) do not start with a number and are left alone.
const ARBITRARY_SIZE = /\btext-\[(?:length:)?[0-9.]+(?:px|rem|em)\]/gi;

// Retired spellings: each step has one name. `text-xs` is `text-micro`, `text-sm` is `text-body-sm`,
// `text-base` is `text-body` (same computed size and line-height; see `--text-*` in src/styles.css).
// The left boundary rejects `-`, so CSS variables such as `--ave-text-xs` stay legal. The right boundary accepts a
// line-height modifier (`text-sm/6`, `text-xs/[1.1]`, `text-sm/(--x)`): it is still the retired step.
const RETIRED_STEP = /(?<![A-Za-z0-9_\-[(/.$])text-(?:xs|sm|base)(?:(?=\/[0-9[(])|(?![A-Za-z0-9_\-[(/]))/g;
const CANONICAL = { "text-xs": "text-micro", "text-sm": "text-body-sm", "text-base": "text-body" };

const TEST_FILE = /\.(?:test|spec)\.tsx?$/;

function parseArgs(argv) {
  const flag = argv.indexOf("--root");
  if (flag === -1) return { root: process.cwd() };
  const value = argv[flag + 1];
  if (value === undefined || value.startsWith("--")) {
    console.error("[type-token-check] FAIL — `--root` needs a directory, e.g. `--root /path/to/checkout`.");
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
    console.error(`[type-token-check] FAIL — cannot scan ${toPosix(dir)}: ${error.message}`);
    process.exit(1);
  }
  for (const p of files) {
    scanned += 1;
    const rel = toPosix(relative(root, p));
    const text = readFileSync(p, "utf8");
    // A stylesheet reaches the type utilities only through `@apply`; its declarations and comments are not classes.
    const lines = p.endsWith(".css")
      ? text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).split("\n").map((line) => /@apply\s+([^;]*)/.exec(line)?.[1] ?? "")
      : text.split("\n");
    lines.forEach((line, i) => {
      for (const m of line.matchAll(ARBITRARY_SIZE)) violations.push(`${rel}:${i + 1}  ${m[0]}`);
      for (const m of line.matchAll(RETIRED_STEP)) violations.push(`${rel}:${i + 1}  ${m[0]} (use ${CANONICAL[m[0]]})`);
    });
  }
}

if (violations.length > 0) {
  console.error(
    "[type-token-check] FAIL — arbitrary or retired text sizes found.\n" +
      "Use the type scale (text-tiny, text-dense, text-micro, text-caption, text-body-sm, text-body; text-lg and up for titles). " +
      "See the type scale in docs/DESIGN.md and --text-* in src/styles.css.\n",
  );
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(`[type-token-check] OK files=${scanned}`);
