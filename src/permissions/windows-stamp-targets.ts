// Resolve Windows stamp targets from the host-owned filesystem policy.
import type { AdmittedWindowsEntry, FilesystemConfig, FilesystemPathEntry } from "./sandbox-config-types.js";
import { admittedWindowsEntry, expandWindowsFsPaths } from "./windows-fs-policy.js";
import { win32 } from "node:path";
import { routeLocality, withLocalityDecision } from "../shared/local-path-io.js";
import { admitWindowsReparse, pinWindowsPaths, windowsObjectKey, type WindowsPathFacts } from "../shared/windows-path-facts.js";
import { assertWindowsGrantGrammar, expandWindowsGrantPath, pinWindowsGrantTargets, windowsGrantBase, type ExpandedWindowsGrant } from "./windows-grant-targets.js";
import { isPlainWindowsStampPath } from "../shared/windows-paths/spelling.js";
import { AVE_HOME_ISOLATION_GUARD_ACTIVE, checkSandboxStampTargets } from "../shared/ave-home-test-guard.js";
import { stripExtendedPathPrefix } from "./sandbox-path-spelling.js";

const missingWindowsGrants = new WeakSet<object>();
const admittedWindowsGrants = new WeakMap<object, AdmittedWindowsEntry>();

export function existingWindowsGrants(entries: readonly FilesystemPathEntry[]): FilesystemPathEntry[] {
  return entries.filter(entry => typeof entry === "string" || !missingWindowsGrants.has(entry));
}

export function windowsRuntimeGrants(entries: readonly FilesystemPathEntry[]): AdmittedWindowsEntry[] {
  return existingWindowsGrants(entries).map(entry => {
    const admitted = typeof entry === "string" ? undefined : admittedWindowsGrants.get(entry);
    if (admitted === undefined) throw new Error("Windows runtime grant was not pinned");
    return admitted;
  });
}

function stampPathChain(path: string): string[] {
  const absolute = win32.resolve(path);
  const { root } = win32.parse(absolute);
  const chain = [root];
  for (const part of absolute.slice(root.length).split(win32.sep).filter(Boolean)) {
    chain.push(win32.join(chain[chain.length - 1]!, part));
  }
  return chain;
}

interface StampCheck {
  readonly path: string;
  inspect(pin: WindowsPathFacts): void;
}
const stampChecks = new WeakMap<object, StampCheck>();

function stampCheck(path: string, initial: WindowsPathFacts, identities = new Map<string, string | undefined>()): StampCheck {
  const chain = stampPathChain(path);
  const inspect = (pin: WindowsPathFacts, record = false): void => {
    if (admitWindowsReparse(pin, "grant") !== true) throw new Error(`Sandbox stamp target identity changed (reparse point): ${path}`);
    for (const [index, component] of [...pin.ancestors, pin].entries()) {
      if (admitWindowsReparse({ ...component, ancestors: [] }, "grant") !== true) {
        throw new Error(`Sandbox stamp target identity changed (reparse point): ${path}`);
      }
      // Use the requested component so a changed canonical spelling cannot hide an identity change.
      const key = chain[index]!;
      const identity = component.exists === true ? windowsObjectKey(component) : undefined;
      const previous = identities.get(key);
      // A missing component that appears as a non-link cannot redirect the path; record it instead of failing.
      if (!record && identities.has(key) && !(previous === undefined && identity !== undefined) && previous !== identity) {
        throw new Error(`Sandbox stamp target identity changed: ${path}`);
      }
      identities.set(key, identity);
    }
  };
  inspect(initial, true);
  return { path, inspect };
}

function verifyStampChecks(checks: readonly StampCheck[]): void {
  if (!checks.length) return;
  withLocalityDecision(() => {
    const paths = checks.map(check => check.path);
    const refused = paths.find(path => routeLocality(path) !== "local");
    if (refused !== undefined) throw new Error(`Sandbox stamp target names no proven local path: ${refused}`);
    const current = pinWindowsPaths(paths, { batch: true });
    checks.forEach((check, index) => check.inspect(current[index]!));
  });
}

// Use the result only in this synchronous phase. Retain the guarded entries for every later check.
export function checkedWindowsGrantPaths(entries: readonly FilesystemPathEntry[]): string[] {
  const checks: StampCheck[] = [];
  const paths = entries.map(entry => {
    if (typeof entry === "string") return entry;
    const check = stampChecks.get(entry);
    if (!check) return entry.path;
    checks.push(check);
    return check.path;
  });
  verifyStampChecks(checks);
  return paths;
}

function guardedStampLiterals(checks: readonly StampCheck[], pins: readonly WindowsPathFacts[]): FilesystemPathEntry[] {
  verifyStampChecks(checks);
  // Runtime reads after async lookups must still check the particular entry being consumed.
  return checks.map((check, index) => {
    const { path } = check;
    const entry = Object.freeze({ get path() { verifyStampChecks([check]); return path; }, literal: true as const });
    stampChecks.set(entry, check);
    const pin = pins[index]!;
    // Missing grants still need policy checks and control denies until native handoff.
    if (!pin.exists) missingWindowsGrants.add(entry);
    else {
      if (pin.volumeSerial === null || pin.fileId === null) throw new Error("Windows runtime grant identity is missing");
      const { admitted } = admittedWindowsEntry(path, {
        kind: pin.directory ? "dir" : "file",
        volumeSerial: pin.volumeSerial,
        fileId: pin.fileId,
      });
      admittedWindowsGrants.set(entry, Object.freeze({ get path() { return entry.path; }, literal: true, admitted }));
    }
    return entry;
  });
}

// Preserve identity checks when a boundary accepts string arrays instead of literal objects.
export function windowsPinnedPaths(entries: readonly FilesystemPathEntry[]): string[] {
  const paths: string[] = [];
  entries.forEach((entry, index) => Object.defineProperty(paths, index, {
    enumerable: true, get: () => typeof entry === "string" ? entry : entry.path,
  }));
  return Object.freeze(paths) as string[];
}

function assertPlainWindowsStampPath(path: string): void {
  if (!isPlainWindowsStampPath(path)) throw new Error(`Sandbox stamp target is not a plain drive path: ${JSON.stringify(path)}`);
}

// Check the spelling before runtime expansion can replace a link path with its final target.
function windowsStampPrefix(grant: ExpandedWindowsGrant): string {
  const spelling = typeof grant.entry === "string" ? grant.entry : grant.entry.path;
  if (!/^[A-Z]:\\/.test(spelling)) assertWindowsGrantGrammar(spelling);
  const prefix = windowsGrantBase(grant);
  // Other spellings still face the strict final grammar at pinning. Do not let normalization hide a dotted component.
  if (/[. ](?:\\|$)/.test(prefix)) assertPlainWindowsStampPath(prefix);
  assertWindowsGrantGrammar(prefix);
  // Canonical resolution belongs exclusively to the non-following handle pin.
  return win32.resolve(prefix);
}

export function pinWindowsFilesystemConfig<T extends Partial<FilesystemConfig> | undefined>(filesystem: T): T {
  if (process.platform !== "win32" || filesystem === undefined) return filesystem;
  return withLocalityDecision(() => ({ ...filesystem, ...pinWindowsGrantRequests(expandWindowsGrantRequests(filesystem)) }));
}

export interface WindowsGrantRequests {
  readonly allowRead: readonly ExpandedWindowsGrant[];
  readonly allowWrite: readonly ExpandedWindowsGrant[];
}

export function expandWindowsGrantRequests(filesystem: Partial<FilesystemConfig>): WindowsGrantRequests {
  // Deny rows are conservative match expressions, not targets receiving allow ACEs.
  return {
    allowRead: (filesystem.allowRead ?? []).map(expandWindowsGrantPath),
    allowWrite: (filesystem.allowWrite ?? []).map(expandWindowsGrantPath),
  };
}

export function pinWindowsGrantRequests(requests: WindowsGrantRequests): Pick<FilesystemConfig, "allowRead" | "allowWrite"> {
  return withLocalityDecision(() => {
    const grants = [requests.allowRead, requests.allowWrite];
    const prefixes = grants.flatMap(entries => entries.map(windowsStampPrefix));
    if (AVE_HOME_ISOLATION_GUARD_ACTIVE) checkSandboxStampTargets(prefixes);
    const prefixPins = pinWindowsGrantTargets(prefixes, { allowMissing: true, validatePath: assertPlainWindowsStampPath });
    const prefixPaths = prefixPins.map(pin => stripExtendedPathPrefix(pin.canonical!));
    if (AVE_HOME_ISOLATION_GUARD_ACTIVE) checkSandboxStampTargets(prefixPaths);
    const identities = new Map<string, string | undefined>();
    const prefixesToCheck = prefixPaths.map((path, index) => stampCheck(path, prefixPins[index]!, identities));
    verifyStampChecks(prefixesToCheck);
    // Retain match spellings during expansion so every possible grant identity is checked.
    const lists = grants.map(entries => entries.flatMap(({ entry }) => expandWindowsFsPaths([entry], { mode: "deny" }))
        .map(path => path.replace(/\//g, "\\")));
    verifyStampChecks(prefixesToCheck);
    const snapshots = pinWindowsGrantTargets(lists.flat(), { allowMissing: true, validatePath: assertPlainWindowsStampPath });
    const checks = snapshots.map(snapshot => {
      const canonical = stripExtendedPathPrefix(snapshot.canonical!).replace(/^(.*[^:])\\$/, "$1");
      assertPlainWindowsStampPath(canonical);
      return stampCheck(canonical, snapshot);
    });
    const entries = guardedStampLiterals(checks, snapshots);
    const split = lists[0]!.length;
    return { allowRead: entries.slice(0, split), allowWrite: entries.slice(split) };
  });
}
