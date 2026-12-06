#!/usr/bin/env node
// Keep each depth token to the roles docs/DESIGN.md gives it. Concave (sink, sink-soft) is only for what holds a
// value or a turn, convex (raise, primary) only for the pressable, the selected and the one decision, and the
// signal halo only for the item that needs you. A static scan cannot know an element's role, so each token is
// allowed in a short list of files, each tied to a role row in DESIGN.md's depth table; adding a file needs that row.
// `plane` and `hairline` are free. A depth token inside a raw `box-shadow` declaration (or an inline `boxShadow`)
// is refused everywhere: it would replace the focus ring that Tailwind's shadow utilities compose with.
// A missing scan root or DESIGN.md fails closed rather than reporting a clean tree.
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
    [`${UI}/segmented.tsx`]: "value-track",
    [`${UI}/run-track.tsx`]: "run-track",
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
    [`${UI}/segmented.tsx`]: "selected",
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
};
// The one file whose sink is only the momentary press: every reference must sit in an `active:` class.
const PRESS_ONLY = { file: `${UI}/button.tsx`, token: "sink" };
// The token source: its custom-property definitions and @theme aliases are not uses.
const TOKEN_SOURCE = "src/styles.css";

// `--depth-sink`, `shadow-(--depth-sink)`, `shadow-[var(--depth-sink)]` and the registered `shadow-depth-sink`.
const REFERENCE = /(?<![A-Za-z0-9_])(?:--|shadow-)(depth-(?:sink-soft|sink|raise|primary)|signal-halo)(?![A-Za-z0-9_-])/g;
const RAW_SHADOW = /(?:^|[;{\s])(?:box-shadow|boxShadow)\s*:\s*([^;}\n]*)/g;
const DEPTH_IN_VALUE = /--depth-|shadow-depth-|--signal-halo/;
const TEST_FILE = /\.(?:test|spec)\.tsx?$/;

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
  }
}

let files;
try {
  files = walkSourceFiles(join(root, "src"), {
    skipDirs: new Set(["__tests__", "node_modules"]),
    extensions: [".ts", ".tsx", ".css"],
    accept: (p) => !TEST_FILE.test(p),
  });
} catch (error) {
  console.error(`[depth-role-check] FAIL — cannot scan src: ${error.message}`);
  process.exit(1);
}

for (const p of files) {
  const rel = toPosix(relative(root, p));
  const css = p.endsWith(".css");
  const text = css ? stripCssComments(readFileSync(p, "utf8")) : readFileSync(p, "utf8");
  text.split("\n").forEach((line, i) => {
    const at = `${rel}:${i + 1}`;
    for (const m of line.matchAll(RAW_SHADOW)) {
      if (DEPTH_IN_VALUE.test(m[1])) violations.push(`${at}  raw box-shadow with a depth token (use a shadow-(--depth-*) utility so the focus ring composes)`);
    }
    // In the token source, a custom-property declaration defines or aliases a token; it is not a use.
    if (rel === TOKEN_SOURCE && /^\s*--[A-Za-z0-9-]+\s*:/.test(line)) return;
    for (const m of line.matchAll(REFERENCE)) {
      const token = m[1].replace(/^depth-/, "");
      const role = ROLE_MAP[token]?.[rel];
      if (!role) {
        violations.push(`${at}  ${m[0]} outside its roles (${Object.values(ROLE_MAP[token]).filter((v, j, a) => a.indexOf(v) === j).join(", ")})`);
        continue;
      }
      if (rel === PRESS_ONLY.file && token === PRESS_ONLY.token && !classTokenAt(line, m.index).startsWith("active:")) {
        violations.push(`${at}  ${m[0]} in ${rel} is only the momentary press: use it under \`active:\``);
      }
    }
  });
}

if (violations.length > 0) {
  console.error(
    "[depth-role-check] FAIL — a depth token is used outside its role.\n" +
      "Concave (sink, sink-soft): inputs, the composer, value and run tracks, board columns, pending slots, the :active press. " +
      "Convex (raise, primary): the pressable, the selected, the one decision. Cards are plane; everything else is flat. " +
      "See Depth in docs/DESIGN.md.\n",
  );
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(`[depth-role-check] OK files=${files.length}`);
