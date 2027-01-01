#!/usr/bin/env node
// Two rules of the controls, checked in the source (docs/DESIGN.md, Controls and Meaning colours).
//
// 1. A button's box comes from its `size`, never from the call site. A `<Button>` whose `className` sets a height, a
//    fixed width, a padding, a corner or a type step draws a size of its own, and the app ends with a dozen. Allowed:
//    a width that fills or limits (`w-full`, `w-auto`, `w-fit`, `min-w-*`, `max-w-*`), the square corner of a joined
//    pair (`rounded-r-none`), the window chrome's own tokens, and a row whose label wraps (`h-auto` with
//    `whitespace-normal`, `flex-wrap`, `break-keep`, `justify-start` or `text-left`), which sets its own padding.
//    A raw `<select>` is the same fault for a field: the shared `NativeSelect` draws it. So is a raw `<button>` that holds
//    nothing but an icon: it is an icon button, `<Button variant="ghost" size="icon-sm">`. The few that stay raw are
//    named below with the reason (a row too low for the box, a key on a card's own corner, a handle that is no command).
//    Only the class text written in the tag is read: a class list kept in a constant is not seen, so keep none.
//
// 2. Hold the meaning colours to their roles (docs/DESIGN.md, Meaning colours). Danger, caution, success and information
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

// The button's box. A token is read without its variant prefixes (`hover:`, `@max-[560px]:`).
const BOX_TOKEN = /^(?:h-|min-h-|max-h-|size-|w-|p[xytrblse]?-|rounded(?:-|$)|text-(?:tiny|micro|dense|caption|body-sm|body|subhead|title|heading|display|xs|sm|base|lg|xl|[2-9]xl)$)/;
const BOX_ALLOWED = /^(?:w-full|w-auto|w-fit|h-auto|rounded-[trblse]{1,2}-none)$/;
const WRAPPING_ROW = /(?:^|[\s"'`])(?:whitespace-normal|flex-wrap|break-keep|justify-start|text-left)(?:$|[\s"'`])/;
const CHROME_BAND = /--chrome-|\bHEADER_BUTTON_CLASS\b/;
const CLASS_TOKEN = /(?<=^|[\s"'`])((?:[\w@[\]()=&>.%-]+:)*)([a-z][\w.[\]()%/-]*)(?=$|[\s"'`])/g;
// Files that draw a box of their own on purpose. Each entry says why; keep the list short.
const BOX_OWNERS = new Map([
  ["src/components/ui/button.tsx", "the primitive"],
  ["src/ui/renderer/components/permissions/ApprovalDecisionBar.tsx", "the decision row wraps its labels and joins each button to its menu"],
]);
const SELECT_OWNER = "src/components/ui/native-select.tsx";
// Raw icon-only buttons that stay. Each entry says why; a new one needs a reason here.
const RAW_ICON_OWNERS = new Map([
  ["src/ui/renderer/components/McpAppFullscreenPanel.tsx", "a 23px header bar: the 24.5px box would grow it"],
  ["src/ui/renderer/components/McpAppPipPanel.tsx", "a 23px header bar: the 24.5px box would grow it"],
  ["src/ui/renderer/components/AttachmentChip.tsx", "the remove key inside a 21px reference chip"],
  ["src/ui/renderer/components/BoundSurfaceChip.tsx", "the remove key inside a chip"],
  ["src/ui/renderer/components/SessionGoalPanel.tsx", "the action inside a one-line goal chip"],
  ["src/ui/renderer/components/MessageQueuePanel.tsx", "the actions and the select box of a 17.5px queue row"],
  ["src/ui/renderer/components/TerminalChangesView.tsx", "a 27px caption bar: the box would grow it"],
  ["src/ui/renderer/components/ChatSidePanelWorkspaces.tsx", "the close key of a one-line note"],
  ["src/ui/renderer/components/sidebar/ProjectTree.tsx", "sidebar row keys, on lines an open change edits; they move with it"],
  ["src/ui/renderer/components/sidebar/SurfaceRow.tsx", "sidebar row keys, on lines an open change edits; they move with it"],
  ["src/ui/renderer/components/Sidebar.tsx", "a rail key: the window chrome's own size"],
  ["src/ui/renderer/preview/AgentBrowserPipLayer.tsx", "the close key on the card's own corner"],
  ["src/ui/renderer/components/WorkBoardPanel.tsx", "a drag handle, not a command"],
  ["src/ui/renderer/components/ModelPickerList.tsx", "the star of a picker row: a mark that toggles"],
  ["src/ui/renderer/components/FileEditDiff.tsx", "a full-height segment of the diff header"],
]);
// What an icon-only button holds: one self-closing component, or a choice between two.
const ICON = String.raw`<[A-Z][\w.]*(?:\s[^<>]*)?\/>`;
const ONLY_AN_ICON = new RegExp(`^(?:${ICON}|\\{[^{}<>]*\\?\\s*${ICON}\\s*:\\s*${ICON}\\s*\\})$`);

/**
 * The opening tag that starts at `start` (the index of its `<`), or null when it does not close. Comments inside a prop
 * are skipped: an apostrophe in one is not a string.
 */
function openingTag(text, start) {
  let depth = 0;
  let quote = null;
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = null;
    } else if (c === "/" && text[i + 1] === "/") i = text.indexOf("\n", i);
    else if (c === "/" && text[i + 1] === "*") i = text.indexOf("*/", i) + 1;
    else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth += 1;
    else if (c === "}") depth -= 1;
    else if (c === ">" && depth === 0 && text[i - 1] !== "=") return text.slice(start, i + 1);
    // A comment that never ends would send the index back to the start.
    if (i < start) return null;
  }
  return null;
}

/** The value of the tag's `className` attribute as written, or "" when it has none. */
function classAttribute(tag) {
  const at = /\bclassName=/.exec(tag);
  if (!at) return "";
  const from = at.index + at[0].length;
  if (tag[from] === '"') return tag.slice(from, tag.indexOf('"', from + 1) + 1);
  let depth = 0;
  let quote = null;
  for (let i = from; i < tag.length; i += 1) {
    const c = tag[i];
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return tag.slice(from, i + 1);
    }
  }
  return tag.slice(from);
}

function buttonBoxViolations(rel, text) {
  const found = [];
  const lineOf = (index) => text.slice(0, index).split("\n").length;
  if (rel !== SELECT_OWNER) {
    for (const m of text.matchAll(/<select(?=[\s>])/g)) found.push(`${rel}:${lineOf(m.index)}  <select> (a field is the shared NativeSelect)`);
  }
  if (!rel.startsWith("src/components/ui/") && !RAW_ICON_OWNERS.has(rel)) {
    for (const m of text.matchAll(/<button(?=[\s>])/g)) {
      const tag = openingTag(text, m.index);
      if (!tag || tag.endsWith("/>") || /\srole=/.test(tag)) continue;
      const from = m.index + tag.length;
      const to = text.indexOf("</button>", from);
      if (to === -1) continue;
      if (ONLY_AN_ICON.test(text.slice(from, to).trim())) found.push(`${rel}:${lineOf(m.index)}  <button> with only an icon (an icon button is <Button variant="ghost" size="icon-sm">)`);
    }
  }
  if (BOX_OWNERS.has(rel)) return found;
  for (const m of text.matchAll(/<Button(?=[\s>/])/g)) {
    const tag = openingTag(text, m.index);
    if (!tag) continue;
    const value = classAttribute(tag);
    if (value === "" || CHROME_BAND.test(tag)) continue;
    const wraps = /(?:^|[\s"'`])h-auto(?:$|[\s"'`])/.test(value) && WRAPPING_ROW.test(value);
    if (wraps) continue;
    const box = [...value.matchAll(CLASS_TOKEN)].map((t) => t[2]).filter((t) => BOX_TOKEN.test(t) && !BOX_ALLOWED.test(t) && !/^(?:min|max)-w-/.test(t));
    if (box.length > 0) found.push(`${rel}:${lineOf(m.index)}  <Button className="… ${[...new Set(box)].join(" ")} …"> (the box comes from size: default, sm, lg, icon, icon-sm)`);
  }
  return found;
}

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
const boxViolations = [];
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
    if (p.endsWith(".tsx")) boxViolations.push(...buttonBoxViolations(rel, text));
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

if (boxViolations.length > 0) {
  console.error(
    "[control-token-check] FAIL — a control draws a box of its own.\n" +
      "A button's box comes from its size, and a select is the shared one. See Controls in docs/DESIGN.md.\n",
  );
  for (const v of boxViolations) console.error(`  ${v}`);
}
if (violations.length > 0) {
  console.error(
    "[control-token-check] FAIL — a meaning colour is used outside its roles.\n" +
      "A meaning is a mark (…-fill) and a tint (…-wash); its words are ink. See Meaning colours in docs/DESIGN.md.\n",
  );
  for (const v of violations) console.error(`  ${v}`);
}
if (violations.length + boxViolations.length > 0) process.exit(1);
console.log(`[control-token-check] OK files=${scanned}`);
