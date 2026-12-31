// Sensitive-path denies always override allowed roots; temp grants join the separate per-turn base set. Callers canonicalize and case-fold once; prefix checks must not resolve paths again (docs/architecture/permission-policy-design.md).
import { admitLocalRoute, localFs, type LocalPathVerdict, withLocalityDecision } from "../shared/local-path-io.js";
import { dirname, resolve as pathResolve, sep as pathSep } from "node:path";
import {
  canonicalizePathForMatch,
  caseFoldForMatch,
  foldCanonicalPathSeparators,
  isAdmissionDeniedPath,
  isConfiguredSessionReadPath,
} from "./sensitive-paths.js";
import { expandLeadingTilde } from "../shared/home-tilde.js";
import { isWindowsNetworkOrDevicePath } from "../shared/shell-native-path.js";
import { aveHome } from "../shared/ave-home.js";
import { verifyAveScratchDir } from "../shared/ave-scratch.js";

// Directory addition pre-flight result. `ok: true` ⇒ caller may persist the directory to settings. `ok: false` ⇒ caller MUST surface `reason` to the user (Layer 0 sensitive directory, root, or empty input). Even an `ok: true` result may carry `adjacencyWarnings[]` (e.g. `.env`, `.git`, `.ssh`, `credentials`, `node_modules/.cache` adjacent) which the renderer SHOULD render as a red banner with explicit opt-in.
export type ValidateDirectoryResult =
  | { ok: true; canonicalPath: string; adjacencyWarnings: string[] }
  | { ok: false; reason: string; adjacencyWarnings: string[] };

const ADJACENCY_WARNING_BASENAMES = [
  ".env",
  ".git",
  ".ssh",
  "credentials",
] as const;

const ADJACENCY_WARNING_NESTED = [
  "node_modules/.cache",
] as const;

function normalizePolicySeparators(p: string): string {
  return p.replace(/\\/g, "/");
}

// Compute the host-default allow-list at boot. Default = `process.cwd` ∪ `homedir/.ave` ∪ the application scratch directory (only while `verifyAveScratchDir` holds: a directory the app created with `0o700` and still owns) MINUS Layer 0 deny paths. Returns canonicalized + case-folded entries ready to be passed to isPathAllowed.
export function computeDefaultAllowedDirectories(cwd: string = process.cwd()): string[] {
  return computeDefaultAllowedDirectoryEntries(cwd, true);
}

// Runtime filesystem roots for native tools. Unlike the Layer 1 matching scope, these keep the OS canonical case so `realpath`-based sandbox checks can validate the same directories without lowercasing path segments.
export function computeDefaultRuntimeAllowedDirectories(cwd: string = process.cwd()): string[] {
  return computeDefaultAllowedDirectoryEntries(cwd, false);
}

/**
 * Whether two spellings name one folder, by device and inode; false when either is gone, or when the filesystem reports no
 * file ID (inode 0), so the realpath decides.
 */
function sameFolder(a: LocalPathVerdict, b: LocalPathVerdict): boolean {
  try {
    const left = localFs.statBigint(a);
    const right = localFs.statBigint(b);
    return left.ino !== 0n && left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

/** A route verdict for `path`, or why there is none: a share, device or mapped spelling, or a walk that cannot finish. */
function localRoute(path: string): LocalPathVerdict | "share" | "unproven" {
  try { return admitLocalRoute(path).verdict; }
  catch (error) {
    const { code, incomplete } = error as { code?: unknown; incomplete?: unknown };
    if (code !== "ENETWORKSHAREPATH") throw error;
    return incomplete === true ? "unproven" : "share";
  }
}

/**
 * A runtime root as the filesystem spells it. The matching form is NFC (`foldCanonicalPathSeparators`), which names the folder
 * on APFS and NTFS, but a filesystem that keeps bytes as written (ext4) holds a folder made on macOS in NFD: there the NFC
 * string names nothing, and every realpath'd path under the folder would compare as outside it. When the matching form does
 * not exist, or names another folder (an NFC sibling of the NFD folder, which ext4 keeps apart), but the folder does, the
 * folder's realpath is the root. Comparisons are not widened: an NFD sibling of an NFC-allowed folder on ext4 stays a
 * different folder.
 */
function runtimeRootSpelling(raw: string, canonical: string): string | null {
  const resolved = localRoute(pathResolve(raw));
  // A share, device or mapped root keeps its lexical matching form: nothing is opened to spell it.
  if (resolved === "share") return canonical;
  const matching = localRoute(canonical);
  if (resolved === "unproven" || matching === "unproven") {
    console.warn("[allowed-directories] a runtime root was left out: its route could not be proven local");
    return null;
  }
  if (!localFs.exists(resolved)) {
    // A folder that does not exist yet keeps the matching form, unless that form names another folder (an NFC sibling on
    // ext4): granting the sibling would widen the root, so it is left out.
    if (matching === "share" || !localFs.exists(matching)) return canonical;
    console.warn("[allowed-directories] a runtime root was left out: it does not exist and its matching form names another folder");
    return null;
  }
  if (matching !== "share" && sameFolder(matching, resolved)) return canonical;
  let onDisk: string;
  try {
    onDisk = localFs.realpathNative(resolved);
  } catch {
    // The folder went away between the existence check and the realpath: there is no spelling to keep, so only this root
    // is left out.
    console.warn("[allowed-directories] a runtime root was left out: its folder could not be resolved");
    return null;
  }
  // The on-disk spelling must name the folder the matching form names. Anything else (the folder swapped between the two
  // resolutions, a link chain the matching form read lexically) is a different target: that one root is left out, so it
  // matches nothing, and every other root keeps working. Nothing widens.
  if (foldCanonicalPathSeparators(onDisk) !== canonical) {
    console.warn("[allowed-directories] a runtime root was left out: its realpath names a different folder than its matching form");
    return null;
  }
  return onDisk;
}

function computeDefaultAllowedDirectoryEntries(cwd: string, foldCase: boolean): string[] {
  return withLocalityDecision(() => {
    const scratch = verifyAveScratchDir();
    const candidates = [cwd, aveHome(), ...(scratch.ok ? [scratch.path] : [])];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of candidates) {
      const canonical = canonicalizePathForMatch(raw);
      const folded = caseFoldForMatch(canonical);
      const key = directoryKey(raw, folded);
      const value = foldCase ? key : runtimeRootSpelling(raw, canonical);
      if (value === null) continue;
      if (isFilesystemRootPath(folded) || isFilesystemRootPath(key)) continue;
      // Layer 0 always wins — if a default candidate is itself sensitive, skip it (the more-specific deny patterns inside still hard-block any leaf access, so excluding the default is mostly hygiene).
      if (isAdmissionDeniedPath(folded) || isAdmissionDeniedPath(key)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
    return out;
  });
}

/** The Layer 1 key of a directory or target: a share or device spelling keeps its own, so the drive it names lends no authority. */
export function directoryKey(raw: string, folded: string): string {
  return isWindowsNetworkOrDevicePath(raw) ? caseFoldForMatch(foldCanonicalPathSeparators(raw)) : folded;
}

// Sanitize a user-provided allow-list (e.g. from `permissions.additionalDirectories` in settings.json). - Resolves `~` to `homedir`. - Canonicalizes via canonicalizePathForMatch + case-fold. - Drops any entry that hits Layer 0 (sensitive path). - De-duplicates. this DOES NOT include the host defaults. Callers should `[...computeDefaultAllowedDirectories,...sanitizeAllowedDirectories(...)]` to assemble the final scope.
export function sanitizeAllowedDirectories(input: readonly string[] | undefined): string[] {
  return sanitizeAllowedDirectoryEntries(input, true);
}

// Runtime filesystem roots for native tools. Applies the same validation as sanitizeAllowedDirectories but preserves canonical OS case.
export function sanitizeRuntimeAllowedDirectories(input: readonly string[] | undefined): string[] {
  return sanitizeAllowedDirectoryEntries(input, false);
}

function sanitizeAllowedDirectoryEntries(
  input: readonly string[] | undefined,
  foldCase: boolean,
): string[] {
  if (!input || input.length === 0) return [];
  return withLocalityDecision(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of input) {
      if (typeof raw !== "string" || raw.length === 0) continue;
      const expanded = expandLeadingTilde(raw);
      if (isFilesystemRootPath(expanded)) continue;
      const canonical = canonicalizePathForMatch(expanded);
      const folded = caseFoldForMatch(canonical);
      const key = directoryKey(expanded, folded);
      const value = foldCase ? key : runtimeRootSpelling(expanded, canonical);
      if (value === null) continue;
      if (isFilesystemRootPath(folded) || isFilesystemRootPath(key)) continue;
      if (isAdmissionDeniedPath(folded) || isAdmissionDeniedPath(key)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
    return out;
  });
}

// Layer 1 prefix check. `canonicalPath` MUST already be canonicalized + case-folded by the caller (frozen-canonical contract). `scope.directories` MUST come from sanitizeAllowedDirectories or computeDefaultAllowedDirectories. Returns `true` iff `canonicalPath === dir` OR `canonicalPath` starts with `dir + "/"` (segment-aligned). Pure string compare — no realpath. ALWAYS returns `false` for empty input (deny-by-default).
export function isPathAllowed(
  canonicalPath: string,
  scope: { directories: readonly string[] },
): boolean {
  if (!canonicalPath) return false;
  if (!scope.directories || scope.directories.length === 0) return false;
  for (const dir of scope.directories) {
    if (!dir) continue;
    if (canonicalPath === dir) return true;
    // Use forward-slash separator since canonicalizePathForMatch already collapsed duplicates and uses POSIX form internally.
    const sep = "/";
    if (canonicalPath.startsWith(dir + sep)) return true;
    // Edge case: directories may end with the platform separator on win32 — accept either form.
    if (pathSep !== sep && canonicalPath.startsWith(dir + pathSep)) return true;
  }
  return false;
}

// What a path operand is about to be used FOR. Layer 1 confines the two asymmetrically: a write or an execution changes the machine and stays inside the authorized directories, while a read only observes it and is bounded by the Layer 0 deny-list alone.
export type PathEffect = "read" | "write";

// The Layer 1 scope plus the one user setting that changes its shape. `blockReadsOutsideWorkingDirectories` restores the pre-asymmetry behaviour: every effect is confined to `directories`. It ships OFF, so a read reaches anywhere the Layer 0 deny-list permits.
export interface PathScopePolicy {
  readonly directories: readonly string[];
  readonly blockReadsOutsideWorkingDirectories: boolean;
}

// Directory scope confines writes, not reads; both tool and shell paths use this predicate. Sensitive-path hard blocks run first for every effect.
export function pathEffectIsConfined(
  effect: PathEffect,
  blockReadsOutsideWorkingDirectories: boolean,
): boolean {
  return effect === "write" || blockReadsOutsideWorkingDirectories;
}

// Keep effect-aware read exemption in this shared predicate; canonicalPath still obeys the frozen-canonical contract.
export function isPathAllowedForEffect(
  canonicalPath: string,
  scope: PathScopePolicy,
  effect: PathEffect,
): boolean {
  if (effect === "read" && isConfiguredSessionReadPath(canonicalPath)) return true;
  if (!pathEffectIsConfined(effect, scope.blockReadsOutsideWorkingDirectories)) return true;
  return isPathAllowed(canonicalPath, scope);
}

// Suggest only the resolved native directory or a file's immediate parent. Matching
// uses derived identities; the returned suggestion retains the frozen path spelling.
export function pickClosestParent(
  nativePath: string,
  currentAllowed: readonly string[],
  isDirectory: boolean = false,
): string | null {
  if (!nativePath) return null;
  const canonicalPath = caseFoldForMatch(foldCanonicalPathSeparators(nativePath));
  if (isDirectory) {
    if (isFilesystemRootPath(canonicalPath)) return null;
    if (isAdmissionDeniedPath(canonicalPath)) return null;
    if (isPathAllowed(canonicalPath, { directories: currentAllowed })) return null;
    return nativePath;
  }
  const nativeParent = dirname(nativePath);
  const parent = caseFoldForMatch(foldCanonicalPathSeparators(nativeParent));
  if (parent === canonicalPath) return null; // already at root
  if (isAdmissionDeniedPath(parent)) return null;
  if (isPathAllowed(canonicalPath, { directories: currentAllowed })) return null;
  if (isPathAllowed(parent, { directories: currentAllowed })) return null;
  return nativeParent;
}

// Pre-flight check before persisting a directory to `additionalDirectories`. Surfaces three classes of problem: 1. Hard reject: empty / sensitive / filesystem root → `ok: false`. 2. Soft warn: directory contains adjacent `.env` / `.git` / `.ssh` / `credentials` / `node_modules/.cache` → `ok: true` + warnings. Renderer is expected to render warnings as a red banner with an explicit "I understand" checkbox before enabling the persist button. this only inspects the directory PATH itself. It does NOT do a filesystem walk to count files — tree-size preview (Layer 1 M3 point 4) is a separate pass at the renderer layer.
export function validateDirectoryAddition(rawPath: string): ValidateDirectoryResult {
  const adjacencyWarnings: string[] = [];
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { ok: false, reason: "directory path is empty", adjacencyWarnings };
  }
  const expanded = expandLeadingTilde(rawPath.trim());
  if (isFilesystemRootPath(expanded)) {
    return { ok: false, reason: "filesystem root is not allowed", adjacencyWarnings };
  }
  return withLocalityDecision(() => {
    const canonical = canonicalizePathForMatch(expanded);
    const folded = caseFoldForMatch(canonical);

    // Reject filesystem root.
    if (isFilesystemRootPath(folded)) {
      return { ok: false, reason: "filesystem root is not allowed", adjacencyWarnings };
    }
    // Reject Layer 0 sensitive paths.
    const sensitive = isAdmissionDeniedPath(folded);
    if (sensitive) {
      return {
        ok: false,
        reason: `path matches sensitive pattern '${sensitive}'`,
        adjacencyWarnings,
      };
    }

    // Adjacency hints — pure string heuristics on the basename / path segments. We don't `readdir` the target; that is a renderer concern (preview) and would also be a TOCTOU surface.
    const lowerFolded = normalizePolicySeparators(folded).toLowerCase();
    for (const basename of ADJACENCY_WARNING_BASENAMES) {
      if (
        lowerFolded.endsWith("/" + basename) ||
        lowerFolded.includes("/" + basename + "/")
      ) {
        adjacencyWarnings.push(
          `path contains '${basename}' segment — secrets may be exposed if added`,
        );
      }
    }
    for (const nested of ADJACENCY_WARNING_NESTED) {
      if (lowerFolded.includes("/" + nested.toLowerCase())) {
        adjacencyWarnings.push(
          `path contains '${nested}' — large cache directory, may impact performance`,
        );
      }
    }

    return { ok: true, canonicalPath: folded, adjacencyWarnings };
  });
}

/** The key of a local filesystem root (`/` or a drive), or undefined for any other path. Shares and devices are never one. */
export function localFilesystemRootKey(resolvedPath: string): string | undefined {
  if (resolvedPath === "/") return "/";
  return /^([a-z]:)[\\/]*$/i.exec(resolvedPath)?.[1]?.toLowerCase();
}

/** Whether a command writes to this root itself, moves into it or changes its rights. What it only reads or starts in is none. */
export function writesFilesystemRoot(root: string, paths: readonly { canonical: string; runtimePath?: string; effect: string }[]): boolean {
  return paths.some((path) => path.effect === "write" && localFilesystemRootKey(path.runtimePath ?? path.canonical) === root);
}

export function isFilesystemRootPath(foldedPath: string): boolean {
  const normalized = normalizePolicySeparators(foldedPath);
  if (normalized === "/") return true;

  const trimmed = normalized.replace(/\/+$/g, "");
  if (/^[a-z]:$/i.test(trimmed)) return true;
  if (/^\/\/[?.]\/[a-z]:$/i.test(trimmed)) return true;
  if (/^\/\/[?.]\/unc\/[^/]+\/[^/]+$/i.test(trimmed)) return true;
  if (/^\/\/[?.]\/volume\{[^/]+}(?:\/|$)/i.test(normalized)) return true;
  if (/^\/\/[?.]\/globalroot\/device\//i.test(normalized)) return true;
  return /^\/\/(?![?.]\/)[^/]+\/[^/]+$/i.test(trimmed);
}

// Assemble the live allow-list scope from defaults + user additions, with Layer 0 sensitive paths filtered out. This is the canonical entry point used by the executor to construct the `scope` argument to isPathAllowed. Order: defaults first, then user additions (to keep the leaf-parent computation deterministic).
export function buildAllowedScope(
  userAdditions: readonly string[] | undefined,
  cwd: string = process.cwd(),
  folderOnly = false,
): { directories: string[] } {
  if (folderOnly) return { directories: sanitizeAllowedDirectories([cwd]) };
  return withLocalityDecision(() => {
    const defaults = computeDefaultAllowedDirectories(cwd);
    const sanitized = sanitizeAllowedDirectories(userAdditions);
    const seen = new Set<string>();
    const directories: string[] = [];
    for (const dir of [...defaults, ...sanitized]) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      directories.push(dir);
    }
    return { directories };
  });
}

// Assemble runtime filesystem roots for native tool sandbox checks. This is intentionally separate from buildAllowedScope: Layer 1 matching uses case-folded strings, while native tools need canonical OS paths.
export function buildRuntimeAllowedDirectories(
  userAdditions: readonly string[] | undefined,
  cwd: string = process.cwd(),
  folderOnly = false,
): string[] {
  if (folderOnly) return sanitizeRuntimeAllowedDirectories([cwd]);
  return withLocalityDecision(() => {
    const defaults = computeDefaultRuntimeAllowedDirectories(cwd);
    const sanitized = sanitizeRuntimeAllowedDirectories(userAdditions);
    const seen = new Set<string>();
    const directories: string[] = [];
    for (const dir of [...defaults, ...sanitized]) {
      const folded = caseFoldForMatch(canonicalizePathForMatch(dir));
      if (seen.has(folded)) continue;
      seen.add(folded);
      directories.push(dir);
    }
    return directories;
  });
}
