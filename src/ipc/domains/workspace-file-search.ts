// Search current workspace roots by file name and judge every result right before it is returned.
import { stat } from "node:fs/promises";
import { dispatchFileListing, withLocalityDecision } from "../../shared/local-path-io.js";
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

interface WorkspaceFileMatch {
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
  let position = -1;
  for (let i = 0; i < needle.length; i++) {
    position = hay.indexOf(needle[i], position + 1);
    if (position < 0) return false;
  }
  return true;
}

/** File names only, for a search box scoped to one folder: a path-wide subsequence match would list files whose own name
 * has nothing to do with the query. Lower is better; null = no match. */
function rank(query: string, relativePath: string, namesOnly: boolean): number | null {
  if (query.length === 0) return relativePath.split("/").length;
  const rel = relativePath.toLowerCase();
  const start = rel.lastIndexOf("/") + 1;
  if (rel.startsWith(query, start)) return 0;
  if (rel.includes(query, start + 1)) return 1;
  if (namesOnly) return null;
  if (start > 0 && rel.includes(query)) return 2;
  if (isSubsequence(query, rel)) return 3;
  return null;
}

// Preserve listing order for locale-equivalent names. Only sort ties reached by
// the read guard, which may need to go past the visible limit to fill the page.
function* rankedMatches(scores: Map<number, Map<number, Candidate[]>>) {
  for (const [, lengths] of [...scores].sort(([a], [b]) => a - b)) {
    for (const [, group] of [...lengths].sort(([a], [b]) => a - b)) {
      yield* group.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    }
  }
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
  } catch (error) {
    if (controller.signal.aborted && error === controller.signal.reason) return { matches: [], truncated: false, listingCut: false };
    throw error;
  } finally {
    if (running.get(box) === controller) running.delete(box);
  }
}

async function search(args: SearchArgs, withDrive: ReturnType<typeof createWindowsDriveOperation>, signal?: AbortSignal):
Promise<WorkspaceFileSearchResult> {
  const query = args.query.trim().toLowerCase();
  const now = args.now ?? Date.now();
  let listingCut = false;
  const scores = new Map<number, Map<number, Candidate[]>>();
  const collect = (root: string, listing: Listing) => {
    listingCut ||= listing.truncated;
    for (const file of listing.files) {
      const score = rank(query, file.relativePath, !!args.folder);
      if (score === null) continue;
      const length = file.relativePath.length;
      let lengths = scores.get(score);
      if (!lengths) {
        lengths = new Map();
        scores.set(score, lengths);
      }
      const group = lengths.get(length);
      if (group) group.push({ ...file, root });
      else lengths.set(length, [{ ...file, root }]);
    }
  };
  const isWindows = process.platform === "win32";
  const folder = args.folder;
  let walked: string | undefined;
  if (folder) {
    const root = isWindows ? folder.root : resolvePathForPolicy(folder.root);
    walked = isWindows ? folder.path : resolvePathForPolicy(folder.path);
    collect(root, await listFileNames(walked, MAX_FILES_PER_ROOT, { withDrive, signal }));
  } else {
    const roots = args.nativeRoots ?? (isWindows
      ? withDrive(() => withLocalityDecision(() => new Set(args.roots.map((root) => resolvePathForPolicy(root)))))
      : args.roots);
    for (const inputRoot of roots) {
      const root = isWindows ? inputRoot : resolvePathForPolicy(inputRoot);
      collect(root, await listRoot(root, now, { withDrive, signal }));
    }
  }
  // One more than is shown, so the hint that there is more rests on a file the user may see.
  const readable = await readableMatches(rankedMatches(scores), MAX_MATCHES + 1, walked, args, withDrive, signal);
  return { matches: readable.slice(0, MAX_MATCHES), truncated: listingCut || readable.length > MAX_MATCHES, listingCut };
}

/**
 * The best `count` matches that a listing would not leave out and the read guard admits: the same answer read_file would
 * give. The listing holds unjudged names, so a file is judged here, both before its stat and after it.
 */
async function readableMatches(
  ranked: Iterator<Candidate>,
  count: number,
  walked: string | undefined,
  args: { cwd: string; extraAllowed: readonly string[] },
  withDrive: ReturnType<typeof createWindowsDriveOperation>,
  signal: AbortSignal | undefined,
): Promise<WorkspaceFileMatch[]> {
  const isWindows = process.platform === "win32";
  const sizes = new Map<string, number>();
  let candidates: Candidate[] = [];
  while (!signal?.aborted) {
    let head = candidates[0];
    if (!head) {
      const first = ranked.next();
      if (first.done) return [];
      head = first.value;
      candidates.push(head);
    }
    const matches = await dispatchFileListing(head.path, signal, withDrive, () => {
      const found = new Map<string, { candidate: Candidate; path: string }>();
      // Re-check permissions after every await. Reuse names, never earlier verdicts.
      const judges = new Map<string, ReturnType<typeof createWalkJudge>>();
      for (let next = 0; found.size < count; next += count) {
        while (candidates.length < next + count) {
          const item = ranked.next();
          if (item.done) break;
          candidates.push(item.value);
        }
        if (next >= candidates.length) break;
        const listed = candidates.slice(next, next + count).filter(({ path, root }) => {
          let judge = judges.get(root);
          if (!judge) {
            judge = createWalkJudge(walked ?? root);
            judges.set(root, judge);
          }
          return judge(path) === false;
        });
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
    }, async picked => {
      const unknown = picked.filter(({ candidate }) => !sizes.has(candidate.path));
      if (unknown.length === 0) return picked.map(({ candidate, path }) => ({ ...candidate, path, bytes: sizes.get(candidate.path) ?? 0 }));
      // A file that is gone or cannot be statted leaves the list, and the next best one takes its place.
      const gone = new Set<Candidate>();
      await Promise.all(unknown.map(({ candidate }) =>
        stat(candidate.path).then(value => { sizes.set(candidate.path, value.size); }, () => { gone.add(candidate); })));
      if (gone.size > 0) candidates = candidates.filter(candidate => !gone.has(candidate));
      return undefined;
    });
    if (matches) return signal?.aborted ? [] : matches;
  }
  return [];
}

export function clearWorkspaceFileSearchCache(): void {
  listingCache.clear();
  listingsInFlight.clear();
}
