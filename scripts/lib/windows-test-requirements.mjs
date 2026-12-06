import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { readPlanFile } from "../verify-ci-shard-count.mjs";
import { tracedPlanReason } from "./traced-plan-reason.mjs";

// A suite is Windows-required when its path names Windows or its source, or a
// test-support module it imports, carries a Windows or host-platform marker.
const WINDOWS_PATH = /(?:^|[/._-])(?:windows|win32)(?:[/._-]|$)/iu;
const WINDOWS_MARKER = /win32|windows|powershell|icacls|ntquery|dacl|\bacls?\b|reparse|junction|process\.platform/iu;

const RELATIVE_IMPORT = /(?:from\s+|import\s*\(?\s*|require\(\s*)["'](\.{1,2}\/[^"']+)["']/gu;
const SUPPORT_EXTENSIONS = [".ts", ".tsx", ".mts", ".mjs", ".js", "/index.ts"];

function supportImports(root, file, text, suites) {
  const imports = [];
  for (const [, specifier] of text.matchAll(RELATIVE_IMPORT)) {
    const path = posix.join(posix.dirname(file), specifier);
    const stem = path.replace(/\.(?:[cm]?js|jsx|tsx?|mts)$/u, "");
    const target = [path, ...SUPPORT_EXTENSIONS.map(ext => stem + ext)].find(candidate => statSync(join(root, candidate), { throwIfNoEntry: false })?.isFile());
    if (target && !suites.has(target) && (target.includes("/__tests__/") || target.startsWith("test/"))) imports.push(target);
  }
  return imports;
}

function marked(root, file, suites, seen) {
  if (seen.has(file)) return false;
  seen.add(file);
  const text = readFileSync(join(root, file), "utf8");
  return WINDOWS_MARKER.test(text) || supportImports(root, file, text, suites).some(path => marked(root, path, suites, seen));
}

/** The default suites Windows runs on every pull request, derived from each suite's path, source and test-support imports. */
export function windowsRequiredSuites(root, suites) {
  const inventory = new Set(suites);
  return suites.filter(file => WINDOWS_PATH.test(file) || marked(root, file, inventory, new Set()));
}

/**
 * Pull requests with a traced or test-only affected plan run the Windows-required
 * suites plus the plan's affected suites. Every other case runs every default suite.
 */
export function windowsDefaultSelection(root, defaultSuites, eventName, plan) {
  if (eventName !== "pull_request" || plan?.mode !== "affected"
    || (!plan.testOnlyFiles && !tracedPlanReason(eventName, plan.reason))) return defaultSuites;
  const impact = new Set(plan.tests);
  if (impact.size === 0 || impact.size !== plan.tests.length) return defaultSuites;
  const required = new Set(windowsRequiredSuites(root, defaultSuites));
  return defaultSuites.filter(file => required.has(file) || impact.has(file));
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
