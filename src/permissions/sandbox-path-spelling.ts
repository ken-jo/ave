// Portions derived from @anthropic-ai/sandbox-runtime (Apache-2.0) and modified; see THIRD-PARTY-NOTICES.
// Path and pattern spelling helpers shared by the filesystem policy builders.
import os from "node:os";
import * as path from "node:path";
import { posix, win32 } from "node:path";
import { realPathOf } from "./sandbox-real-path.js";

export function normalizeCaseForComparison(path: string): string {
  return path.toLowerCase();
}

export function containsGlobChars(pattern: string): boolean {
  return /[*?[\]]/.test(pattern);
}

// Brackets are ordinary file-name characters on Windows.
export function containsGlobCharsWin(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

// `\\?\C:\x` is `C:\x`; `\\?\UNC\server\share` is `\\server\share`.
export function stripExtendedPathPrefix(path: string): string {
  if (/^\\\\\?\\unc\\/i.test(path)) return `\\\\${path.slice(8)}`;
  return path.startsWith("\\\\?\\") ? path.slice(4) : path;
}

export function isUncPath(path: string): boolean {
  return /^[\\/]{2}[?.][\\/]unc[\\/]/i.test(win32.toNamespacedPath(path));
}

export function expandWindowsEnvRefs(
  path: string,
  options?: {
    home: string;
    onReference: (replacement: string, offset: number, length: number) => void;
  },
): string {
  const home = options?.home ?? os.homedir();
  const drive = /^[A-Za-z]:/.test(home) ? home.slice(0, 2) : "";
  const references = { USERPROFILE: home, HOMEDRIVE: drive, HOMEPATH: home.slice(drive.length) };
  return path.replace(/%(USERPROFILE|HOMEDRIVE|HOMEPATH)%/gi, (token, name: string, offset: number) => {
    const replacement = references[name.toUpperCase() as keyof typeof references];
    options?.onReference(replacement, offset, token.length);
    return replacement;
  });
}

// The directory a forward-slash pattern cannot match above; empty when the pattern starts with a wildcard.
export function globPatternBaseDir(pattern: string): string {
  const fixed = pattern.split(/[*?[\]]/)[0];
  if (!fixed) return "";
  return fixed.endsWith("/") ? fixed.slice(0, -1) : posix.dirname(fixed);
}

export function toForwardSlashes(path: string): string {
  return process.platform === "win32" ? path.replace(/\\/g, "/") : path;
}

function isSymlinkOutsideBoundary(originalPath: string, resolvedPath: string) {
  const normalizedOriginal = path.normalize(originalPath);
  const normalizedResolved = path.normalize(resolvedPath);
  // Same path after normalization - OK
  if (normalizedResolved === normalizedOriginal) {
    return false;
  }
  // Handle macOS /tmp -> /private/tmp canonical resolution
  // This is a legitimate system symlink that should be allowed
  // /tmp/claude -> /private/tmp/claude is OK
  // /var/folders/... -> /private/var/folders/... is OK
  if (normalizedOriginal.startsWith("/tmp/") && normalizedResolved === "/private" + normalizedOriginal) {
    return false;
  }
  if (normalizedOriginal.startsWith("/var/") && normalizedResolved === "/private" + normalizedOriginal) {
    return false;
  }
  // If resolved path is "/" it's outside expected boundaries
  if (normalizedResolved === "/") {
    return true;
  }
  // If resolved path is very short (single component like /tmp, /usr, /var),
  // it's likely outside expected boundaries
  const resolvedParts = normalizedResolved.split("/").filter(Boolean);
  if (resolvedParts.length <= 1) {
    return true;
  }
  // If original path starts with resolved path, the resolved path is an ancestor
  // e.g., /tmp/claude -> /tmp means the symlink points to a broader scope
  if (normalizedOriginal.startsWith(normalizedResolved + "/")) {
    return true;
  }
  // Also check the canonical form of the original path for macOS
  // e.g., /tmp/claude should also be checked as /private/tmp/claude
  let canonicalOriginal = normalizedOriginal;
  if (normalizedOriginal.startsWith("/tmp/")) {
    canonicalOriginal = "/private" + normalizedOriginal;
  } else if (normalizedOriginal.startsWith("/var/")) {
    canonicalOriginal = "/private" + normalizedOriginal;
  }
  if (canonicalOriginal !== normalizedOriginal && canonicalOriginal.startsWith(normalizedResolved + "/")) {
    return true;
  }
  // STRICT CHECK: Only allow resolutions that stay within the expected path tree
  // The resolved path must either:
  // 1. Start with the original path (deeper/same) - already covered by returning false below
  // 2. Start with the canonical original (deeper/same under canonical form)
  // 3. BE the canonical form of the original (e.g., /tmp/x -> /private/tmp/x)
  // Any other resolution (e.g., /tmp/claude -> /Users/dworken) is outside expected bounds
  const resolvedStartsWithOriginal = normalizedResolved.startsWith(normalizedOriginal + "/");
  const resolvedStartsWithCanonical =
    canonicalOriginal !== normalizedOriginal && normalizedResolved.startsWith(canonicalOriginal + "/");
  const resolvedIsCanonical = canonicalOriginal !== normalizedOriginal && normalizedResolved === canonicalOriginal;
  // If resolved path is not within expected tree, it's outside boundary
  if (!resolvedIsCanonical && !resolvedStartsWithOriginal && !resolvedStartsWithCanonical) {
    return true;
  }
  // Allow resolution to same directory level or deeper within expected tree
  return false;
}
/**
 * Expand a leading `~` to the home directory. Handles bare `~`,
 * `~/…`, and (on Windows only) the `~\…` form so callers don't each
 * open-code the variants. `~\` is gated to Windows because `\` is a
 * valid POSIX filename byte — `~\foo` is a legal relative filename
 * on Linux/macOS and must NOT tilde-expand there.
 */
function expandTilde(p: string) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) {
    return os.homedir() + p.slice(1);
  }
  return p;
}

function collapseInteriorSpellings(pathPattern: string) {
  return pathPattern.replace(/\/{2,}/g, "/").replace(/\/\.(?=\/)/g, "");
}
/**
 * Normalize a path for use in sandbox configurations
 * Handles:
 * - Tilde (~) expansion for home directory
 * - Relative paths (./foo, ../foo, etc.) converted to absolute
 * - POSIX: '//' runs, '/./' components and a trailing '/' or '/.' collapsed
 * - Symlinks are resolved to their real paths for non-glob patterns
 * - Glob patterns preserve wildcards after path normalization
 *
 * Returns the absolute path with symlinks resolved (or normalized glob pattern)
 *
 * `opts.literal` marks a path that names one file or directory rather
 * than matching several: one the library computed itself, one the caller
 * marked literal, a caller spelling that carried no glob character —
 * resolving such a spelling can splice in a cwd or home directory whose own
 * name does — or the name a spelling with glob characters also is (see
 * path-entries.ts). The glob branches are skipped for it, so a component
 * like `a[b` is resolved and later compiled as the name it is. Without it,
 * a spelling with `*`, `?` or `[…]` in it keeps the character sniffing, its
 * pattern reading. The interior collapse below is not one of the glob
 * branches: `//` and `/./` are dead spellings either way.
 */
export function normalizePathForSandbox(pathPattern: string, opts?: { literal?: boolean }) {
  const isGlobSpelling = (p: string) =>
    !opts?.literal && (process.platform === "win32" ? containsGlobCharsWin(p) : containsGlobChars(p));
  // The explicit platform switch only matters in simulated-platform tests.
  const platformPath = process.platform === "win32" ? win32 : posix;
  // Windows pre-processing: expand `%USERPROFILE%` / `%HOMEDRIVE%` /
  // `%HOMEPATH%`, strip the `\\?\` / `\\?\UNC\` extended prefix (its
  // `?` is a literal, not a glob char), and uppercase the drive
  // letter so `c:\…` and `C:\…` normalize identically.
  if (process.platform === "win32") {
    pathPattern = stripExtendedPathPrefix(expandWindowsEnvRefs(pathPattern));
    if (/^[a-z]:/.test(pathPattern)) {
      pathPattern = pathPattern[0].toUpperCase() + pathPattern.slice(1);
    }
    // UNC literal: return as-is (separators normalised only) — no
    // stat/realpath. A UNC *glob* falls through to the glob walk
    // below (user-trusted share). See {@link isUncPath}.
    if (isUncPath(pathPattern) && !isGlobSpelling(pathPattern)) {
      return path.win32.normalize(pathPattern);
    }
  }
  // POSIX: strip trailing slashes from non-glob spellings before any
  // resolution. Consumers on the Linux and macOS paths compare spellings by
  // exact match and `path + '/'` prefixes — which a preserved slash silently
  // defeats ('<dir>//') — and the realpath-acceptance checks below treat a
  // slash-only difference as a mismatch. A Seatbelt `subpath` filter is the
  // one place the two spellings really are interchangeable: a `literal`
  // filter and a glob regex ending '/$' match nothing when the slash is
  // there, and a bwrap bind tolerates it only for a directory (a slashed
  // file path fails ENOTDIR at mount). Glob spellings are left untouched: a
  // slash after a glob segment is semantic ('/x/*/' compiles to a different
  // regex than '/x/*'). That regex matches nothing, which an allow may
  // harmlessly be — so an allow keeps the spelling, while the same spelling
  // as a deny is rejected at config validation (see sandbox-config.ts). On
  // Windows a trailing separator is the directory marker for absent deny
  // targets (srt#404) and must survive.
  if (process.platform !== "win32" && pathPattern.endsWith("/") && !isGlobSpelling(pathPattern)) {
    pathPattern = pathPattern.replace(/\/+$/, "") || "/";
  }
  let normalizedPath = expandTilde(pathPattern);
  // A pattern with no tilde to expand and no root is resolved against the
  // working directory; path.resolve covers './', '../', '.' and a bare
  // relative name alike.
  if (normalizedPath === pathPattern && !platformPath.isAbsolute(pathPattern)) {
    normalizedPath = platformPath.resolve(process.cwd(), pathPattern);
  }
  // POSIX: collapse the interior spellings realpath would have removed, on the
  // EXPANDED path — the trailing strip above runs before expansion and only
  // ever touches a trailing run, and tilde expansion can put a run back
  // (HOME='/home/u/' turns '~/x' into '/home/u//x'). Glob spellings need it
  // for the same reason: '~/.aws//*.pem' compiles to a regex holding '//'.
  //
  // It matters on macOS: Seatbelt compares the kernel's canonical path, so a
  // filter spelled with '//' or '/./' matches nothing, silently — which for a
  // deny is exactly the absent-target case the deny exists for. bwrap
  // tolerates the spelling, and the Linux backend rebuilds its destinations
  // with path.dirname/join, so that argv was already right.
  //
  // Lexical only, and deliberately not path.normalize/path.resolve, which
  // also fold '..'. An absolute spelling's '..' is left to realPathOf below:
  // that folds it in text too, and answers only for a path that is there, so
  // one that is not keeps its '..' as written. A relative one was already
  // folded lexically by the path.resolve above (pre-existing).
  if (process.platform !== "win32") {
    normalizedPath = collapseInteriorSpellings(normalizedPath);
  }
  // For glob patterns, resolve symlinks for the directory portion only
  if (isGlobSpelling(normalizedPath)) {
    // Extract the static directory prefix before glob characters
    // (on Windows, `[`/`]` are literal so only split on `*`/`?`).
    const splitRe = process.platform === "win32" ? /[*?]/ : /[*?[\]]/;
    const staticPrefix = normalizedPath.split(splitRe)[0];
    if (staticPrefix && staticPrefix !== "/") {
      // Get the directory containing the glob pattern
      // If staticPrefix ends with /, remove it to get the directory
      const baseDir = staticPrefix.endsWith("/") ? staticPrefix.slice(0, -1) : platformPath.dirname(staticPrefix);
      // Try to resolve symlinks for the base directory
      try {
        const resolvedBaseDir = realPathOf(baseDir);
        // Validate that resolution stays within expected boundaries
        if (!isSymlinkOutsideBoundary(baseDir, resolvedBaseDir)) {
          // Reconstruct the pattern with the resolved directory
          const patternSuffix = normalizedPath.slice(baseDir.length);
          return resolvedBaseDir + patternSuffix;
        }
        // If resolution would broaden scope, keep original pattern
      } catch {
        // If directory doesn't exist or can't be resolved, keep the original pattern
      }
    }
    return normalizedPath;
  }
  // A trailing '/' or '/.' is not semantic outside a glob, and the empty
  // string is not the filesystem root: an empty HOME makes expandTilde('~')
  // empty, and '' || '/' would turn `allowWrite: ['~']` into a whole-
  // filesystem grant.
  if (process.platform !== "win32" && normalizedPath !== "") {
    normalizedPath = normalizedPath.replace(/\/\.$/, "").replace(/\/+$/, "") || "/";
  }
  // Resolve symlinks to real paths to avoid bwrap issues
  // Validate that the resolution stays within expected boundaries
  try {
    const resolvedPath = realPathOf(normalizedPath);
    // A symlink pointing outside the expected boundaries (e.g. to a parent
    // directory) keeps the original path.
    if (!isSymlinkOutsideBoundary(normalizedPath, resolvedPath)) {
      normalizedPath = resolvedPath;
    }
  } catch {
    // Absent, or unreadable: keep the normalized spelling.
  }
  return normalizedPath;
}
