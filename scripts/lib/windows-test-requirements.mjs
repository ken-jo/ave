import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { readPlanFile } from "../verify-ci-shard-count.mjs";
import { includeUnicodeHeadChunks, intersectTestOnlyFiles } from "./ci-test-only-selection.mjs";
import { FULL_CHECK_GLOBAL_INPUT_FILES } from "./global-test-inputs.mjs";

// A suite is Windows-required when its path names Windows, or when it or a
// test-support module it imports gates tests to Windows. Every other suite runs
// on Linux CI, so a pull request does not repeat it on Windows.
const WINDOWS_PATH = /(?:^|[/._-])(?:windows|win32)(?:[/._-]|$)/iu;
const WINDOWS_GATE = [
  /runIf\([^\n]*(?:===\s*["']win32["']|\b[iI]s_?[wW]in(?:dows)?\b(?!\s*\()|\bonWindows\b|IS_WINDOWS)/u,
  /skipIf\([^\n]*(?:!==\s*["']win32["']|!\s*[iI]s_?[wW]in(?:dows)?\b|!\s*onWindows\b|!\s*IS_WINDOWS)/u,
  /\b(?:itOnWindows|describeOnWindows|windowsOnly(?:It|Describe)?|itWindows|describeWindows)\b/u,
  /===\s*["']win32["']\s*\?\s*(?:describe|it|test)\b(?!\.skip)/u,
];
// Broader signals of a Windows-only test, checked independently of the gate
// above: multi-line gates, negated ternaries, early returns, Windows-only blocks
// and table rows, and Windows-named helpers. A suite outside the selection must
// show none of them.
const WIN = String.raw`(?:===\s*["']win32["']|["']win32["']\s*===|\b[iI]s_?[wW]in(?:dows|32)?\b(?!\s*\()|\bonWindows\b|\bIS_WINDOWS\b)`;
const NOT_WIN = String.raw`(?:!==\s*["']win32["']|["']win32["']\s*!==|!\s*[iI]s_?[wW]in(?:dows|32)?\b|!\s*onWindows\b|!\s*IS_WINDOWS\b)`;
// Gate arguments may call a function, as in `runIf(platform() === "win32")`.
const ARGS = String.raw`(?:[^()]|\([^()]*\)){0,200}?`;
const WINDOWS_ONLY_SIGNALS = [
  new RegExp(String.raw`runIf\(\s*${ARGS}${WIN}`, "su"),
  new RegExp(String.raw`skipIf\(\s*${ARGS}${NOT_WIN}`, "su"),
  new RegExp(String.raw`\bif\s*\(\s*${ARGS}${WIN}\s*\)\s*\{\s*(?:\/\/[^\n]*\n\s*)*(?:describe|it|test)\b`, "su"),
  new RegExp(String.raw`\.\.\.\s*\(?\s*${ARGS}${WIN}\s*\)?\s*\?\s*\[(?:[^[\]]|\[[^[\]]*\])*\]\s*:\s*\[\s*\]`, "su"),
  new RegExp(String.raw`${WIN}\s*\)?\s*\?\s*(?:describe|it|test)\b(?!\.skip)`, "u"),
  new RegExp(String.raw`${NOT_WIN}\s*\)?\s*\?\s*(?:describe|it|test)\.skip\b`, "u"),
  new RegExp(String.raw`\b(?:it|test)(?:\.\w+)*\(\s*["'\x60][^\n]*?,\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>\s*\{\s*if\s*\(\s*(?:process\.platform\s*)?${NOT_WIN}\s*\)\s*(?:\{\s*)?(?:return\b|\w+\.skip\()`, "u"),
  /\b\w*(?:OnWindows|WindowsOnly|IfWindows)\s*\(/u,
];

const RELATIVE_IMPORT = /(?:from\s+|import\s*\(?\s*|require\(\s*)["'](\.{1,2}\/[^"']+)["']/gu;
const SUPPORT_EXTENSIONS = [".ts", ".tsx", ".mts", ".mjs", ".js", "/index.ts"];

// Suite and support files do not change while a plan is derived, so each is read and resolved once per process.
const sources = new Map();

function source(root, file) {
  const key = join(root, file);
  let entry = sources.get(key);
  if (!entry) {
    const text = readFileSync(key, "utf8");
    const imports = [];
    for (const [, specifier] of text.matchAll(RELATIVE_IMPORT)) {
      const path = posix.join(posix.dirname(file), specifier);
      const stem = path.replace(/\.(?:[cm]?js|jsx|tsx?|mts)$/u, "");
      const target = [path, ...SUPPORT_EXTENSIONS.map(ext => stem + ext)].find(candidate => statSync(join(root, candidate), { throwIfNoEntry: false })?.isFile());
      if (target) imports.push(target);
    }
    entry = { text, imports };
    sources.set(key, entry);
  }
  return entry;
}

/** The texts of a suite and of every test-support module it imports, transitively. */
function supportTexts(root, file, suites) {
  const texts = new Map();
  const pending = [file];
  while (pending.length > 0) {
    const next = pending.pop();
    if (texts.has(next)) continue;
    const { text, imports } = source(root, next);
    texts.set(next, text);
    pending.push(...imports.filter(path => !suites.has(path) && (path.includes("/__tests__/") || path.startsWith("test/"))));
  }
  return [...texts.values()];
}

// A name bound to a Windows test, such as `const windows = process.platform === "win32"`, gates like the test itself.
const BINDING = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*boolean\s*)?=\s*([^;\n]*)/gu;
const WIN_TEST = new RegExp(WIN, "u");

function aliasGates(texts, multiline) {
  const names = new Set();
  for (const text of texts) {
    for (const [, name, value] of text.matchAll(BINDING)) if (WIN_TEST.test(value) && !/\|\||\?/u.test(value)) names.add(name);
  }
  const lead = multiline ? ARGS : String.raw`(?:[^\n()]|\([^\n()]*\))*?`;
  return [...names].flatMap(name => [
    new RegExp(String.raw`runIf\(\s*${lead}(?<![!\w$])${name}\b(?!\s*(?:\(|\|\||[!=]==?))`, "su"),
    new RegExp(String.raw`skipIf\(\s*${lead}!\s*${name}\b(?!\s*\()`, "su"),
    new RegExp(String.raw`(?<![!\w$])${name}\s*\?\s*(?:describe|it|test)\b(?!\.skip)`, "u"),
  ]);
}

const HAS_WIN_MARKER = /(?:win32|windows|\bis_?win(?:dows|32)?\b)/iu;
const matchCache = new Map();

function matches(root, file, suites, patterns, multiline) {
  const key = `${join(root, file)}\0${multiline ? "s" : "g"}\0${suites.size}`;
  const cached = matchCache.get(key);
  if (cached !== undefined) return cached;
  const texts = supportTexts(root, file, suites);
  const hit = texts.some(text => HAS_WIN_MARKER.test(text)) && (() => {
    const all = [...patterns, ...aliasGates(texts, multiline)];
    return texts.some(text => all.some(pattern => pattern.test(text)));
  })();
  matchCache.set(key, hit);
  return hit;
}

// Changes that can move any result on Windows: dependencies, the test setup and the Windows runner itself.
const EVERY_SUITE_INPUTS = [
  ...FULL_CHECK_GLOBAL_INPUT_FILES,
  ".github/actions/",
  ".github/workflows/ci.yml",
  "config/vitest",
  "patches/",
  "scripts/lib/windows-test-requirements.mjs",
  "scripts/plan-windows-tests.ts",
  "scripts/run-vitest-under-electron.mjs",
  "scripts/run-windows-test-list.mjs",
];
// Code whose Windows behaviour is its own: permissions, isolation, native helpers and anything named for Windows.
const WINDOWS_SENSITIVE_DIRECTORIES = ["native/", "src/permissions/", "src/plugins/isolation/", "src/sandbox/", "tools/mxc-probes/"];
const WINDOWS_SENSITIVE_NAME = /windows|win32|mxc|sandbox|powershell|nsis|path-kind|\.(?:ps1|cmd|bat)$/iu;

const startsWithAny = (path, prefixes) => prefixes.some(prefix => path === prefix || path.startsWith(prefix));
const isWindowsSensitive = path => startsWithAny(path, WINDOWS_SENSITIVE_DIRECTORIES) || WINDOWS_SENSITIVE_NAME.test(path);

/** The Windows-required suites: Windows-named suites and suites gated to Windows directly or through test support. */
export function windowsRequiredSuites(root, suites) {
  const inventory = new Set(suites);
  return suites.filter(file => WINDOWS_PATH.test(file) || matches(root, file, inventory, WINDOWS_GATE, false));
}

/** Refuse a selection that leaves out a suite with a Windows-only test, which Linux CI would only skip. */
export function assertWindowsExclusionsPortable(root, suites, selection) {
  const inventory = new Set(suites);
  const selected = new Set(selection);
  const gated = suites.filter(file => !selected.has(file) && matches(root, file, inventory, WINDOWS_ONLY_SIGNALS, true));
  if (gated.length > 0) throw new Error(`The Windows selection leaves out suites with Windows-only tests: ${gated.join(", ")}`);
}

/** Whether the plan is of a pull request that changes test files only. */
function isTestOnlyPlan(plan) {
  return plan?.testOnlyFiles !== undefined;
}

/**
 * What a pull request runs on Windows. Pushes to main and scheduled and manual runs
 * run every default suite, and so does a pull request whose diff is unresolved or
 * touches an input of every suite.
 *
 * - A traced plan runs its affected suites, which include the must-run list. The
 *   Windows-required suites join them when the change touches Windows-sensitive code.
 * - A full plan does not say which suites the change reaches, only that they are many
 *   or unknown. Linux runs them all. Windows keeps required and changed suites
 *   plus direct importers of Windows-sensitive changes, even without a Windows guard.
 */
export function windowsDefaultSelection(root, defaultSuites, eventName, plan) {
  if (eventName !== "pull_request" || !plan) return defaultSuites;
  const impact = new Set(plan.tests);
  if (impact.size !== plan.tests.length || (plan.mode === "affected" && impact.size === 0)) return defaultSuites;
  if (!plan.testOnlyFiles) {
    const changed = plan.changedPaths;
    if (changed === undefined || changed.some(path => startsWithAny(path, EVERY_SUITE_INPUTS))) return defaultSuites;
    // Hook discovery reaches the Windows profile reader through the conversation loop.
    // Neither integration suite is named for Windows or has a platform guard.
    if (changed.some(path => path.startsWith("src/hooks/") || path === "src/boot/steps/hook-system-wiring.ts")) {
      impact.add("src/engine/__tests__/conversation-loop-resume.test.ts");
      impact.add("src/engine/turn/__tests__/hook-list.test.ts");
    }
    if (plan.mode === "full") {
      for (const path of changed) impact.add(path);
      const sensitive = new Set(changed.filter(isWindowsSensitive));
      if (sensitive.size) {
        for (const suite of defaultSuites) {
          if (source(root, suite).imports.some(path => sensitive.has(path))) impact.add(suite);
        }
      }
    } else if (plan.tracedEvent !== eventName) return defaultSuites;
    else if (!changed.some(isWindowsSensitive)) {
      return [...includeUnicodeHeadChunks(defaultSuites.filter(file => impact.has(file)), defaultSuites)];
    }
  }
  const required = new Set(windowsRequiredSuites(root, defaultSuites));
  const selection = [...includeUnicodeHeadChunks(defaultSuites.filter(file => required.has(file) || impact.has(file)), defaultSuites)];
  assertWindowsExclusionsPortable(root, defaultSuites, selection);
  return selection;
}

/** The suites of that selection the shards run: of a test-only pull request only the changed ones. */
export function windowsShardSuites(root, defaultSuites, eventName, plan) {
  return intersectTestOnlyFiles(windowsDefaultSelection(root, defaultSuites, eventName, plan), plan?.testOnlyFiles ?? null);
}

/** Whether the shards run fewer suites than the full matrix is made for, so they need fewer runners. */
export function isNarrowedPlan(defaultSuites, suites, plan) {
  return isTestOnlyPlan(plan) || suites.length < defaultSuites.length;
}

/** The pull request's suite plan, or null when it is missing, unreadable or names an uncollected suite. */
export function readWindowsCiPlan(root, collected, path = process.env.AVE_WINDOWS_CI_SUITE_PLAN) {
  if (!path) return null;
  try {
    const plan = readPlanFile(readFileSync(path, "utf8"), root);
    const inventory = new Set(collected);
    return plan.tests.every(file => inventory.has(file)) ? plan : null;
  } catch {
    return null;
  }
}
