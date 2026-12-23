// Search current workspace roots by file name and judge every result right before it is returned.
import { stat } from "node:fs/promises";
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { createWindowsDriveOperation } from "../../shared/windows-boot-path-facts.js";
import { createWalkJudge, listFileNames } from "../../tools/file-tools.js";
import { assertReadableFilePaths } from "../../tools/file-read-core.js";
import { resolvePathForPolicy } from "../../permissions/sensitive-paths.js";

export const WORKSPACE_FILE_QUERY_MAX_CHARS = 200;
const MAX_MATCHES = 50;
const MAX_FILES_PER_ROOT = 20_000;
const LISTING_TTL_MS = 10_000;

function nativeMatchPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^[a-z]:/u, (drive) => drive.toUpperCase());
}

/** `truncated`: more files match than are returned, or the listing was cut. `listingCut`: only the latter. */
export interface WorkspaceFileSearchResult {
  matches: WorkspaceFileMatch[];
  truncated: boolean;
  listingCut: boolean;
}

export interface WorkspaceFileMatch {
  path: string;
  relativePath: string;
  root: string;
  bytes: number;
}

/** A listed name that no permission check has seen yet. */
type Candidate = Omit<WorkspaceFileMatch, "bytes">;

type Listing = Awaited<ReturnType<typeof listFileNames>>;
type CachedListing = Listing & { at: number };

const listingCache = new Map<string, CachedListing>();
// Share one cold-cache walk per root across concurrent keystrokes.
const listingsInFlight = new Map<string, Promise<CachedListing>>();
// The search each search box is waiting for; the box's next one cancels it.
const running = new Map<string, AbortController>();

async function listRoot(nativeRoot: string, now: number, options: NonNullable<Parameters<typeof listFileNames>[2]>): Promise<Listing> {
  if (process.platform === "win32") return listFileNames(nativeRoot, MAX_FILES_PER_ROOT, options);
  // Cache resolved native roots: policy folding can merge separate stored names.
  const cached = listingCache.get(nativeRoot);
  if (cached && now - cached.at < LISTING_TTL_MS) return cached;
  const inFlight = listingsInFlight.get(nativeRoot);
  if (inFlight) return inFlight;
  // Not cancelled with the search that started it: the next keystroke's search uses the same walk.
  const walk = listFileNames(nativeRoot, MAX_FILES_PER_ROOT).then((listing) => {
    const entry = { ...listing, at: now };
    listingCache.set(nativeRoot, entry);
    return entry;
  }).finally(() => listingsInFlight.delete(nativeRoot));
  listingsInFlight.set(nativeRoot, walk);
  return walk;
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

type SearchArgs = {
  query: string;
  cwd: string;
  extraAllowed: readonly string[];
  /**
   * Search one folder instead of every root. The caller supplies the native paths it checked for containment. The folder itself is
   * walked, fresh each time, so the walk limit and the match cap apply to that folder alone (a large sibling cannot use
   * them up), a file created a moment ago is found, and only file names are matched.
   */
  folder?: { path: string; root: string };
  /** The search box that asks. Its next search cancels this one, which then finds nothing. */
  box?: string;
  now?: number;
} & ({ roots: readonly string[]; nativeRoots?: never } | { nativeRoots: readonly string[]; roots?: never });

export async function searchWorkspaceFiles(args: SearchArgs, withDrive = createWindowsDriveOperation()):
Promise<WorkspaceFileSearchResult> {
  const { box } = args;
  if (box === undefined) return search(args, withDrive);
  running.get(box)?.abort();
  const controller = new AbortController();
  running.set(box, controller);
  try {
    return await search(args, withDrive, controller.signal);
  } finally {
    if (running.get(box) === controller) running.delete(box);
  }
}

async function search(args: SearchArgs, withDrive: ReturnType<typeof createWindowsDriveOperation>, signal?: AbortSignal):
Promise<WorkspaceFileSearchResult> {
  const query = args.query.trim().toLowerCase();
  const now = args.now ?? Date.now();
  const scored: Array<{ score: number; match: Candidate }> = [];
  let listingCut = false;
  const isWindows = process.platform === "win32";
  const folder = args.folder;
  let walked: string | undefined;
  if (folder) {
    const root = isWindows ? folder.root : resolvePathForPolicy(folder.root);
    walked = isWindows ? folder.path : resolvePathForPolicy(folder.path);
    const listing = await listFileNames(walked, MAX_FILES_PER_ROOT, { withDrive, signal });
    listingCut = listing.truncated;
    for (const file of listing.files) {
      const score = rankByName(query, file.relativePath);
      if (score !== null) scored.push({ score, match: { ...file, root } });
    }
  } else {
    const roots = args.nativeRoots ?? (isWindows
      ? withDrive(() => withLocalityDecision(() => new Set(args.roots.map((root) => resolvePathForPolicy(root)))))
      : args.roots);
    for (const inputRoot of roots) {
      const root = isWindows ? inputRoot : resolvePathForPolicy(inputRoot);
      const listing = await listRoot(root, now, { withDrive, signal });
      listingCut ||= listing.truncated;
      for (const file of listing.files) {
        const score = rank(query, file.relativePath);
        if (score !== null) scored.push({ score, match: { ...file, root } });
      }
    }
  }
  scored.sort((a, b) =>
    a.score - b.score
    || a.match.relativePath.length - b.match.relativePath.length
    || a.match.relativePath.localeCompare(b.match.relativePath));
  // One more than is shown, so the hint that there is more rests on a file the user may see.
  const readable = await readableMatches(scored.map(({ match }) => match), MAX_MATCHES + 1, walked, args, withDrive, signal);
  return { matches: readable.slice(0, MAX_MATCHES), truncated: listingCut || readable.length > MAX_MATCHES, listingCut };
}

/**
 * The best `count` matches that a listing would not leave out and the read guard admits: the same answer read_file would
 * give. The listing holds unjudged names, so a file is judged here, both before its stat and after it.
 */
async function readableMatches(
  ranked: Candidate[],
  count: number,
  walked: string | undefined,
  args: { cwd: string; extraAllowed: readonly string[] },
  withDrive: ReturnType<typeof createWindowsDriveOperation>,
  signal: AbortSignal | undefined,
): Promise<WorkspaceFileMatch[]> {
  const isWindows = process.platform === "win32";
  const sizes = new Map<string, number>();
  let candidates = ranked;
  while (!signal?.aborted) {
    const picked = withDrive(() => withLocalityDecision(() => {
      const found = new Map<string, { candidate: Candidate; path: string }>();
      const judges = new Map([...new Set(candidates.map(({ root }) => root))].map(root => [root, createWalkJudge(walked ?? root)]));
      for (let next = 0; next < candidates.length && found.size < count; next += count) {
        const listed = candidates.slice(next, next + count).filter(({ path, root }) => judges.get(root)?.(path) === false);
        const verdicts = listed.length === 0 ? [] : assertReadableFilePaths(listed.map(({ path }) => path), args.cwd, args.extraAllowed);
        for (const [index, candidate] of listed.entries()) {
          const verdict = verdicts[index];
          if (found.size === count) break;
          if (!verdict?.ok) continue;
          const key = isWindows ? nativeMatchPath(verdict.resolved) : resolvePathForPolicy(candidate.path);
          if (found.has(key) || (isWindows && key !== nativeMatchPath(candidate.path))) continue;
          found.set(key, { candidate, path: isWindows ? verdict.resolved : candidate.path });
        }
      }
      return [...found.values()];
    }));
    const unknown = picked.filter(({ candidate }) => !sizes.has(candidate.path));
    if (unknown.length === 0) return picked.map(({ candidate, path }) => ({ ...candidate, path, bytes: sizes.get(candidate.path) ?? 0 }));
    // A file that is gone or cannot be statted leaves the list, and the next best one takes its place.
    const gone = new Set<Candidate>();
    await Promise.all(unknown.map(({ candidate }) =>
      stat(candidate.path).then(value => { sizes.set(candidate.path, value.size); }, () => { gone.add(candidate); })));
    if (gone.size > 0) candidates = candidates.filter(candidate => !gone.has(candidate));
  }
  return [];
}

export function clearWorkspaceFileSearchCache(): void {
  listingCache.clear();
  listingsInFlight.clear();
}
