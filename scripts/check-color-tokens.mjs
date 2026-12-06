#!/usr/bin/env node
// Require theme tokens for renderer colors and named opacity tokens for their alpha; only existing allow-listed
// literals are exempt. Stylesheets under src are scanned too: a hex in CSS bypasses the scheme just as one in TSX does.
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { walkSourceFiles } from "./lib/source-walk.mjs";

// `--root <checkout>` scans another tree (the gate tests use fixtures); the default is the working directory.
const rootFlag = process.argv.indexOf("--root");
const ROOT = rootFlag === -1 ? process.cwd() : process.argv[rootFlag + 1];
if (ROOT === undefined || ROOT.startsWith("--")) {
  console.error("[color-token-check] FAIL — `--root` needs a directory, e.g. `--root /path/to/checkout`.");
  process.exit(1);
}
const SRC_DIR = join(ROOT, "src", "ui");
const CSS_DIR = join(ROOT, "src");

const PATTERNS = [
  ["hsl-literal", /hsl\(\s*[0-9]/g],
  ["named-color-literal", /['"](?:white|black)['"]/g],
  ["hex-literal", /['"]#[0-9a-fA-F]{3,8}['"]/g],
  ["tailwind-palette", /\b(?:from|via|to)-(?:sky|emerald|amber|violet|rose|red|blue|green|purple|orange|pink|indigo)-[0-9]{2,3}\b/g],
];

// CSS colour literals: hex, named colours, and every colour function with literal channels. Theme colours are
// `hsl(var(--token))`; relative colours built from a token (`oklch(from var(--x) …)`) and `color-mix()` stay legal.
// Named colours are checked only in declaration values, so `white-space`, selectors and custom-property names pass.
const CSS_NAMED_COLORS = [
  "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure", "beige", "bisque", "black", "blanchedalmond", "blue", "blueviolet", "brown",
  "burlywood", "cadetblue", "chartreuse", "chocolate", "coral", "cornflowerblue", "cornsilk", "crimson", "cyan", "darkblue", "darkcyan", "darkgoldenrod",
  "darkgray", "darkgreen", "darkgrey", "darkkhaki", "darkmagenta", "darkolivegreen", "darkorange", "darkorchid", "darkred", "darksalmon", "darkseagreen", "darkslateblue",
  "darkslategray", "darkslategrey", "darkturquoise", "darkviolet", "deeppink", "deepskyblue", "dimgray", "dimgrey", "dodgerblue", "firebrick", "floralwhite", "forestgreen",
  "fuchsia", "gainsboro", "ghostwhite", "gold", "goldenrod", "gray", "green", "greenyellow", "grey", "honeydew", "hotpink", "indianred",
  "indigo", "ivory", "khaki", "lavender", "lavenderblush", "lawngreen", "lemonchiffon", "lightblue", "lightcoral", "lightcyan", "lightgoldenrodyellow", "lightgray",
  "lightgreen", "lightgrey", "lightpink", "lightsalmon", "lightseagreen", "lightskyblue", "lightslategray", "lightslategrey", "lightsteelblue", "lightyellow", "lime", "limegreen",
  "linen", "magenta", "maroon", "mediumaquamarine", "mediumblue", "mediumorchid", "mediumpurple", "mediumseagreen", "mediumslateblue", "mediumspringgreen", "mediumturquoise", "mediumvioletred",
  "midnightblue", "mintcream", "mistyrose", "moccasin", "navajowhite", "navy", "oldlace", "olive", "olivedrab", "orange", "orangered", "orchid",
  "palegoldenrod", "palegreen", "paleturquoise", "palevioletred", "papayawhip", "peachpuff", "peru", "pink", "plum", "powderblue", "purple", "rebeccapurple",
  "red", "rosybrown", "royalblue", "saddlebrown", "salmon", "sandybrown", "seagreen", "seashell", "sienna", "silver", "skyblue", "slateblue",
  "slategray", "slategrey", "snow", "springgreen", "steelblue", "tan", "teal", "thistle", "tomato", "turquoise", "violet", "wheat",
  "white", "whitesmoke", "yellow", "yellowgreen",
];
const CSS_PATTERNS = [
  // CSS function names are case-insensitive (`RGB(0 0 0)` is a colour), so every function pattern is too.
  ["css-hex-literal", /(?<![\w&-])#[0-9a-fA-F]{3,8}\b/g],
  ["css-rgb-literal", /\brgba?\(\s*[0-9.]/gi],
  ["css-hsl-literal", /\bhsla?\(\s*[0-9.]/gi],
  ["css-color-function-literal", /\b(?:oklch|oklab|lch|lab|hwb)\(\s*[0-9.]/gi],
  ["css-color-space-literal", /\bcolor\(\s*[a-z0-9-]+\s+[0-9.]/gi],
];
const CSS_NAMED_COLOR = new RegExp(`(?<![\\w-])(?:${CSS_NAMED_COLORS.join("|")})(?![\\w-])`, "gi");

/** Named colours in declaration values (a value may span lines), with line numbers; quoted strings and url()s are skipped. */
function namedColorsIn(text) {
  const hits = [];
  // A declaration value ends at `;` or `}`; a match that runs into `{` was a selector such as `a:hover`.
  for (const m of text.matchAll(/(?<![\w-])(?:--)?[A-Za-z][\w-]*\s*:(?!:)([^;{}]*)(?=[;}])/g)) {
    const start = m.index + m[0].length - m[1].length;
    const value = m[1].replace(/"[^"]*"|'[^']*'|url\([^)]*\)/g, (q) => " ".repeat(q.length));
    for (const c of value.matchAll(CSS_NAMED_COLOR)) {
      hits.push({ line: text.slice(0, start + c.index).split("\n").length, name: c[0] });
    }
  }
  return hits;
}

// CSS lines whose literal is not a theme colour, by trimmed text. Keep this list shrink-only and give each a reason.
const CSS_ALLOWED_LINES = new Map([
  // Mask stops: a mask reads only alpha, so opaque black means "fully shown", not a colour on screen.
  ["#000 0.875rem,", "mask stop"],
  ["#000 calc(100% - 0.875rem),", "mask stop"],
  // The card hairline is deliberately a fixed ink alpha per shell so it weighs the same over any scheme and over glass.
  ["--hairline: rgb(9 9 11 / 0.07);", "shell hairline ink"],
  ["--hairline: rgb(255 255 255 / 0.09);", "shell hairline ink"],
]);

// Keep this migration allow-list shrink-only.
// Contract examples and fixed brand gradients are theme-independent exceptions.
const GRANDFATHERED_FILES = new Set([
]);

// Palette data and color derivation are the sources behind semantic tokens.
const COLOR_SOURCE_FILES = new Set([
  "src/ui/renderer/theme/schemes/catalog.ts",
  "src/ui/renderer/theme/resolve-theme.ts",
]);

// Include directional border utilities in alpha checks.
const ALPHA_PREFIX =
  "(?:bg|text|border|border-[trbl]|ring|ring-offset|fill|stroke|shadow|" +
  "outline|divide|placeholder|decoration|accent|caret|from|to|via)";

// Named colors exclude layout fractions such as w-1/3.
const ALPHA_COLOR =
  "(?:background|foreground|card|card-foreground|popover|popover-foreground|" +
  "primary|primary-foreground|secondary|secondary-foreground|muted|" +
  "muted-foreground|accent|accent-foreground|destructive|" +
  "destructive-foreground|warning|warning-foreground|success|" +
  "success-foreground|info|info-foreground|emphasis|" +
  "border|input|ring|ui-line|action-view|action-branch|action-compact|" +
  "message-user|message-user-foreground|current|white|black)";

const RAW_ALPHA = new RegExp(`\\b${ALPHA_PREFIX}-${ALPHA_COLOR}\\/([0-9]+)\\b`, "g");

// Add a semantic opacity token before extending the exception list.
const GRANDFATHERED_ALPHAS = new Set(["25", "35"]);

const colorViolations = [];
const alphaViolations = [];

function toPosix(p) {
  return sep === "/" ? p : p.split(sep).join("/");
}

function scan(dir) {
  const files = walkSourceFiles(dir, {
    skipDirs: new Set(["__tests__", "node_modules"]),
    extensions: [".ts", ".tsx"],
  });
  for (const p of files) {
    const rel = toPosix(relative(ROOT, p));
    const checkColors = !GRANDFATHERED_FILES.has(rel) && !COLOR_SOURCE_FILES.has(rel);
    const lines = readFileSync(p, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (checkColors) {
        for (const [label, re] of PATTERNS) {
          for (const m of line.matchAll(re)) colorViolations.push(`${rel}:${i + 1}  [${label}] ${m[0]}`);
        }
      }
      for (const m of line.matchAll(RAW_ALPHA)) {
        if (!GRANDFATHERED_ALPHAS.has(m[1])) alphaViolations.push(`${rel}:${i + 1}  [raw-alpha] ${m[0]}`);
      }
    });
  }
}

/** Blank comments in place so line numbers still match the file. */
function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
}

function scanCss(dir) {
  const files = walkSourceFiles(dir, {
    skipDirs: new Set(["__tests__", "node_modules"]),
    extensions: [".css"],
  });
  if (files.length === 0) throw new Error(`no stylesheets under ${toPosix(relative(ROOT, dir)) || "."}`);
  for (const p of files) {
    const rel = toPosix(relative(ROOT, p));
    const text = stripCssComments(readFileSync(p, "utf8"));
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (CSS_ALLOWED_LINES.has(line.trim())) return;
      for (const [label, re] of CSS_PATTERNS) {
        for (const m of line.matchAll(re)) colorViolations.push(`${rel}:${i + 1}  [${label}] ${m[0]}`);
      }
    });
    for (const { line, name } of namedColorsIn(text)) {
      if (!CSS_ALLOWED_LINES.has(lines[line - 1].trim())) colorViolations.push(`${rel}:${line}  [css-named-color] ${name}`);
    }
  }
}

// Both scans fail closed: a missing src/ui or src means the gate saw nothing, not that the tree is clean.
try {
  scan(SRC_DIR);
} catch (e) {
  console.error(`[color-token-check] FAIL — cannot scan renderer sources: ${e.message}`);
  process.exit(1);
}

try {
  scanCss(CSS_DIR);
} catch (e) {
  console.error(`[color-token-check] FAIL — cannot scan stylesheets: ${e.message}`);
  process.exit(1);
}

if (colorViolations.length > 0) {
  console.error(
    "[color-token-check] FAIL — raw color literals found.\n" +
      "Use theme tokens, e.g. hsl(var(--primary)) / var(--gradient-brand). " +
      "See the scheme derivation in src/ui/renderer/theme/resolve-theme.ts.\n",
  );
  for (const v of colorViolations) console.error(`  ${v}`);
}
if (alphaViolations.length > 0) {
  console.error(
    "[color-token-check] FAIL — raw numeric alpha modifiers found.\n" +
      "Use named opacity tokens, e.g. bg-warning/(--opacity-soft). " +
      "See the --opacity-* scale in src/styles.css.\n",
  );
  for (const v of alphaViolations) console.error(`  ${v}`);
}
if (colorViolations.length > 0 || alphaViolations.length > 0) process.exit(1);
console.log("[color-token-check] OK");
