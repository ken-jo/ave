#!/usr/bin/env node
// Keep each depth and signal token to the roles docs/DESIGN.md gives it. Concave (sink, sink-soft) is only for what
// holds a value or a turn, convex (raise, primary) only for the pressable, the selected and the one decision, the
// signal only for the item that needs you, and the main-panel and window grounds only for those surfaces. A static scan
// cannot know an element's role, so each token is allowed in a short list of files, each tied to a role row in
// DESIGN.md's depth table; adding a file needs that row. Every spelling is a use: the shadow utilities, the colour
// utilities (bg-, text-, border-, ring-, fill-, stroke-, from-/via-/to- …) and `--x` in any form, in TSX, JS, HTML and
// CSS (modules included). `plane` and `hairline` are free. The depth ink and alphas are only read by the recipes in
// the token source. A name built at run time (`--depth-${k}`, `"--depth-" + k`, `"bg-" + "signal"`) is refused,
// because no scan can see what it becomes. A depth or signal token inside a raw box-shadow (a declaration, an inline
// or quoted `boxShadow`, an arbitrary `[box-shadow:…]` class or `setProperty("box-shadow", …)`) is refused everywhere:
// it would replace the focus ring that Tailwind's shadow utilities compose with.
// It fails closed on a missing scan root, DESIGN.md, role row or mapped file, and on a scan that reads no file.
import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { walkSourceFiles } from "./lib/source-walk.mjs";

const UI = "src/components/ui";
const RENDERER = "src/ui/renderer/components";
// token → file → role. Shrink-only in spirit: each role must have a row in DESIGN.md's depth table.
const ROLE_MAP = {
  sink: {
    [`${UI}/input.tsx`]: "input",
    [`${UI}/textarea.tsx`]: "input",
    [`${UI}/native-select.tsx`]: "input",
    [`${UI}/select.tsx`]: "input",
    [`${UI}/switch.tsx`]: "value-track",
    [`${UI}/slider.tsx`]: "value-track",
    [`${RENDERER}/chat-surface.ts`]: "composer",
    [`${UI}/button.tsx`]: "pressed",
  },
  "sink-soft": {
    [`${RENDERER}/WorkBoardPanel.tsx`]: "board-column",
    [`${RENDERER}/work-approvals/WorkApprovalStack.tsx`]: "pending-slot",
  },
  raise: {
    [`${UI}/button.tsx`]: "pressable",
    [`${UI}/switch.tsx`]: "pressable",
    [`${RENDERER}/sidebar/Rail.tsx`]: "selected",
    [`${RENDERER}/sidebar/SurfaceRow.tsx`]: "selected",
    [`${RENDERER}/sidebar/ProjectTree.tsx`]: "selected",
    [`${RENDERER}/Sidebar.tsx`]: "selected",
  },
  primary: {
    [`${UI}/button.tsx`]: "pressable",
  },
  "signal-halo": {
    [`${RENDERER}/chat-surface.ts`]: "decision",
    [`${RENDERER}/WorkBoardPanel.tsx`]: "decision",
    [`${RENDERER}/PaneFrame.tsx`]: "decision",
  },
  // The signal colours and the dot ring: the dot, badge, pill and text of an item that needs you.
  signal: {
    [`${RENDERER}/chat-surface.ts`]: "needs-you",
    [`${RENDERER}/WorkBoardPanel.tsx`]: "needs-you",
    [`${RENDERER}/PaneFrame.tsx`]: "needs-you",
  },
  // Grounds with no surface yet: any use fails until its file is added with its row.
  "surface-main": {},
  "frost-edge": {},
  canvas: {},
};
// The one file whose sink is only the momentary press: every reference must sit in an `active:` class.
const PRESS_ONLY = { file: `${UI}/button.tsx`, token: "sink" };
// The token source: its custom-property definitions and @theme aliases are not uses.
const TOKEN_SOURCE = "src/styles.css";

// Every gated name and the ROLE_MAP key it belongs to; `ink` has no key and is read only by the token source.
const NAMES = {
  "depth-sink-soft": "sink-soft", "depth-sink": "sink", "depth-raise": "raise", "depth-primary": "primary",
  "depth-frost-edge": "frost-edge", "signal-halo": "signal-halo", "signal-dot-ring": "signal",
  "sink-soft": "sink-soft", sink: "sink", "raise-top": "raise", "raise-bottom": "raise",
  "surface-main": "surface-main", canvas: "canvas",
  "glass-signal-foreground": "signal", "glass-signal-fill": "signal", "glass-signal": "signal",
  "signal-foreground": "signal", "signal-fill": "signal", "signal-wash": "signal", signal: "signal",
  "shadow-ink": "ink", "depth-lip": "ink", "depth-edge-ink": "ink",
};
const NAME_ALTERNATION = `${Object.keys(NAMES).sort((a, b) => b.length - a.length).join("|")}|depth-a-[a-z-]+`;
const COLOUR_NAMES = Object.keys(NAMES).filter((name) => !/^depth-|^shadow-ink$|^signal-halo$|^signal-dot-ring$/.test(name));
const SHADOW_NAMES = Object.keys(NAMES).filter((name) => /^depth-(?:sink|raise|primary|frost)|^signal-halo$|^signal-dot-ring$/.test(name));
const longestFirst = (names) => [...names].sort((a, b) => b.length - a.length).join("|");
const UTILITY = "bg|from|via|to|text|border|border-[xytrblse]|ring|ring-offset|outline|divide|fill|stroke|decoration|caret|accent|placeholder";
// `--sink`/`--depth-sink` in a stylesheet; `var(--x)`, `hsl(var(--x))` and `shadow-(--x)` in any file (a bare `"--signal"`
// in code is a command-line flag, not a token); the registered `shadow-depth-sink`; colour utilities such as `bg-sink`,
// `from-raise-top`, `text-signal-foreground`.
const NAME_TAIL = "(?![A-Za-z0-9_-])";
const VAR_IN_STYLESHEET = new RegExp(`(?<![A-Za-z0-9_-])--(${NAME_ALTERNATION})${NAME_TAIL}`, "g");
const VAR_IN_CODE = new RegExp(`(?<=\\()--(${NAME_ALTERNATION})${NAME_TAIL}`, "g");
const UTILITIES = new RegExp(`(?<![A-Za-z0-9_-])(?:shadow-(${longestFirst(SHADOW_NAMES)})|(?:${UTILITY})-(${longestFirst(COLOUR_NAMES)}))${NAME_TAIL}`, "g");
function* references(line, css) {
  for (const m of line.matchAll(css ? VAR_IN_STYLESHEET : VAR_IN_CODE)) yield { text: m[0], name: m[1], index: m.index };
  for (const m of line.matchAll(UTILITIES)) yield { text: m[0], name: m[1] ?? m[2], index: m.index };
}
const keyOf = (name) => NAMES[name] ?? (name.startsWith("depth-a-") ? "ink" : undefined);
// A raw box-shadow in any spelling: a declaration, `boxShadow:` (quoted or not), `[box-shadow:…]`, `setProperty("box-shadow", …)`.
const RAW_SHADOW = /(?:^|[;{\s"'`(\[])["'`]?(?:box-shadow|boxShadow)["'`]?\s*[:,]\s*([^;}\n]*)/g;
const DEPTH_IN_VALUE = /--depth-|shadow-depth-|--signal|--shadow-ink/;
// A depth or signal name assembled at run time.
const DYNAMIC = [
  /(?:--|shadow-)depth-?\$\{/,
  /-signal-?\$\{/,
  /(?:--|shadow-)depth-?["'`]\s*\+/,
  /-signal-?["'`]\s*\+/,
  /\+\s*["'`](?:-{0,2}depth-|-?signal\b)/,
  /(?:--|\b(?:bg|text|border|ring|fill|stroke|from|via|to|shadow)-)["'`]\s*\+\s*["'`]?(?:depth|signal|sink|canvas|raise|surface-main)/,
];
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".html"];

function parseArgs(argv) {
  const flag = argv.indexOf("--root");
  if (flag === -1) return { root: process.cwd() };
  const value = argv[flag + 1];
  if (value === undefined || value.startsWith("--")) {
    console.error("[depth-role-check] FAIL — `--root` needs a directory, e.g. `--root /path/to/checkout`.");
    process.exit(1);
  }
  return { root: value };
}

const toPosix = (p) => (sep === "/" ? p : p.split(sep).join("/"));
const stripCssComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));

// The role rows of DESIGN.md's depth table: role → tokens named in its token cell.
function designRoles(root) {
  const path = join(root, "docs/DESIGN.md");
  if (!existsSync(path)) return { error: "docs/DESIGN.md is missing" };
  const text = readFileSync(path, "utf8");
  const start = text.indexOf("<!-- depth-roles:start -->");
  const end = text.indexOf("<!-- depth-roles:end -->");
  if (start === -1 || end < start) return { error: "docs/DESIGN.md has no depth-roles table" };
  const roles = new Map();
  for (const line of text.slice(start, end).split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    const role = /^`([a-z-]+)`$/.exec(cells[1] ?? "")?.[1];
    if (!role) continue;
    roles.set(role, new Set([...(cells[3] ?? "").matchAll(/`([a-z-]+)`/g)].map((m) => m[1])));
  }
  return { roles };
}

// The class token around a match: split at whitespace, quotes and punctuation outside brackets, so
// `active:shadow-(--depth-sink)` and `shadow-[var(--depth-plane),var(--signal-halo)]` stay one token each.
function classTokenAt(line, index) {
  let start = 0;
  let depth = 0;
  for (let i = 0; i <= line.length; i += 1) {
    const ch = line[i] ?? " ";
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[\s"'`{},;]/.test(ch)) {
      if (index >= start && index < i) return line.slice(start, i);
      start = i + 1;
    }
  }
  return "";
}

const { root } = parseArgs(process.argv.slice(2));
const violations = [];
const design = designRoles(root);
if (design.error) {
  console.error(`[depth-role-check] FAIL — ${design.error}; every allowed file names a role row there.`);
  process.exit(1);
}
for (const [token, files] of Object.entries(ROLE_MAP)) {
  for (const [file, role] of Object.entries(files)) {
    if (!design.roles.get(role)?.has(token)) violations.push(`docs/DESIGN.md  no depth-roles row \`${role}\` for \`${token}\` (allowed in ${file})`);
    // An allowed file that does not exist pre-authorises whoever creates it; drop the entry until the file lands.
    if (!existsSync(join(root, file))) violations.push(`${file}  is allowed \`${token}\` (${role}) but does not exist; drop it from ROLE_MAP`);
  }
}

let files;
try {
  files = walkSourceFiles(join(root, "src"), {
    skipDirs: new Set(["__tests__", "node_modules"]),
    extensions: EXTENSIONS,
    accept: (p) => !TEST_FILE.test(p),
  });
} catch (error) {
  console.error(`[depth-role-check] FAIL — cannot scan src: ${error.message}`);
  process.exit(1);
}
if (files.length === 0) {
  console.error("[depth-role-check] FAIL — scanned no source file under src; a clean result needs something to read.");
  process.exit(1);
}

// In the token source, a custom-property declaration (to its closing `;`, across lines) defines or aliases a token;
// it is not a use. Blank those declarations out, keeping line numbers, and scan the rest.
function blankDeclarations(text) {
  return text.replace(/(^|[;{\s])(--[A-Za-z0-9-]+\s*:[^;{}]*;)/g, (_m, lead, declaration) => lead + declaration.replace(/[^\n]/g, " "));
}
const pressVariant = (classToken) => classToken.split(":").slice(0, -1).includes("active");

for (const p of files) {
  const rel = toPosix(relative(root, p));
  const css = p.endsWith(".css");
  const raw = readFileSync(p, "utf8");
  const uncommented = css ? stripCssComments(raw) : raw;
  const text = rel === TOKEN_SOURCE ? blankDeclarations(uncommented) : uncommented;
  text.split("\n").forEach((line, i) => {
    const at = `${rel}:${i + 1}`;
    for (const m of line.matchAll(RAW_SHADOW)) {
      if (DEPTH_IN_VALUE.test(m[1])) violations.push(`${at}  raw box-shadow with a depth or signal token (use a shadow-(--depth-*) utility so the focus ring composes)`);
    }
    for (const pattern of DYNAMIC) {
      if (pattern.test(line)) violations.push(`${at}  a depth or signal name built at run time; write the whole name so the role check can see it`);
    }
    for (const m of references(line, css)) {
      const token = keyOf(m.name);
      if (token === "ink") {
        violations.push(`${at}  ${m.text} is the depth ink; only the recipes in ${TOKEN_SOURCE} draw with it — use a depth token`);
        continue;
      }
      const role = ROLE_MAP[token]?.[rel];
      if (!role) {
        const roles = [...new Set(Object.values(ROLE_MAP[token] ?? {}))];
        violations.push(`${at}  ${m.text} outside its roles (${roles.length ? roles.join(", ") : "no file has this role yet"})`);
        continue;
      }
      if (rel === PRESS_ONLY.file && token === PRESS_ONLY.token && !pressVariant(classTokenAt(line, m.index))) {
        violations.push(`${at}  ${m.text} in ${rel} is only the momentary press: use it under \`active:\``);
      }
    }
  });
}

if (violations.length > 0) {
  console.error(
    "[depth-role-check] FAIL — a depth or signal token is used outside its role.\n" +
      "Concave (sink, sink-soft): inputs, the composer, value and run tracks, board columns, pending slots, the :active press. " +
      "Convex (raise, primary): the pressable, the selected, the one decision. Cards are plane; everything else is flat. " +
      "See Depth in docs/DESIGN.md.\n",
  );
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(`[depth-role-check] OK files=${files.length}`);
