// Search current workspace roots and recheck every result with the read guard.
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { createWindowsDriveOperation } from "../../shared/windows-boot-path-facts.js";
import { collectFiles } from "../../tools/file-tools.js";
import { assertReadableFilePath } from "../../tools/file-read-core.js";
import { resolvePathForPolicy } from "../../permissions/sensitive-paths.js";

export const WORKSPACE_FILE_QUERY_MAX_CHARS = 200;
const MAX_MATCHES = 50;
const MAX_FILES_PER_ROOT = 20_000;
const LISTING_TTL_MS = 10_000;

function nativeMatchPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^[a-z]:/u, (drive) => drive.toUpperCase());
}

export interface WorkspaceFileMatch {
  path: string;
  relativePath: string;
  root: string;
  bytes: number;
}

interface CachedListing {
  at: number;
  files: Array<{ path: string; relativePath: string; bytes: number }>;
  truncated: boolean;
}

const listingCache = new Map<string, CachedListing>();
// Share one cold-cache walk per root across concurrent keystrokes.
const listingsInFlight = new Map<string, Promise<CachedListing>>();

async function listRoot(nativeRoot: string, now: number, withDrive: ReturnType<typeof createWindowsDriveOperation>): Promise<CachedListing> {
  if (process.platform === "win32") return walkRoot(nativeRoot, now, withDrive);
  // Cache resolved native roots: policy folding can merge separate stored names.
  const cached = listingCache.get(nativeRoot);
  if (cached && now - cached.at < LISTING_TTL_MS) return cached;
  const inFlight = listingsInFlight.get(nativeRoot);
  if (inFlight) return inFlight;
  const walk = walkRoot(nativeRoot, now).then((entry) => {
    listingCache.set(nativeRoot, entry);
    return entry;
  }).finally(() => listingsInFlight.delete(nativeRoot));
  listingsInFlight.set(nativeRoot, walk);
  return walk;
}

async function walkRoot(root: string, now: number, withDrive?: ReturnType<typeof createWindowsDriveOperation>): Promise<CachedListing> {
  const listed = await (withDrive
    ? collectFiles(root, MAX_FILES_PER_ROOT, undefined, withDrive)
    : collectFiles(root, MAX_FILES_PER_ROOT));
  const entry: CachedListing = listed.ok
    ? {
        at: now,
        files: listed.value.files.map((f) => ({ path: f.path, relativePath: f.relativePath, bytes: f.size ?? 0 })),
        truncated: listed.value.truncated,
      }
    : { at: now, files: [], truncated: false };
  return entry;
}

function isSubsequence(needle: string, hay: string): boolean {
  let i = 0;
  for (let j = 0; j < hay.length && i < needle.length; j += 1) {
    if (hay[j] === needle[i]) i += 1;
  }
  return i === needle.length;
}

/** File names only, for a search box scoped to one folder: a path-wide subsequence match would list files whose own name
 * has nothing to do with the query. Lower is better; null = no match. */
function rankByName(query: string, relativePath: string): number | null {
  const rel = relativePath.toLowerCase();
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  if (query.length === 0) return rel.split("/").length;
  if (base.startsWith(query)) return 0;
  if (base.includes(query)) return 1;
  return null;
}

/** Lower is better; null = no match. */
function rank(query: string, relativePath: string): number | null {
  const rel = relativePath.toLowerCase();
  if (query.length === 0) return rel.split("/").length;
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  if (base.startsWith(query)) return 0;
  if (base.includes(query)) return 1;
  if (rel.includes(query)) return 2;
  if (isSubsequence(query, rel)) return 3;
  return null;
}

export async function searchWorkspaceFiles(args: {
  query: string;
  cwd: string;
  extraAllowed: readonly string[];
  /**
   * Search one folder instead of every root. The caller supplies the native paths it checked for containment. The folder itself is
   * walked, fresh each time, so the walk limit and the match cap apply to that folder alone (a large sibling cannot use
   * them up), a file created a moment ago is found, and only file names are matched.
   */
  folder?: { path: string; root: string };
  now?: number;
} & ({ roots: readonly string[]; nativeRoots?: never } | { nativeRoots: readonly string[]; roots?: never }),
withDrive = createWindowsDriveOperation()):
Promise<{ matches: WorkspaceFileMatch[]; truncated: boolean }> {
  const query = args.query.trim().toLowerCase();
  const now = args.now ?? Date.now();
  const scored: Array<{ score: number; match: WorkspaceFileMatch }> = [];
  let truncated = false;
  const isWindows = process.platform === "win32";
  const folder = args.folder;
  if (folder) {
    const root = isWindows ? folder.root : resolvePathForPolicy(folder.root);
    const listed = await (isWindows
      ? collectFiles(folder.path, MAX_FILES_PER_ROOT, undefined, withDrive)
      : collectFiles(resolvePathForPolicy(folder.path), MAX_FILES_PER_ROOT));
    if (listed.ok) {
      truncated = listed.value.truncated;
      for (const file of listed.value.files) {
        const score = rankByName(query, file.relativePath);
        if (score === null) continue;
        scored.push({ score, match: { path: file.path, relativePath: file.relativePath, root, bytes: file.size ?? 0 } });
      }
    }
  } else {
    const roots = args.nativeRoots ?? (isWindows
      ? withDrive(() => withLocalityDecision(() => new Set(args.roots.map((root) => resolvePathForPolicy(root)))))
      : args.roots);
    for (const inputRoot of roots) {
      const root = isWindows ? inputRoot : resolvePathForPolicy(inputRoot);
      const listing = await listRoot(root, now, withDrive);
      truncated ||= listing.truncated;
      for (const file of listing.files) {
        const score = rank(query, file.relativePath);
        if (score === null) continue;
        scored.push({ score, match: { path: file.path, relativePath: file.relativePath, root, bytes: file.bytes } });
      }
    }
  }
  scored.sort((a, b) =>
    a.score - b.score
    || a.match.relativePath.length - b.match.relativePath.length
    || a.match.relativePath.localeCompare(b.match.relativePath));
  return withDrive(() => withLocalityDecision(() => {
    const matches: WorkspaceFileMatch[] = [];
    const seen = new Set<string>();
    for (const { match } of scored) {
      if (matches.length >= MAX_MATCHES) {
        truncated = true;
        break;
      }
      if (isWindows) {
        const verdict = assertReadableFilePath(match.path, args.cwd, args.extraAllowed);
        if (!verdict.ok) continue;
        const key = nativeMatchPath(verdict.resolved);
        if (key !== nativeMatchPath(match.path) || seen.has(key)) continue;
        seen.add(key);
        matches.push({ ...match, path: verdict.resolved });
      } else {
        const key = resolvePathForPolicy(match.path);
        if (seen.has(key)) continue;
        // The read guard decides, not the walk: same answer read_file would give.
        const verdict = assertReadableFilePath(match.path, args.cwd, args.extraAllowed);
        if (!verdict.ok) continue;
        seen.add(key);
        matches.push(match);
      }
    }
    return { matches, truncated };
  }));
}

export function clearWorkspaceFileSearchCache(): void {
  listingCache.clear();
  listingsInFlight.clear();
}
