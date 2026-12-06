#!/usr/bin/env node
// Keep every timing on the motion tokens (docs/DESIGN.md, Motion). A duration, delay or curve written as a literal drifts
// from the scale, escapes the reduced-motion collapse (which pins the tokens, not the literals), and is how a second motion
// language starts. The scan covers renderer and main sources (not tests), the stylesheets, and `<style>` blocks that
// sources serve as HTML (the boot splash). A missing scan root fails closed rather than reporting a clean tree.
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { walkSourceFiles } from "./lib/source-walk.mjs";

const SCAN_DIRS = ["src"];
const TEST_FILE = /\.(?:test|spec)\.tsx?$/;

// Left boundary: not part of a longer name or a CSS variable (`--ave-motion-ease-in-out`), so variant and important
// prefixes (`hover:duration-…`, `!ease-…`) still match. Right boundary: the end of the class.
const LEFT = String.raw`(?<![A-Za-z0-9_\-[(/.$])`;
const RIGHT = String.raw`(?![A-Za-z0-9_\-[(/])`;
const DURATION_STEP = /^--motion-(?:instant|fast|base|slow)$/;

/** Properties a transition may name: they composite, or they are paint-only and cheap. */
const TRANSITION_PROPERTIES = new Set([
  "opacity", "transform", "translate", "scale", "rotate", "background-color", "color", "border-color", "box-shadow",
  "fill", "stroke", "--plate-top", "--plate-bottom",
]);
/**
 * Layout-property transitions the motion rules name as exceptions: the shared expand/collapse rule. Keyed
 * `file|selector|property`; adding a row is a design decision, not a fix for a failing gate.
 */
const LAYOUT_TRANSITION_EXCEPTIONS = new Set([
  "src/styles.css|.ave-anim-expand|max-height",
]);

/** Loops whose literal timing stands (each is a "working now" indicator with its own reduced-motion stop). */
const LITERAL_LOOP_SELECTORS = [".browser-loading-line"];

const DEAD_VOCABULARY = new RegExp(
  `${LEFT}(?:animate-in|animate-out|fade-in-\\d+|fade-out-\\d+|zoom-in-\\d+|zoom-out-\\d+|slide-in-from-[a-z]+(?:-\\S+)?|slide-out-to-[a-z]+(?:-\\S+)?)${RIGHT}`,
  "g",
);

const STRING_LITERAL = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`/g;
const VARIANT_PREFIX = /^(?:(?:[a-z0-9-]+|\[[^\]]*\]|[a-z0-9-]+-\[[^\]]*\]|[a-z0-9-]+-\([^)]*\))(?:\/[a-z0-9-]+)?:)*!?/;

function parseArgs(argv) {
  const flag = argv.indexOf("--root");
  if (flag === -1) return { root: process.cwd() };
  const value = argv[flag + 1];
  if (value === undefined || value.startsWith("--")) {
    console.error("[motion-token-check] FAIL — `--root` needs a directory, e.g. `--root /path/to/checkout`.");
    process.exit(1);
  }
  return { root: value };
}

function toPosix(p) {
  return sep === "/" ? p : p.split(sep).join("/");
}

function blank(text) {
  return text.replace(/[^\n]/g, " ");
}

/** TS/JS comments become blanks so prose about motion is not read as classes; line numbers stay put. */
function stripScriptComments(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && next === "/") {
      const end = text.indexOf("\n", i);
      const stop = end === -1 ? text.length : end;
      out += blank(text.slice(i, stop));
      i = stop;
    } else if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += blank(text.slice(i, stop));
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => blank(m));
}

// ── Class strings ─────────────────────────────────────────────────────────────────────────────────────────────────────

function classViolations(line, rel) {
  const found = [];
  for (const m of line.matchAll(new RegExp(`${LEFT}duration-(\\d+|\\[[^\\]\\s]*\\]|\\([^)\\s]*\\))${RIGHT}`, "g"))) {
    const arg = m[1];
    if (arg.startsWith("(") && DURATION_STEP.test(arg.slice(1, -1))) continue;
    found.push(m[0]);
  }
  for (const m of line.matchAll(new RegExp(`${LEFT}delay-(\\d+|\\[[^\\]\\s]*\\]|\\([^)\\s]*\\))${RIGHT}`, "g"))) {
    const arg = m[1];
    if (arg === "(--motion-stagger)" || (arg.startsWith("[") && /^\[calc\(var\(--motion-stagger\)\*[0-9.]+\)\]$/.test(arg))) continue;
    found.push(m[0]);
  }
  for (const m of line.matchAll(new RegExp(`${LEFT}ease-(?:in|out|in-out|linear|\\[[^\\]\\s]*\\]|\\([^)\\s]*\\))${RIGHT}`, "g"))) {
    found.push(m[0]);
  }
  for (const m of line.matchAll(new RegExp(`${LEFT}transition-all${RIGHT}`, "g"))) found.push(m[0]);
  for (const m of line.matchAll(new RegExp(`${LEFT}transition-\\[([^\\]\\s]*)\\]`, "g"))) {
    for (const property of m[1].split(",")) {
      if (TRANSITION_PROPERTIES.has(property)) continue;
      found.push(`${m[0]} (${property})`);
    }
  }
  for (const m of line.matchAll(DEAD_VOCABULARY)) found.push(m[0]);
  return found;
}

/**
 * Bare `transition` is Tailwind's broad property list, but also an ordinary word, so it counts only where it can be a
 * class: in a string that reads as a class list (every token class-shaped, one of them with a `-` or `:`), or with an
 * important prefix. A lone `a:b:transition` is an identifier (an IPC channel), not a variant.
 */
function bareTransitions(line) {
  const hits = [];
  for (const m of line.matchAll(STRING_LITERAL)) {
    const tokens = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, " ").split(/\s+/).filter(Boolean);
    const classList = tokens.length > 1 && tokens.every((t) => /^[!a-z0-9\-:[\]()/.%&_>*=,#]+$/.test(t)) && tokens.some((t) => /[-:]/.test(t));
    for (const token of tokens) {
      const bare = token.replace(VARIANT_PREFIX, "");
      if (bare !== "transition") continue;
      if (classList || token.startsWith("!")) hits.push(token);
    }
  }
  return hits;
}

// ── CSS ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

const TIME_LITERAL = /(?<![A-Za-z0-9_.\-])\d+(?:\.\d+)?m?s(?![A-Za-z0-9_-])/;
const KEYWORD_CURVE = /(?<![A-Za-z0-9_-])(?:ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end)(?![A-Za-z0-9_-])|cubic-bezier\(|steps\(|linear\(/;
const SPRING = /var\(--motion-ease-spring\)/;
const PAINT_PROPERTY = /^(?:opacity|color|background(?:-color)?|box-shadow|all|border-color|fill|stroke)$/;

/** Walk a stylesheet into declarations with their selector chain, skipping `@keyframes` bodies. */
function cssDeclarations(text) {
  const out = [];
  const stack = [];
  let start = 0;
  let line = 1;
  let startLine = 1;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "{") {
      const prelude = text.slice(start, i).trim();
      stack.push(prelude);
      start = i + 1;
      startLine = line;
    } else if (c === "}") {
      const chunk = text.slice(start, i);
      if (chunk.trim()) out.push({ stack: [...stack], text: chunk, line: startLine + (chunk.match(/^\s*/)[0].split("\n").length - 1) });
      stack.pop();
      start = i + 1;
      startLine = line;
    } else if (c === ";") {
      out.push({ stack: [...stack], text: text.slice(start, i), line: startLine + (text.slice(start, i).match(/^\s*/)[0].split("\n").length - 1) });
      start = i + 1;
      startLine = line;
    }
    if (c === "\n") line += 1;
  }
  return out
    .filter((d) => !d.stack.some((p) => /^@(?:-webkit-)?keyframes\b/.test(p)))
    .map((d) => {
      const m = /^\s*([-\w]+)\s*:\s*([\s\S]*)$/.exec(d.text);
      return m ? { ...d, property: m[1], value: m[2].replace(/!important\s*$/, "").trim() } : null;
    })
    .filter(Boolean);
}

function keyframeProperties(text) {
  const map = new Map();
  for (const m of text.matchAll(/@(?:-webkit-)?keyframes\s+([-\w]+)\s*\{/g)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const begin = i;
    while (i < text.length && depth > 0) {
      if (text[i] === "{") depth += 1;
      else if (text[i] === "}") depth -= 1;
      i += 1;
    }
    const body = text.slice(begin, i - 1);
    map.set(m[1], new Set([...body.matchAll(/([-\w]+)\s*:/g)].map((p) => p[1])));
  }
  return map;
}

const TIMED_PROPERTY = /^(?:transition|transition-duration|transition-delay|transition-timing-function|animation|animation-duration|animation-delay|animation-timing-function|--animate-[-\w]+)$/;

function cssViolations(text, rel, at) {
  const found = [];
  const keyframes = keyframeProperties(text);
  for (const decl of cssDeclarations(text)) {
    if (!TIMED_PROPERTY.test(decl.property)) continue;
    const where = `${rel}:${at(decl.line)}`;
    const selector = decl.stack.filter((p) => !p.startsWith("@")).join(" ");
    const literalLoop = LITERAL_LOOP_SELECTORS.some((s) => selector.includes(s)) && /\binfinite\b/.test(decl.value);
    const value = decl.value;
    if (value === "none" || value === "initial" || value === "inherit" || value === "unset") continue;
    if (!literalLoop && TIME_LITERAL.test(value)) found.push(`${where}  ${decl.property}: literal time in "${value}"`);
    if (KEYWORD_CURVE.test(value) && !(literalLoop && !/cubic-bezier\(|steps\(|ease/.test(value))) {
      found.push(`${where}  ${decl.property}: curve outside --motion-ease-* in "${value}"`);
    }
    if (/^transition$/.test(decl.property)) {
      for (const item of value.split(/,(?![^(]*\))/)) {
        const property = item.trim().split(/\s+/)[0];
        if (SPRING.test(item) && PAINT_PROPERTY.test(property)) found.push(`${where}  spring on ${property}`);
        const excepted = [...LAYOUT_TRANSITION_EXCEPTIONS].some((key) => {
          const [file, owner, named] = key.split("|");
          return file === rel && named === property && selector.includes(owner);
        });
        if (property && !property.startsWith("var(") && !TRANSITION_PROPERTIES.has(property) && property !== "none" && !excepted) {
          found.push(`${where}  transition names ${property}`);
        }
      }
    }
    if (/^(?:animation|--animate-[-\w]+)$/.test(decl.property)) {
      for (const item of value.split(/,(?![^(]*\))/)) {
        if (!SPRING.test(item)) continue;
        const name = item.trim().split(/\s+/)[0];
        const props = keyframes.get(name);
        const paint = props ? [...props].filter((p) => PAINT_PROPERTY.test(p)) : [];
        if (paint.length > 0) found.push(`${where}  spring on ${name} (${paint.join(", ")})`);
      }
    }
  }
  return found;
}

/** `<style>` blocks in sources: interpolated token values stand in as token vars. */
function embeddedStyles(text) {
  const blocks = [];
  for (const m of text.matchAll(/<style>([\s\S]*?)<\/style>/g)) {
    const css = m[1]
      .replace(/\$\{\s*MOTION_EASE\.[A-Za-z]+\s*\}/g, "var(--motion-ease-x)")
      .replace(/\$\{\s*MOTION_MS\.[A-Za-z]+(?:\s*[*/]\s*\d+)?\s*\}m?s/g, "var(--motion-x)")
      .replace(/\$\{[^}]*\}/g, (s) => "x".repeat(s.length));
    const offset = text.slice(0, m.index + "<style>".length).split("\n").length - 1;
    blocks.push({ css: stripCssComments(css), offset });
  }
  return blocks;
}

// ── JS ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const LITERAL_TIMING_CONST = /\b[A-Z0-9_]*(?:TRANSITION|ANIMATION|MOTION)[A-Z0-9_]*_MS\s*(?::\s*[^=]+)?=\s*\d/;

function scriptViolations(text) {
  const found = [];
  const lines = text.split("\n");
  const animates = /\.animate\(/.test(text);
  lines.forEach((line, i) => {
    if (LITERAL_TIMING_CONST.test(line)) found.push({ line: i + 1, hit: line.trim().split("=")[0].trim().replace(/^(?:export\s+)?(?:const|let)\s+/, "") });
    if (animates) {
      if (/\bduration\s*:\s*\d/.test(line)) found.push({ line: i + 1, hit: "literal duration beside .animate()" });
      if (/\beasing\s*:\s*["'`]/.test(line)) found.push({ line: i + 1, hit: "literal easing beside .animate()" });
    }
  });
  return found;
}

// ── Scan ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

const { root } = parseArgs(process.argv.slice(2));
const violations = [];
let scanned = 0;

for (const dir of SCAN_DIRS) {
  let files;
  try {
    files = walkSourceFiles(join(root, dir), {
      skipDirs: new Set(["__tests__", "node_modules"]),
      extensions: [".ts", ".tsx", ".css"],
      accept: (p) => !TEST_FILE.test(p),
    });
  } catch (error) {
    console.error(`[motion-token-check] FAIL — cannot scan ${toPosix(dir)}: ${error.message}`);
    process.exit(1);
  }
  for (const p of files) {
    scanned += 1;
    const rel = toPosix(relative(root, p));
    const raw = readFileSync(p, "utf8");
    if (p.endsWith(".css")) {
      const text = stripCssComments(raw);
      for (const v of cssViolations(text, rel, (line) => line)) violations.push(v);
      text.split("\n").forEach((line, i) => {
        const apply = /@apply\s+([^;]*)/.exec(line);
        if (!apply) return;
        for (const hit of classViolations(apply[1], rel)) violations.push(`${rel}:${i + 1}  ${hit}`);
        for (const token of apply[1].split(/\s+/)) if (token.replace(VARIANT_PREFIX, "") === "transition") violations.push(`${rel}:${i + 1}  ${token}`);
      });
      continue;
    }
    const text = stripScriptComments(raw);
    for (const { css, offset } of embeddedStyles(text)) {
      for (const v of cssViolations(css, rel, (line) => line + offset)) violations.push(v);
    }
    text.split("\n").forEach((line, i) => {
      const at = `${rel}:${i + 1}`;
      for (const hit of classViolations(line, rel)) violations.push(`${at}  ${hit}`);
      for (const token of bareTransitions(line)) violations.push(`${at}  ${token}`);
    });
    for (const { line, hit } of scriptViolations(text)) violations.push(`${rel}:${line}  ${hit}`);
  }
}

if (violations.length > 0) {
  console.error(
    "[motion-token-check] FAIL — motion outside the tokens.\n" +
      "Durations: duration-(--motion-instant|fast|base|slow) or var(--motion-*). Curves: ease-standard|enter|exit|spring " +
      "or var(--motion-ease-*). Delays: delay-(--motion-stagger). Transitions name composited or paint-only properties. " +
      "Springs move transforms only. Script animations take their options from timing(). See Motion in docs/DESIGN.md.\n",
  );
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(`[motion-token-check] OK files=${scanned}`);
