#!/usr/bin/env node
// Require the elevation and radius tokens for renderer shadows and corners. Tailwind's stock
// `shadow-sm|md|lg…` paint a fixed black shadow that ignores the scheme's `--overlay` and the
// e1–e4 ladder, and a fixed `rounded-[10px]` ignores the radius scale and the 8px card cap in
// docs/DESIGN.md. The scan covers what styles.css's `@source "./**/*.{ts,tsx,html}"` feeds
// Tailwind. A missing scan root fails closed rather than reporting a clean tree.
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { walkSourceFiles } from "./lib/source-walk.mjs";

const SCAN_DIRS = ["src"];

// Left boundary: not part of a longer name or a CSS variable (`--shadow-sm-offsets`), so variant and
// important prefixes (`hover:shadow-md`, `!shadow-lg`) still match.
const LEFT = String.raw`(?<![A-Za-z0-9_\-[(/.$])`;
const RIGHT = String.raw`(?![A-Za-z0-9_\-[(/])`;

// Stock shadow steps. Use `shadow-e1`…`shadow-e4` or `shadow-(--elevation-*)`; `shadow-none` stays legal.
const STOCK_SHADOW = new RegExp(`${LEFT}shadow-(?:2xs|xs|sm|md|lg|xl|2xl|inner)${RIGHT}`, "g");
// Arbitrary shadows must name a token: `shadow-[var(--elevation-raised)]` passes, a literal does not.
const ARBITRARY_SHADOW = new RegExp(`${LEFT}shadow-\\[(?!var\\(--)[^\\]\\s]*\\]`, "g");
// Arbitrary radii must name a token (`rounded-[min(var(--radius-md),10px)]`) or inherit the parent's corner.
const ARBITRARY_RADIUS = new RegExp(
  `${LEFT}rounded(?:-(?:[trblse]|[trbl][lr]|s[se]|e[se]))?-\\[(?!inherit\\])(?![^\\]]*var\\(--)[^\\]\\s]*\\]`,
  "g",
);
// Stock radii above the 12px floating-surface cap.
const OVERSIZE_RADIUS = new RegExp(`${LEFT}rounded(?:-(?:[trblse]|[trbl][lr]|s[se]|e[se]))?-(?:2xl|3xl|4xl)${RIGHT}`, "g");
// The bare stock `shadow` is also an ordinary word ("shadow" mode, comments), so it only counts inside a
// string literal that reads as a class list: at least one other whitespace-separated token beside it.
const STRING_LITERAL = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`/g;
const BARE_SHADOW_TOKEN = /^(?:[a-z0-9-]+:)*!?shadow$/;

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
    if (tokens.length < 2) continue;
    for (const token of tokens) if (BARE_SHADOW_TOKEN.test(token)) hits.push(token);
  }
  return hits;
}

const { root } = parseArgs(process.argv.slice(2));
const violations = [];
let scanned = 0;

for (const dir of SCAN_DIRS) {
  let files;
  try {
    files = walkSourceFiles(join(root, dir), {
      skipDirs: new Set(["__tests__", "node_modules"]),
      extensions: [".ts", ".tsx", ".html"],
      accept: (p) => !TEST_FILE.test(p),
    });
  } catch (error) {
    console.error(`[shape-token-check] FAIL — cannot scan ${toPosix(dir)}: ${error.message}`);
    process.exit(1);
  }
  for (const p of files) {
    scanned += 1;
    const rel = toPosix(relative(root, p));
    readFileSync(p, "utf8").split("\n").forEach((line, i) => {
      const at = `${rel}:${i + 1}`;
      for (const re of [STOCK_SHADOW, ARBITRARY_SHADOW, ARBITRARY_RADIUS, OVERSIZE_RADIUS]) {
        for (const m of line.matchAll(re)) violations.push(`${at}  ${m[0]}`);
      }
      for (const token of bareShadows(line)) violations.push(`${at}  ${token}`);
    });
  }
}

if (violations.length > 0) {
  console.error(
    "[shape-token-check] FAIL — stock or literal shadows/radii found.\n" +
      "Shadows: shadow-e1…shadow-e4 or shadow-(--elevation-pane|raised|floating); shadow-none is fine. " +
      "Radii: rounded-sm|md|lg (cards stay at rounded-lg or less), rounded-xl for floating surfaces, " +
      "or a token such as rounded-(--shape-radius-xs). See Shape/radius/elevation in docs/DESIGN.md.\n",
  );
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(`[shape-token-check] OK files=${scanned}`);
