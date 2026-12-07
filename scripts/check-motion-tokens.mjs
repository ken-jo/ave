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
/** A list staggers at most this many steps (Motion: stagger). */
const MAX_STAGGER_STEPS = 4;

/** Properties a transition may name: they composite, or they are paint-only and cheap. */
const TRANSITION_PROPERTIES = new Set([
  "opacity", "transform", "translate", "scale", "rotate", "background-color", "color", "border-color", "box-shadow",
  "fill", "stroke", "stroke-dashoffset", "--plate-top", "--plate-bottom",
]);
/**
 * Layout-property transitions the motion rules name as exceptions: the shared expand/collapse rule. Keyed
 * `file|selector|property`; adding a row is a design decision, not a fix for a failing gate.
 */
const LAYOUT_TRANSITION_EXCEPTIONS = new Set([
  "src/styles.css|.ave-anim-expand|max-height",
  // The composer field grows with its text (Motion row 13).
  "src/styles.css|.ave-composer-grow|height",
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

function classViolations(line) {
  const found = [];
  for (const m of line.matchAll(new RegExp(`${LEFT}duration-(\\d+|\\[[^\\]\\s]*\\]|\\([^)\\s]*\\))${RIGHT}`, "g"))) {
    const arg = m[1];
    if (arg.startsWith("(") && DURATION_STEP.test(arg.slice(1, -1))) continue;
    found.push(m[0]);
  }
  for (const m of line.matchAll(new RegExp(`${LEFT}delay-(\\d+|\\[[^\\]\\s]*\\]|\\([^)\\s]*\\))${RIGHT}`, "g"))) {
    const arg = m[1];
    const steps = /^\[calc\(var\(--motion-stagger\)\*([0-9.]+)\)\]$/.exec(arg);
    if (arg === "(--motion-stagger)" || (steps && Number(steps[1]) <= MAX_STAGGER_STEPS)) continue;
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
  for (const m of line.matchAll(new RegExp(`${LEFT}transition-\\([^)\\s]*\\)${RIGHT}`, "g"))) found.push(`${m[0]} (a property list must be named)`);
  for (const m of line.matchAll(new RegExp(`${LEFT}animate-(?:bounce|ping|\\[[^\\]\\s]*\\]|\\([^)\\s]*\\))${RIGHT}`, "g"))) {
    found.push(`${m[0]} (loops are the working-now set: animate-spin, animate-pulse, .ave-working-pulse)`);
  }
  for (const m of line.matchAll(DEAD_VOCABULARY)) found.push(m[0]);
  return found;
}

/** The transition properties a class list names, from its `transition-*` utilities. */
function classTransitionProperties(tokens) {
  const named = new Set();
  for (const token of tokens) {
    const bare = token.replace(VARIANT_PREFIX, "");
    if (bare === "transition" || bare === "transition-all") named.add("all");
    else if (bare === "transition-colors") for (const p of ["color", "background-color", "border-color"]) named.add(p);
    else if (bare === "transition-opacity") named.add("opacity");
    else if (bare === "transition-shadow") named.add("box-shadow");
    else if (bare === "transition-transform") named.add("transform");
    else {
      const list = /^transition-\[([^\]\s]*)\]$/.exec(bare);
      if (list) for (const p of list[1].split(",")) named.add(p);
    }
  }
  return named;
}

const TRANSFORM_PROPERTY = /^(?:transform|translate|scale|rotate)$/;

/**
 * Per class list: the spring moves transforms only, and a focus ring (`focus-visible:ring`, a box-shadow) appears at once,
 * so the list that carries one must not transition box-shadow.
 */
function classListViolations(text) {
  const found = [];
  for (const m of text.matchAll(STRING_LITERAL)) {
    const line = text.slice(0, m.index).split("\n").length;
    const tokens = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, " ").split(/\s+/).filter(Boolean);
    const named = classTransitionProperties(tokens);
    if (named.size === 0) continue;
    if (tokens.some((t) => t.replace(VARIANT_PREFIX, "") === "ease-spring")) {
      const off = [...named].filter((p) => !TRANSFORM_PROPERTY.test(p));
      if (off.length > 0) found.push({ line, hit: `ease-spring on ${off.join(", ")}` });
    }
    if (tokens.some((t) => /(?:^|:)focus-visible:ring(?:-|$)/.test(t)) && (named.has("box-shadow") || named.has("all"))) {
      found.push({ line, hit: "box-shadow transition beside focus-visible:ring (the ring must appear at once)" });
    }
  }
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

const TIME_LITERAL = /(?<![A-Za-z0-9_.-])\d+(?:\.\d+)?m?s(?![A-Za-z0-9_-])/;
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

function transitionPropertyAllowed(property, rel, selector) {
  if (property.startsWith("var(") || property === "none" || TRANSITION_PROPERTIES.has(property)) return true;
  return [...LAYOUT_TRANSITION_EXCEPTIONS].some((key) => {
    const [file, owner, named] = key.split("|");
    return file === rel && named === property && selector.includes(owner);
  });
}

/** The properties a rule block transitions: its `transition-property`, else the leading names of its `transition`. */
function blockTransitionProperties(decl, declarations) {
  const sameBlock = declarations.filter((d) => d.stack.join("\u0000") === decl.stack.join("\u0000"));
  const longhand = sameBlock.find((d) => d.property === "transition-property");
  if (longhand) return longhand.value.split(",").map((p) => p.trim());
  const shorthand = sameBlock.find((d) => d.property === "transition");
  return shorthand ? shorthand.value.split(/,(?![^(]*\))/).map((item) => item.trim().split(/\s+/)[0]) : ["all"];
}

const TIMED_PROPERTY = /^(?:transition|transition-property|transition-duration|transition-delay|transition-timing-function|animation|animation-duration|animation-delay|animation-timing-function|--animate-[-\w]+)$/;

function cssViolations(text, rel, at) {
  const found = [];
  const keyframes = keyframeProperties(text);
  const declarations = cssDeclarations(text);
  for (const decl of declarations) {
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
        if (SPRING.test(item) && property && !TRANSFORM_PROPERTY.test(property)) found.push(`${where}  spring on ${property}`);
        if (property && !transitionPropertyAllowed(property, rel, selector)) found.push(`${where}  transition names ${property}`);
      }
    }
    if (decl.property === "transition-property") {
      for (const item of value.split(",")) {
        const property = item.trim();
        if (!transitionPropertyAllowed(property, rel, selector)) found.push(`${where}  transition-property names ${property}`);
      }
    }
    if (decl.property === "transition-timing-function" && SPRING.test(value)) {
      // Longhand lists pair by position, the shorter one repeating.
      const named = blockTransitionProperties(decl, declarations);
      const curves = value.split(/,(?![^(]*\))/).map((c) => c.trim());
      const off = named.filter((p, i) => SPRING.test(curves[i % curves.length] ?? "") && !TRANSFORM_PROPERTY.test(p));
      if (off.length > 0) found.push(`${where}  spring on ${off.join(", ")}`);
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

const MOTION_STYLE_KEY = "(transition|transitionProperty|transitionDuration|transitionDelay|transitionTimingFunction|animation|animationDuration|animationDelay|animationTimingFunction)";
const MOTION_STYLE_CSS = "(transition(?:-property|-duration|-delay|-timing-function)?|animation(?:-duration|-delay|-timing-function)?)";
const LITERAL_VALUE = String.raw`("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\`(?:[^\`\\]|\\.)*\`)`;
const kebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
/** A value made of motion tokens (or none) is fine whatever builds it. */
const TOKEN_VALUE = /^(?:none|)$|var\(--motion-|MOTION_(?:MS|EASE)\b|timing\(/;

/** A timing written on an element from script: the same rules as a stylesheet declaration. */
function inlineTimingViolations(property, rawValue, rel) {
  const value = rawValue.replace(/\$\{\s*MOTION_EASE\.[A-Za-z]+\s*\}/g, "var(--motion-ease-x)")
    .replace(/\$\{\s*MOTION_MS\.[A-Za-z]+(?:\s*[*/]\s*\d+)?\s*\}m?s/g, "var(--motion-x)");
  return cssViolations(`.inline { ${property}: ${value}; }`, rel, () => 0).map((v) => v.replace(/^\S+\s+/, ""));
}

/** A layout property in a keyframe, camel or kebab: motion is transform and opacity (docs/DESIGN.md, Motion). */
const LAYOUT_KEYFRAME = /^(?:width|height|(?:min|max)-?(?:width|height)|top|left|right|bottom|inset[-\w]*|margin[-\w]*|padding[-\w]*|flex[-\w]*|gap|grid[-\w]*|border-?width|font-?size|line-?height)$/i;
/** Keyframe keys that are timing, not properties. */
const KEYFRAME_META = new Set(["offset", "easing", "composite"]);

/** The property names of an inline keyframe array (`[{ opacity: 0 }, { opacity, transform: \`…\` }]`). */
function keyframeKeys(array) {
  const bare = array.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
  const keys = new Set();
  for (const object of bare.matchAll(/\{([^{}]*)\}/g)) {
    for (const entry of object[1].split(",")) {
      const key = /^\s*["']?([A-Za-z-]+)["']?\s*(?::|$)/.exec(entry)?.[1];
      if (key && !KEYFRAME_META.has(key)) keys.add(key);
    }
  }
  return [...keys];
}

/** The names a file imports from the motion token module. */
function motionTokenImports(text) {
  const names = new Set();
  for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'][^"']*motion-tokens(?:\.js)?["']/g)) {
    for (const part of m[1].split(",")) {
      const local = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop()?.trim();
      if (local) names.add(local);
    }
  }
  return names;
}

/** The top-level arguments of the call whose `(` is at `open`. */
function callArguments(text, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      i = j;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") {
      depth -= 1;
      if (depth === 0) {
        args.push(text.slice(start, i));
        return args.map((a) => a.trim()).filter(Boolean);
      }
    } else if (c === "," && depth === 1) {
      args.push(text.slice(start, i));
      start = i + 1;
    }
  }
  return args;
}

function scriptViolations(text, rel) {
  const found = [];
  const lineAt = (index) => text.slice(0, index).split("\n").length;
  const lines = text.split("\n");
  const animates = /\.animate\(/.test(text);
  lines.forEach((line, i) => {
    if (LITERAL_TIMING_CONST.test(line)) found.push({ line: i + 1, hit: line.trim().split("=")[0].trim().replace(/^(?:export\s+)?(?:const|let)\s+/, "") });
    if (animates) {
      if (/\bduration\s*:\s*\d/.test(line)) found.push({ line: i + 1, hit: "literal duration beside .animate()" });
      if (/\beasing\s*:\s*["'`]/.test(line)) found.push({ line: i + 1, hit: "literal easing beside .animate()" });
    }
  });
  // `.animate(keyframes, options)`: the options come from the motion token module, never from anywhere else; the keyframes
  // are written inline so their properties can be read: no layout property, and the spring on a transform only.
  const tokens = motionTokenImports(text);
  for (const m of text.matchAll(/\.animate\(/g)) {
    const [keyframes, options] = callArguments(text, m.index + m[0].length - 1);
    if (options === undefined) continue;
    const line = lineAt(m.index);
    const head = /^([A-Za-z_$][\w$]*)/.exec(options)?.[1];
    if (!head || !tokens.has(head)) {
      found.push({ line, hit: `.animate() options not from the motion token module: ${options.split("\n")[0].slice(0, 60)}` });
    }
    if (!keyframes?.startsWith("[")) {
      found.push({ line, hit: `.animate() keyframes not written inline: ${(keyframes ?? "").split("\n")[0].slice(0, 60)}` });
      continue;
    }
    const properties = keyframeKeys(keyframes);
    for (const property of properties) {
      if (LAYOUT_KEYFRAME.test(property)) found.push({ line, hit: `.animate() keyframes move ${property}` });
    }
    if (/^[A-Za-z_$][\w$]*\(\s*[^,]*,\s*["'`]spring["'`]/.test(options)) {
      const off = properties.filter((property) => !TRANSFORM_PROPERTY.test(property));
      if (off.length > 0) found.push({ line, hit: `.animate() spring on ${off.join(", ")}` });
    }
  }
  // Inline style objects in a style prop (`style={{ transition: … }}`, `style: { … }`), multi-line included. The object's
  // own commas split it into "arguments", so the whole body is every one of them.
  for (const m of text.matchAll(/\bstyle\s*[=:]\s*\{\{?/g)) {
    const body = callArguments(text, m.index + m[0].lastIndexOf("{")).join(",\n");
    for (const entry of body.matchAll(new RegExp(`\\b${MOTION_STYLE_KEY}\\s*:\\s*(${LITERAL_VALUE}|[^,}]+)`, "g"))) {
      const value = entry[2].trim();
      const at = lineAt(text.indexOf(entry[0], m.index));
      const literal = /^["'`]/.test(value);
      if (!literal) {
        if (!TOKEN_VALUE.test(value)) found.push({ line: at, hit: `style ${entry[1]} not from the motion tokens: ${value.slice(0, 60)}` });
        continue;
      }
      for (const v of inlineTimingViolations(kebab(entry[1]), value.slice(1, -1), rel)) found.push({ line: at, hit: `style ${v}` });
    }
  }
  // `el.style.transition = …` and `style.setProperty("transition", …)`.
  const assignments = [
    ...[...text.matchAll(new RegExp(`\\.style\\.${MOTION_STYLE_KEY}\\s*=(?!=)\\s*([^;\\n]+)`, "g"))].map((m) => ({ m, property: kebab(m[1]), value: m[2] })),
    ...[...text.matchAll(new RegExp(`\\.setProperty\\(\\s*["']${MOTION_STYLE_CSS}["']\\s*,\\s*([^)\\n]+)\\)`, "g"))].map((m) => ({ m, property: m[1], value: m[2] })),
  ];
  for (const { m, property, value: rawValue } of assignments) {
    const value = rawValue.trim();
    const at = lineAt(m.index);
    if (/^["'`]/.test(value)) {
      for (const v of inlineTimingViolations(property, value.slice(1, -1), rel)) found.push({ line: at, hit: `style ${v}` });
    } else if (!TOKEN_VALUE.test(value)) found.push({ line: at, hit: `style ${property} not from the motion tokens: ${value.slice(0, 60)}` });
  }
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
        for (const hit of classViolations(apply[1])) violations.push(`${rel}:${i + 1}  ${hit}`);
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
      for (const hit of classViolations(line)) violations.push(`${at}  ${hit}`);
      for (const token of bareTransitions(line)) violations.push(`${at}  ${token}`);
    });
    for (const { line, hit } of classListViolations(text)) violations.push(`${rel}:${line}  ${hit}`);
    for (const { line, hit } of scriptViolations(text, rel)) violations.push(`${rel}:${line}  ${hit}`);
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
