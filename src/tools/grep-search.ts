import type { ChildProcess } from "node:child_process";
import { realpath, stat, type FileHandle } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { ToolExecutionResult } from "./base.js";
import { admissionDeniedFilePattern, createFilePathPolicy, createStageWorkspacesSkip, sensitiveFilePattern } from "./file-access-policy.js";
import { createSensitiveContentMatcher, isSensitiveContent, judgedPathNamesOpenedFile, KEY_MATERIAL_SCAN_BYTES } from "../permissions/sensitive-paths.js";
import { openSealedReadTarget, sealReadTargets, sealsHold, TargetIdentityChangedError, type TargetSeal } from "../permissions/target-seal.js";
import { buildSafeChildEnv } from "./safe-env.js";
import { resolvePinnedRipgrepExecutable } from "./ripgrep-executable.js";
import { forceKillManagedChildProcess, spawnManaged } from "../main/managed-child-processes.js";
import { closedByName, closedForReading, type SavedFileDenies } from "../permissions/rules/scoped-rule-matcher.js";
import { closedForReadingNotice } from "../shared/file-listing-text.js";
import { errorMessage } from "../shared/error-message.js";
import { admitLocalRoute, localFs, rethrowLocalityFailure, withLocalityDecision, withSharedLookups } from "../shared/local-path-io.js";

// Use only the pinned bundled search binary under an already-authorized root.
// Scheduled searches enumerate names and match only bytes read from authorized, identity-checked handles.
// Attended searches use a tree search to shortlist names and keep only results from the subsequent handle reads.

const GREP_DEFAULT_LIMIT = 200;
const GREP_MAX_LIMIT = 1_000;
const MAX_CONTEXT_LINES = 20;
/** Long lines (minified bundles) print a preview instead of the whole line. */
const MAX_LINE_COLUMNS = 500;
/** One output record can never exceed this; a longer one means rg broke its own column cap. */
const MAX_PENDING_RECORD_BYTES = 64 * 1024;
/** How much of a matching file the host reads at a time to hand it to the search. */
const BOUND_READ_CHUNK_BYTES = 64 * 1024;
/** Files opened, read or searched on their own at one time. */
const BOUND_SEARCHES_AHEAD = 8;
/** Attended: listed files judged and searched together, and how many such windows run at one time. */
const WINDOW_FILES = 64;
const WINDOWS_AHEAD = 2;
/**
 * Files and search pipes all attended searches of the process hold open together, so that many searches at once stay far
 * below a limit of 1,024: what one search's windows need, so a search that runs alone never waits.
 */
const DESCRIPTOR_LIMIT = WINDOWS_AHEAD * (WINDOW_FILES + BOUND_SEARCHES_AHEAD * 3);
/** One search takes at most this many bytes of joined files, so a file larger than half of it is mostly searched on its own. */
const JOINED_BYTES = KEY_MATERIAL_SCAN_BYTES;
/** How long one synchronous decision over several files may hold the main thread. */
const JUDGE_SLICE_MS = 20;
const MAX_STDERR_CHARS = 4_000;

export const GrepFilesInputSchema = z.object({
  pattern: z.string().min(1).describe(
    "Regular expression in ripgrep (Rust regex) syntax, e.g. `log.*Error` or `function\\s+\\w+`. "
      + "Escape regex metacharacters for literal text (`interface\\{\\}` finds `interface{}`).",
  ),
  path: z.string().min(1).optional().describe(
    "File or directory to search, absolute or relative to the session cwd. Defaults to the session cwd.",
  ),
  include: z.string().min(1).optional().describe(
    "Glob filter on file paths (ripgrep --glob), e.g. `*.ts`, `**/*.{ts,tsx}`, `src/**/test_*.py`.",
  ),
  type: z.string().regex(/^[A-Za-z0-9_+-]+$/).optional().describe(
    "ripgrep file type, e.g. `ts`, `py`, `rust`, `go`, `java`, `md`. Often faster than an include glob.",
  ),
  caseSensitive: z.boolean().default(true).describe("Set false for a case-insensitive search (ripgrep -i)."),
  outputMode: z.enum(["content", "files_with_matches", "count"]).default("content").describe(
    "`content` (default) returns matching lines with line numbers; `files_with_matches` returns only file paths; "
      + "`count` returns the number of matching lines per file.",
  ),
  context: z.number().int().min(0).max(MAX_CONTEXT_LINES).optional().describe(
    "Lines of context before and after each match (ripgrep -C). `content` mode only.",
  ),
  contextBefore: z.number().int().min(0).max(MAX_CONTEXT_LINES).optional().describe(
    "Lines of context before each match (ripgrep -B). `content` mode only.",
  ),
  contextAfter: z.number().int().min(0).max(MAX_CONTEXT_LINES).optional().describe(
    "Lines of context after each match (ripgrep -A). `content` mode only.",
  ),
  multiline: z.boolean().default(false).describe(
    "Let the pattern span lines and `.` match newlines (ripgrep -U --multiline-dotall).",
  ),
  limit: z.number().int().min(1).max(GREP_MAX_LIMIT).default(GREP_DEFAULT_LIMIT).describe(
    "Maximum entries to return: output lines in `content` mode, files in the other modes.",
  ),
  offset: z.number().int().min(0).default(0).describe(
    "Entries to skip before applying limit; pass the `nextOffset` of a truncated result to continue.",
  ),
});

export type GrepFilesInput = z.infer<typeof GrepFilesInputSchema>;

export const GREP_FILES_DESCRIPTION = [
  "Search file contents with ripgrep. Use this instead of running grep or rg through the shell.",
  "Searches hidden files except .git and skips protected paths. Attended runs respect .gitignore/.ignore files and filter binary files.",
  "Scheduled runs enumerate names without loading ignore files and skip potential private-key files by name.",
  "Pattern syntax is ripgrep's Rust regex (no lookaround or backreferences).",
  "outputMode: `content` (default) shows matching lines as `line: text` grouped by file, with optional context lines",
  "(`line- text`); `files_with_matches` lists paths only — cheapest when you just need where something occurs;",
  "`count` gives matching-line counts per file. Narrow with `path`, `include` (glob) or `type`.",
  "Results are sorted by path and paged by `limit`/`offset`; a truncated result says which offset to pass next.",
].join(" ");

/** Options the workload broker's legacy `file.grep` payload cannot carry. */
export function grepOptionsUnsupportedByBroker(input: GrepFilesInput): string[] {
  const unsupported: string[] = [];
  if (input.type !== undefined) unsupported.push("type");
  if (input.outputMode !== "content") unsupported.push("outputMode");
  if (input.context !== undefined) unsupported.push("context");
  if (input.contextBefore !== undefined) unsupported.push("contextBefore");
  if (input.contextAfter !== undefined) unsupported.push("contextAfter");
  if (input.multiline) unsupported.push("multiline");
  if (input.offset !== 0) unsupported.push("offset");
  return unsupported;
}

class RipgrepUnavailableError extends Error {
  constructor() {
    super(
      "grep_files is unavailable: the bundled ripgrep executable is missing for this platform. "
        + "Reinstall Ave; the search engine ships inside the @vscode/ripgrep platform package.",
    );
    this.name = "RipgrepUnavailableError";
  }
}

export function resolveBundledRipgrep(): string {
  return resolvePinnedRipgrepExecutable(() => new RipgrepUnavailableError());
}

/**
 * The search over the tree: it lists, in path order, the files whose contents match, with their counts in count mode, so
 * that the files listed are the ones it would count (none for a binary file it finds in a folder). Only their names are
 * used.
 */
export function buildRipgrepArgs(root: string, input: GrepFilesInput, listOnly = false): string[] {
  const args = [
    // Ignore user search configuration so flags such as --pre cannot execute arbitrary programs.
    "--no-config",
    "--color=never",
    "--hidden",
    "--glob=!.git",
    "--sort=path",
    // A single-file root would otherwise print records without the path.
    "--with-filename",
    "--null",
    "--line-buffered",
  ];
  if (!listOnly) pushMatchArgs(args, input);
  if (input.include !== undefined) args.push(`--glob=${input.include}`);
  if (input.type !== undefined) args.push(`--type=${input.type}`);
  // Ignore files contain data too. Scheduled traversal uses only names and caller-supplied filters.
  if (listOnly) return [...args, "--files", "--no-ignore", "--", root];
  args.push(input.outputMode === "count" ? "--count" : "--files-with-matches");
  // Delimit patterns and paths so leading hyphens cannot become flags.
  args.push("--regexp", input.pattern, "--", root);
  return args;
}

/** The search over one file's bytes, which the host reads and writes to its standard input. */
function buildRipgrepStdinArgs(input: GrepFilesInput): string[] {
  const args = ["--no-config", "--color=never"];
  pushMatchArgs(args, input);
  switch (input.outputMode) {
    case "files_with_matches":
      args.push("--quiet");
      break;
    case "count":
      args.push("--count");
      break;
    case "content":
      args.push(
        "--no-heading",
        "--line-number",
        `--max-columns=${MAX_LINE_COLUMNS}`,
        "--max-columns-preview",
      );
      if (input.context !== undefined) args.push(`--context=${input.context}`);
      if (input.contextBefore !== undefined) args.push(`--before-context=${input.contextBefore}`);
      if (input.contextAfter !== undefined) args.push(`--after-context=${input.contextAfter}`);
      break;
  }
  // `-` is standard input; the pattern is delimited so a leading hyphen cannot become a flag.
  args.push("--regexp", input.pattern, "--", "-");
  return args;
}

/** The search over several files' bytes joined on standard input: only the line numbers are needed unless lines are shown. */
function buildRipgrepJoinedArgs(input: GrepFilesInput): string[] {
  if (input.outputMode === "content") return buildRipgrepStdinArgs(input);
  const args = ["--no-config", "--color=never"];
  pushMatchArgs(args, input);
  args.push("--no-heading", "--line-number", "--max-columns=1", "--regexp", input.pattern, "--", "-");
  return args;
}

/**
 * Whether each line matches or not by itself, whatever stands before and after it, so that files can be joined for one
 * search. A pattern that may name the start or end of the text (`\A`, `\z`, or `^`/`$` with the `m` flag off) or change what
 * ends a line (`R`) is kept apart; reading too much into a pattern only costs the joining.
 */
function matchesLineByLine(input: GrepFilesInput): boolean {
  return !input.multiline && !/\\[Az]|\(\?[^:)]*[mR]/u.test(input.pattern);
}

/** What makes a line match, the same in both searches. */
function pushMatchArgs(args: string[], input: GrepFilesInput): void {
  if (!input.caseSensitive) args.push("--ignore-case");
  if (input.multiline) args.push("--multiline", "--multiline-dotall");
}

type ContentLine = { readonly line: number; readonly kind: "match" | "context"; readonly text: string };
type GrepEntry =
  | { readonly kind: "line"; readonly path: string; readonly value: ContentLine }
  | { readonly kind: "gap"; readonly path: string }
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "count"; readonly path: string; readonly count: number };

/** One output record of the search over one file's bytes, shown under `path`. */
function parseBoundRecord(record: string, mode: GrepFilesInput["outputMode"], path: string): GrepEntry | null {
  if (mode === "content" && record === "--") return { kind: "gap", path: "" };
  if (mode === "count") {
    const count = Number(record);
    return record.length > 0 && Number.isSafeInteger(count) && count > 0 ? { kind: "count", path, count } : null;
  }
  if (mode !== "content") return null;
  const parsed = /^(\d+)([:-])/.exec(record);
  if (!parsed) return null;
  return {
    kind: "line",
    path,
    value: {
      line: Number(parsed[1]),
      kind: parsed[2] === ":" ? "match" : "context",
      text: record.slice(parsed[0].length).replace(/\r$/, ""),
    },
  };
}

interface RipgrepRun {
  readonly entries: GrepEntry[];
  readonly more: boolean;
  readonly exitCode: number | null;
  readonly stderr: string;
}

type CandidateAuthorization = (lexical: string, runtimePath: string, signal?: AbortSignal) => boolean | Promise<boolean>;

// A grep result path is inside the admitted secret root when it equals the root
// or sits beneath it at a separator boundary. ripgrep echoes result paths under
// the search root in the root's own spelling, so on win32 both carry backslashes
// — fold `\` to `/` there before comparing. Fold ONLY on win32: on POSIX a
// backslash is a legal filename byte, not a separator, so folding it would admit
// a sibling literally named `.ssh\id_rsa` into the `.ssh` root. Case is NOT
// folded on either platform: ripgrep preserves the root's case, and case-folding
// would widen a per-directory case-sensitive admission (`.ssh` must not admit
// `.SSH`). The `root + "/"` boundary keeps a prefix-sharing sibling (`.ssh-other`)
// out; a trailing-separator root yields a `//` boundary and so admits nothing.
export function isWithinAdmittedRoot(
  entryPath: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const fold = (p: string): string => (platform === "win32" ? p.replace(/\\/g, "/") : p);
  const foldedRoot = fold(root);
  const foldedPath = fold(entryPath);
  return foldedPath === foldedRoot || foldedPath.startsWith(foldedRoot + "/");
}

/**
 * Whether the real path `entryPath` is the real path `root` or lies beneath it. Both come from realpath, so they share
 * case and spelling; on win32 `\\` is folded to `/` as in `isWithinAdmittedRoot`. A root that ends in a separator (a
 * filesystem or drive root) is its own boundary, and any other is followed by one, so a sibling sharing its name's prefix
 * stays outside.
 */
export function liesUnderRealRoot(entryPath: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const fold = (p: string): string => (platform === "win32" ? p.replace(/\\/g, "/") : p);
  const foldedRoot = fold(root);
  const foldedPath = fold(entryPath);
  const boundary = foldedRoot.endsWith("/") ? foldedRoot : `${foldedRoot}/`;
  return foldedPath === foldedRoot || foldedPath.startsWith(boundary);
}

/**
 * Search under `root` with entries for at most `offset + limit + 1` results. The tree search names the matching files in
 * path order; each one that the path policy admits is then searched again on bytes the host read itself
 * (`searchBoundFile`), and only those results are kept.
 */
async function runRipgrep(
  executable: string,
  root: string,
  cwd: string,
  windowsRealRoot: string | undefined,
  input: GrepFilesInput,
  signal: AbortSignal | undefined,
  seal?: TargetSeal,
  explicitSecretRoot?: string,
  authorizeCandidate?: CandidateAuthorization,
  closedBy?: SavedFileDenies,
): Promise<RipgrepRun> {
  signal?.throwIfAborted();
  const wanted = input.offset + input.limit + 1;
  // Every file read lies under the real root: the tree search does not follow links, so only a path changed after it listed
  // the file can lead out. An explicitly searched secret root admits what lies beneath it, judged on real paths too.
  const realRoot = authorizeCandidate === undefined
    ? windowsRealRoot ?? seal?.pathFor?.(root) ?? await realpath(resolve(cwd, root))
    : sealedReadPath(root, seal);
  if (authorizeCandidate !== undefined) {
    const approved = await authorizeCandidate(root, realRoot, signal);
    signal?.throwIfAborted();
    if (approved !== true) return { entries: [], more: false, exitCode: 1, stderr: "" };
    seal?.verify();
  }
  const listOnly = authorizeCandidate !== undefined;
  // Names-only traversal never compiles the pattern. Validate with empty stdin before enumerating any candidates.
  if (listOnly) {
    await searchStdin(executable, buildRipgrepStdinArgs(input), [], cwd, () => "none", signal);
    signal?.throwIfAborted();
    seal?.verify();
  }
  const explicitRealRoot = explicitSecretRoot === undefined ? undefined : realRoot;
  const policy = createFilePathPolicy("read", { keyMaterialByName: authorizeCandidate !== undefined });
  const skip = createStageWorkspacesSkip(windowsRealRoot === undefined ? realRoot : root);
  const roots: BoundSearchRoots = windowsRealRoot === undefined
    ? { real: realRoot, explicit: explicitRealRoot, skip }
    : { real: realRoot, lexical: root, skip };
  const listing: ListingState = { exitCode: null, stderr: "" };
  // A few windows are searched ahead of the one whose results are taken next; they are cancelled once enough are found.
  const searches = new AbortController();
  const files = listedFiles(executable, buildRipgrepArgs(root, input, listOnly), cwd, searches.signal, listing,
    !listOnly && input.outputMode === "count");
  const forward = (): void => searches.abort(signal?.reason);
  signal?.addEventListener("abort", forward, { once: true });
  const ahead: Promise<GrepEntry[]>[] = [];
  const entries: GrepEntry[] = [];
  let counted = 0;
  const search: BoundSearch = { executable, cwd, input, needed: wanted, roots, policy, closedBy, signal: searches.signal };
  const searchWindow = (paths: string[]): Promise<GrepEntry[]> => authorizeCandidate === undefined
    ? withDescriptors(paths.length + Math.min(paths.length, BOUND_SEARCHES_AHEAD) * 3, searches.signal, () => searchListedFiles(search, paths, seal, explicitSecretRoot))
    : searchScheduledFile(search, paths[0] ?? "", seal, authorizeCandidate);
  const [windowFiles, windowsAhead] = listOnly ? [1, BOUND_SEARCHES_AHEAD] : [WINDOW_FILES, WINDOWS_AHEAD];
  let waiting: string[] = [];
  let listed = false;
  let listingFailure: Error | undefined;
  let notifyChange: () => void = () => {};
  let changed = new Promise<void>(resolveChange => { notifyChange = resolveChange; });
  const notify = (): void => {
    notifyChange();
    changed = new Promise<void>(resolveChange => { notifyChange = resolveChange; });
  };
  searches.signal.addEventListener("abort", notify, { once: true });
  // A window takes what is listed by now and never waits for more, so a ready page never waits for the rest of the tree.
  const startWindows = (): void => {
    while (waiting.length > 0 && ahead.length < windowsAhead && !searches.signal.aborted) {
      // Each shown file is at least one result, so a window needs few more files than results are still wanted.
      const size = Math.min(windowFiles, Math.max(BOUND_SEARCHES_AHEAD, wanted - counted));
      const window = searchWindow(waiting.slice(0, size));
      waiting = waiting.slice(size);
      // A search cancelled after enough results were found settles with nobody waiting for it.
      window.catch(() => {});
      ahead.push(window);
      notify();
    }
  };
  // The names of one output chunk arrive one by one; they start together.
  let starting = false;
  const startSoon = (): void => {
    if (starting) return;
    starting = true;
    void nextTurn().then(() => {
      starting = false;
      startWindows();
    });
  };
  const producer = (async (): Promise<void> => {
    try {
      for await (const path of files) {
        while (waiting.length >= windowFiles) {
          searches.signal.throwIfAborted();
          await changed;
        }
        searches.signal.throwIfAborted();
        waiting.push(path);
        startSoon();
      }
    } catch (error) {
      listingFailure = error instanceof Error ? error : new Error(String(error));
    } finally {
      listed = true;
      notify();
    }
  })();
  try {
    while (ahead.length > 0 || waiting.length > 0 || !listed) {
      startWindows();
      const next = ahead[0];
      if (next === undefined) {
        // After a stop nothing starts any more, so there is nothing to wait for.
        searches.signal.throwIfAborted();
        await changed;
        continue;
      }
      const found = await next;
      signal?.throwIfAborted();
      ahead.shift();
      startWindows();
      notify();
      for (const entry of found) {
        entries.push(entry);
        if (entry.kind === "gap") continue;
        // Every non-gap record is one entry: a line in content mode, a file otherwise.
        counted += 1;
        if (counted >= wanted) return { entries, more: true, exitCode: 0, stderr: listing.stderr.trim() };
      }
    }
    if (listingFailure !== undefined) throw listingFailure;
    return { entries, more: false, exitCode: listing.exitCode, stderr: listing.stderr.trim() };
  } finally {
    searches.abort(new Error("grep_files has the results it needs."));
    await producer;
    await Promise.allSettled(ahead);
    await files.return(undefined);
    signal?.removeEventListener("abort", forward);
  }
}

let freeDescriptors = DESCRIPTOR_LIMIT;
const descriptorQueue: { count: number; start: () => void }[] = [];

function startQueued(): void {
  for (let next = descriptorQueue[0]; next && next.count <= freeDescriptors; next = descriptorQueue[0]) {
    descriptorQueue.shift();
    freeDescriptors -= next.count;
    next.start();
  }
}

/** Runs `task` once `count` descriptors are free, first come first served. A task never asks for more while it runs. */
async function withDescriptors<T>(count: number, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  await new Promise<void>((resolveTurn, reject) => {
    const leave = (): void => {
      descriptorQueue.splice(descriptorQueue.indexOf(turn), 1);
      reject(signal.reason);
      startQueued();
    };
    const turn = { count, start: () => { signal.removeEventListener("abort", leave); resolveTurn(); } };
    signal.addEventListener("abort", leave, { once: true });
    descriptorQueue.push(turn);
    startQueued();
  });
  try { return await task(); }
  finally {
    freeDescriptors += count;
    startQueued();
  }
}

/** The piped streams of a search child, which a child spawned with pipes always has; one without them is stopped. */
function pipedStreams(child: ChildProcess): { stdin: Writable | null; stdout: Readable; stderr: Readable } {
  // With no descriptor left Node returns a child without streams or a pid and reports the failed start later.
  if (!child.stdout || !child.stderr) {
    child.once("error", () => {});
    if (child.pid !== undefined) void forceKillManagedChildProcess(child, "grep-files-stop");
    throw new Error("grep_files could not start ripgrep: its pipes could not be opened (too many open files?).");
  }
  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr };
}

interface ListingState {
  exitCode: number | null;
  stderr: string;
}

function searchCompletedNormally(child: ChildProcess, code: number | null, endedBy: NodeJS.Signals | null, hasMatches: boolean): boolean {
  return !child.killed && endedBy === null && (code === 0 || (code === 1 && !hasMatches));
}

function searchExitFailure(code: number | null, endedBy: NodeJS.Signals | null, diagnostics: string): Error {
  return new Error(`grep_files failed: ${diagnostics.trim() || (endedBy ? `ripgrep ended by ${endedBy}` : `ripgrep exited with code ${String(code)}`)}`);
}

/**
 * The paths the tree search lists, in its order; with `counted`, each is followed by its count, which is dropped. Stopping
 * early stops the search; its exit code and errors land in `state`.
 */
async function* listedFiles(
  executable: string,
  args: string[],
  cwd: string,
  signal: AbortSignal | undefined,
  state: ListingState,
  counted: boolean,
): AsyncGenerator<string> {
  const child = spawnManaged(executable, args, {
    cwd,
    env: buildSafeChildEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }, { label: "grep-files-ripgrep" });
  const { stdout, stderr } = pipedStreams(child);
  let startFailure: Error | undefined;
  const closed = new Promise<{ code: number | null; endedBy: NodeJS.Signals | null }>((resolveClose) => {
    child.once("close", (code, endedBy) => resolveClose({ code, endedBy }));
  });
  child.once("error", (error) => {
    startFailure ??= new Error(`grep_files could not start ripgrep: ${error.message}`);
  });
  stderr.on("data", (chunk: Buffer) => {
    if (state.stderr.length < MAX_STDERR_CHARS) state.stderr += chunk.toString("utf8").slice(0, MAX_STDERR_CHARS - state.stderr.length);
  });
  let aborted: Error | undefined;
  const onAbort = (): void => {
    aborted = signal?.reason instanceof Error ? signal.reason : new Error("grep_files was cancelled.");
    void forceKillManagedChildProcess(child, "grep-files-stop");
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder("utf-8");
  let pending = "";
  let finished = false;
  let hasMatches = false;
  try {
    for await (const chunk of stdout) {
      pending += decoder.decode(chunk as Buffer, { stream: true });
      for (let index = pending.indexOf("\0"); index !== -1; index = pending.indexOf("\0")) {
        // A path ends at its NUL; its count, when there is one, at the next newline.
        const end = counted ? pending.indexOf("\n", index + 1) : index;
        if (end === -1) break;
        const path = pending.slice(0, index);
        pending = pending.slice(end + 1);
        if (path.length > 0) {
          hasMatches = true;
          yield path;
        }
      }
      if (pending.length > MAX_PENDING_RECORD_BYTES) throw new Error("grep_files: ripgrep produced an unbounded output record.");
    }
    pending += decoder.decode();
    const { code, endedBy } = await closed;
    state.exitCode = code;
    if (aborted) throw aborted;
    if (startFailure) throw startFailure;
    // An ordinary listing error can retain diagnosed partial results; termination cannot become a completed search.
    const partial = code === 2 && endedBy === null && !child.killed;
    if (!partial && !searchCompletedNormally(child, code, endedBy, hasMatches || pending.length > 0)) {
      throw searchExitFailure(code, endedBy, state.stderr);
    }
    finished = true;
    const last = counted && pending.includes("\0") ? pending.slice(0, pending.indexOf("\0")) : pending;
    if (last.length > 0) yield last;
  } finally {
    if (!finished) await forceKillManagedChildProcess(child, "grep-files-stop");
    await closed;
    signal?.removeEventListener("abort", onAbort);
  }
}

type BoundSearchRoots = {
  readonly real: string;
  readonly skip: (path: string) => boolean;
} & ({ readonly lexical: string } | { readonly lexical?: undefined; readonly explicit: string | undefined });

/** Scheduled comparisons use the native spelling recorded with the read identity. */
function sealedReadPath(operand: string, seal: TargetSeal | undefined): string {
  const path = seal?.pathFor?.(operand);
  if (path === undefined || seal?.assertOpenedRead === undefined) throw new TargetIdentityChangedError();
  return path;
}

interface BoundSearch {
  readonly executable: string;
  readonly cwd: string;
  readonly input: GrepFilesInput;
  /** Entries one file gives at most. */
  readonly needed: number;
  readonly roots: BoundSearchRoots;
  readonly policy: ReturnType<typeof createFilePathPolicy>;
  readonly closedBy: SavedFileDenies | undefined;
  readonly signal: AbortSignal;
}

/** A listed file on its real path; `explicit` when an explicitly searched secret root admits it. */
interface JudgedFile { readonly path: string; readonly judged: string; readonly explicit: boolean }
interface OpenedFile extends JudgedFile { readonly handle: FileHandle; readonly opened: BigIntStats }

/**
 * The path rules for files judged in one decision: every rule is asked for every path, once per spelling, and what the
 * searched root itself answers is asked once.
 */
function pathRules({ cwd, roots, policy, closedBy }: BoundSearch) {
  const once = <T>(ask: (path: string) => T): (path: string) => T => {
    const answers = new Map<string, T>();
    return path => {
      if (!answers.has(path)) answers.set(path, ask(path));
      return answers.get(path) as T;
    };
  };
  const denied = once(path => policy.admissionDenied(path) !== null);
  const sensitive = once(path => policy.sensitive(path) !== null);
  const skipped = once(roots.skip);
  const closing = withLocalityDecision(() => closedForReading(closedBy));
  const closed = once(path => closing?.(resolve(cwd, path)) !== undefined);
  const realRoot = once(path => localFs.realpath(admitLocalRoute(resolve(cwd, path)).verdict));
  const refuses = (path: string, explicit: boolean, located = path): boolean => denied(path) || (!explicit && sensitive(path)) || skipped(located) || closed(path);
  return {
    refuses,
    sensitive,
    /** Windows: where the listed `path` leads now, when that lies under the searched root and no rule refuses it. */
    locate(path: string, lexicalRoot: string): JudgedFile | undefined {
      const root = realRoot(lexicalRoot);
      const judged = localFs.realpath(admitLocalRoute(resolve(cwd, path)).verdict);
      if (root !== roots.real || !liesUnderRealRoot(judged, root)) return undefined;
      const explicit = isWithinAdmittedRoot(judged, root) && sensitive(lexicalRoot);
      return refuses(judged, explicit) ? undefined : { path, judged, explicit };
    },
  };
}

/**
 * Judges each item, several in one decision for as long as `JUDGE_SLICE_MS` allows, with a pause between decisions.
 * `prepare` runs once per decision. When a decision fails, its items are judged again one by one, so a failure stays with
 * the item it belongs to.
 */
async function judgeTogether<T, R>(items: readonly T[], prepare: () => (item: T) => R, signal: AbortSignal): Promise<R[]> {
  const results: R[] = [];
  while (results.length < items.length) {
    if (results.length > 0) await nextTurn();
    signal.throwIfAborted();
    const rest = items.slice(results.length);
    let tried = 0;
    try {
      results.push(...withSharedLookups(() => {
        const until = performance.now() + JUDGE_SLICE_MS;
        const judge = prepare();
        const judged: R[] = [];
        for (const item of rest) {
          tried += 1;
          judged.push(judge(item));
          if (performance.now() >= until) break;
        }
        return judged;
      }));
    } catch {
      for (const item of rest.slice(0, Math.max(1, tried))) results.push(withLocalityDecision(() => prepare()(item)));
    }
  }
  return results;
}

/** Runs `task` for every item, `BOUND_SEARCHES_AHEAD` at a time, and waits for all of them before a failure is thrown. */
async function forEachAhead<T>(items: readonly T[], task: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(BOUND_SEARCHES_AHEAD, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await task(items[index] as T, index);
    }
  });
  const failed = (await Promise.allSettled(workers)).find(outcome => outcome.status === "rejected");
  if (failed) throw failed.reason;
}

/** The listed files the rules admit, each judged as listed and then on its real path, which must lie under the searched root's. */
async function judgeListedFiles(search: BoundSearch, paths: readonly string[], rootSeal: TargetSeal | undefined, explicitSecretRoot: string | undefined): Promise<JudgedFile[]> {
  const { cwd, roots, signal } = search;
  const lexicalRoot = roots.lexical;
  const prepare = () => {
    rootSeal?.verify();
    return pathRules(search);
  };
  if (lexicalRoot !== undefined) {
    const judged = await judgeTogether(paths, () => {
      const rules = prepare();
      return (path: string) => withLocalityDecision(() => {
        // Check every result path: the search engine does not know the host's sensitive-path floor.
        if (rules.refuses(path, isWithinAdmittedRoot(path, lexicalRoot) && rules.sensitive(lexicalRoot), resolve(cwd, path))) return undefined;
        try { return rules.locate(path, lexicalRoot); }
        catch (error) { rethrowLocalityFailure(error); return undefined; }
      });
    }, signal);
    return judged.filter(file => file !== undefined);
  }
  const admitted = await judgeTogether(paths, () => {
    const rules = prepare();
    return (path: string) => withLocalityDecision(() =>
      !rules.refuses(path, explicitSecretRoot !== undefined && isWithinAdmittedRoot(path, explicitSecretRoot), resolve(cwd, path)));
  }, signal);
  const located: (JudgedFile | undefined)[] = [];
  await forEachAhead(paths.filter((_, index) => admitted[index]), async (path, index) => {
    const judged = await realpath(resolve(cwd, path)).catch(() => undefined);
    if (judged === undefined || !liesUnderRealRoot(judged, roots.real)) return;
    located[index] = { path, judged, explicit: roots.explicit !== undefined && isWithinAdmittedRoot(judged, roots.explicit) };
  });
  const found = located.filter(file => file !== undefined);
  const refused = await judgeTogether(found, () => {
    const rules = pathRules(search);
    return (file: JudgedFile) => withLocalityDecision(() => {
      try { return rules.refuses(file.judged, file.explicit); }
      catch (error) { rethrowLocalityFailure(error); return true; }
    });
  }, signal);
  return found.filter((_, index) => !refused[index]);
}

/**
 * The results for files the tree search listed, in its order. Each file is judged on its real path, opened without
 * following a link in its last name where the platform can, and read only through that one handle; small files are then
 * joined for one search of standard input. A file's results count only if, once the reading is done, its real path passes
 * every rule again and still names the file that was read; a file that fails that, no longer matches, or cannot be read
 * gives none.
 */
async function searchListedFiles(search: BoundSearch, paths: string[], rootSeal: TargetSeal | undefined, explicitSecretRoot: string | undefined): Promise<GrepEntry[]> {
  const judged = await judgeListedFiles(search, paths, rootSeal, explicitSecretRoot);
  const files: (OpenedFile | undefined)[] = judged.map(() => undefined);
  const results: GrepEntry[][] = judged.map(() => []);
  const handles: FileHandle[] = [];
  try {
    await forEachAhead(judged, async (file, index) => {
      if (search.signal.aborted) return;
      let handle: FileHandle;
      try { handle = await openSealedReadTarget(file.judged); }
      catch (error) {
        // A file that vanished or refuses to open gives no result; too many open files says nothing about this one.
        if (["EMFILE", "ENFILE"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        return;
      }
      handles.push(handle);
      const opened = await handle.stat({ bigint: true });
      if (opened.isFile()) files[index] = { ...file, handle, opened };
    });
    search.signal.throwIfAborted();
    const alone: number[] = [];
    let joined: number[] = [];
    let bytes = 0;
    const searchJoined = async (): Promise<void> => {
      const group = joined;
      joined = [];
      bytes = 0;
      if (group.length > 1) alone.push(...await searchJoinedFiles(search, files, group, results));
      else alone.push(...group);
    };
    const joins = matchesLineByLine(search.input);
    for (const [index, file] of files.entries()) {
      if (file === undefined) continue;
      if (!joins || file.opened.size > KEY_MATERIAL_SCAN_BYTES) {
        alone.push(index);
        continue;
      }
      if (bytes + Number(file.opened.size) > JOINED_BYTES) await searchJoined();
      joined.push(index);
      bytes += Number(file.opened.size);
    }
    await searchJoined();
    alone.sort((left, right) => left - right);
    // When lines are shown the first file can fill the page, so it goes first by itself.
    let count = search.input.outputMode === "content" ? 1 : BOUND_SEARCHES_AHEAD;
    for (let start = 0; start < alone.length; start += count, count = BOUND_SEARCHES_AHEAD) {
      // Everything before the next file is searched by now; nothing after it is shown once that gives enough.
      if (results.slice(0, alone[start]).flat().filter(entry => entry.kind !== "gap").length >= search.needed) break;
      await searchFilesAlone(search, files, alone.slice(start, start + count), results);
    }
    return results.flat();
  } finally {
    await Promise.all(handles.map(handle => handle.close()));
  }
}

/** After the reading, in a fresh decision: whether the file's path passes every rule again and names the file that was read. */
function stillNamesOpenedFile(search: BoundSearch, rules: ReturnType<typeof pathRules>, file: OpenedFile): boolean {
  const { roots } = search;
  return withLocalityDecision(() => {
    if (roots.lexical !== undefined) {
      const current = rules.locate(file.path, roots.lexical);
      if (current === undefined || current.judged !== file.judged || (file.explicit && !current.explicit)) return false;
    }
    return judgedPathNamesOpenedFile(file.judged, file.opened);
  });
}

/**
 * Search the files at `group` together and put each one's entries in `results`. Returns the ones that must be searched on
 * their own: a file that grew too large, or whose bytes the engine would not read as plain lines.
 */
async function searchJoinedFiles(search: BoundSearch, files: readonly (OpenedFile | undefined)[], group: readonly number[], results: GrepEntry[][]): Promise<number[]> {
  const read: (OpenedFile & { index: number; content: Buffer; text: Buffer } | undefined)[] = [];
  const alone: number[] = [];
  await forEachAhead(group, async (index, position) => {
    const file = files[index];
    if (file === undefined) return;
    search.signal.throwIfAborted();
    const content = await readWhole(file.handle, Number(file.opened.size));
    const text = content && plainLines(content);
    if (content === undefined || text === undefined) alone.push(index);
    else read[position] = { ...file, index, content, text };
  });
  const joined = read.filter(file => file !== undefined);
  const found = await searchJoinedBytes(search, joined.map(file => file.text));
  const matching = joined.map((file, position) => ({ file, records: found[position] ?? [], size: 0 })).filter(({ records }) => records.length > 0);
  await forEachAhead(matching, async item => { item.size = Number((await item.file.handle.stat({ bigint: true })).size); });
  const shown = await judgeTogether(matching, () => {
    const rules = pathRules(search);
    const sensitiveContent = createSensitiveContentMatcher();
    return ({ file, size }: (typeof matching)[number]) =>
      (file.explicit || sensitiveContent(file.judged, file.content, size) === null) && stillNamesOpenedFile(search, rules, file);
  }, search.signal);
  for (const [position, { file, records }] of matching.entries()) {
    if (shown[position]) results[file.index] = joinedEntries(records, search.input, file.path, search.needed);
  }
  return alone;
}

/** The whole file from its start, or nothing when it holds more than one joined file may. */
async function readWhole(handle: FileHandle, expected: number): Promise<Buffer | undefined> {
  // One byte beyond the expected size shows the end of the file with the same read.
  let buffer = Buffer.allocUnsafe(expected + 1);
  let filled = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
    if (bytesRead === 0) return buffer.subarray(0, filled);
    filled += bytesRead;
    if (filled > KEY_MATERIAL_SCAN_BYTES) return undefined;
    if (filled === buffer.length) buffer = Buffer.concat([buffer, Buffer.allocUnsafe(BOUND_READ_CHUNK_BYTES)]);
  }
}

/** The file's text as the engine reads it, without its UTF-8 mark; nothing when it holds a NUL or another encoding's mark. */
function plainLines(content: Buffer): Buffer | undefined {
  const text = content.length >= 3 && content.readUIntBE(0, 3) === 0xefbbbf ? content.subarray(3) : content;
  const mark = text.length >= 2 ? text.readUInt16BE(0) : 0;
  if (mark === 0xfeff || mark === 0xfffe || mark === 0xefbb || text.includes(0)) return undefined;
  return text;
}

async function searchJoinedBytes(search: BoundSearch, texts: readonly Buffer[]): Promise<ContentLine[][]> {
  const found: ContentLine[][] = texts.map(() => []);
  const chunks: Buffer[] = [];
  // The joined line number at which each file ends.
  const ends: number[] = [];
  let lines = 0;
  for (const text of texts) {
    for (let at = text.indexOf(10); at !== -1; at = text.indexOf(10, at + 1)) lines += 1;
    if (text.length > 0) chunks.push(text);
    if (text.length > 0 && text[text.length - 1] !== 10) {
      chunks.push(Buffer.from("\n"));
      lines += 1;
    }
    ends.push(lines);
  }
  if (lines === 0) return found;
  let position = 0;
  let matches = 0;
  await searchStdin(search.executable, buildRipgrepJoinedArgs(search.input), chunks, search.cwd, record => {
    const entry = parseBoundRecord(record, "content", "");
    if (entry?.kind !== "line") return "none";
    while (position < ends.length && entry.value.line > (ends[position] ?? 0)) {
      position += 1;
      matches = 0;
    }
    const start = position === 0 ? 0 : ends[position - 1] ?? 0;
    // A file that has given enough matches needs no more records.
    // Only the number of a count's records is used, so they all share the first one.
    if (search.input.outputMode === "count") found[position]?.push(found[position]?.[0] ?? entry.value);
    else if (matches < search.needed) found[position]?.push({ ...entry.value, line: entry.value.line - start });
    if (entry.value.kind === "match") matches += 1;
    return "result";
  }, search.signal);
  return found;
}

/**
 * One file's entries from its records in a joined search. Context reaches over the edge of a file there, so a context line
 * is kept only when one of the file's own matches asks for it, and the gaps are found again.
 */
function joinedEntries(records: readonly ContentLine[], input: GrepFilesInput, path: string, needed: number): GrepEntry[] {
  const matches = records.filter(record => record.kind === "match");
  if (matches.length === 0) return [];
  if (input.outputMode === "files_with_matches") return [{ kind: "file", path }];
  if (input.outputMode === "count") return [{ kind: "count", path, count: matches.length }];
  const before = input.contextBefore ?? input.context ?? 0;
  const after = input.contextAfter ?? input.context ?? 0;
  const entries: GrepEntry[] = [];
  let next = 0;
  let previousMatch = Number.NEGATIVE_INFINITY;
  let previousLine: number | undefined;
  let counted = 0;
  for (const value of records) {
    if (value.kind === "match") {
      previousMatch = value.line;
      next += 1;
    } else if (value.line - previousMatch > after && (matches[next]?.line ?? Number.POSITIVE_INFINITY) - value.line > before) continue;
    if (before + after > 0 && previousLine !== undefined && value.line !== previousLine + 1) entries.push({ kind: "gap", path: "" });
    entries.push({ kind: "line", path, value });
    previousLine = value.line;
    counted += 1;
    if (counted >= needed) break;
  }
  return entries;
}

/** The results for one file a scheduled search listed: authorized before it is opened, and sealed until its results count. */
async function searchScheduledFile(search: BoundSearch, path: string, rootSeal: TargetSeal | undefined, authorizeCandidate: CandidateAuthorization): Promise<GrepEntry[]> {
  const { cwd, roots, signal } = search;
  if (withLocalityDecision(() => {
    rootSeal?.verify();
    const rules = pathRules(search);
    return rules.refuses(path, false, resolve(cwd, path));
  })) return [];
  let judged: string;
  let explicit = false;
  let handle: FileHandle;
  let candidateSeal: TargetSeal;
  try {
    const operand = resolve(cwd, path);
    candidateSeal = rootSeal?.assertOpenedRead && rootSeal.pathFor?.(operand) !== undefined ? rootSeal : sealReadTargets([operand]);
    if (roots.lexical === undefined) {
      judged = sealedReadPath(operand, candidateSeal);
      if (!liesUnderRealRoot(judged, roots.real) || withLocalityDecision(() => {
        const rules = pathRules(search);
        return rules.refuses(judged, false);
      })) return [];
    } else {
      const { lexical } = roots;
      const located = withLocalityDecision(() => {
        const rules = pathRules(search);
        return rules.locate(path, lexical);
      });
      if (located === undefined) return [];
      ({ judged, explicit } = located);
    }
    const approved = await authorizeCandidate(operand, judged, signal);
    signal.throwIfAborted();
    if (approved !== true) return [];
    candidateSeal.verify();
    rootSeal?.verify();
    handle = await openSealedReadTarget(judged, candidateSeal);
  } catch {
    signal.throwIfAborted();
    return [];
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return [];
    rootSeal?.verify();
    const found = await searchHandle(search, handle, path);
    const size = Number((await handle.stat({ bigint: true })).size);
    if (!explicit && isSensitiveContent(judged, found.bytes, size) !== null
      && !await wholeContentClears(search, { handle, judged }, found.bytes, size)) return [];
    return sealsHold(candidateSeal) ? found.entries : [];
  } finally {
    await handle.close();
  }
}

/** Search each file at `group` by itself, all at one time, and judge them together afterwards. */
async function searchFilesAlone(search: BoundSearch, files: readonly (OpenedFile | undefined)[], group: readonly number[], results: GrepEntry[][]): Promise<void> {
  const searched: { index: number; file: OpenedFile; found: BoundResult; size: number }[] = [];
  await forEachAhead(group, async index => {
    const file = files[index];
    if (file === undefined) return;
    const found = await searchHandle(search, file.handle, file.path);
    if (found.entries.length > 0) searched.push({ index, file, found, size: Number((await file.handle.stat({ bigint: true })).size) });
  });
  const shown = await judgeTogether(searched, () => {
    const rules = pathRules(search);
    const sensitiveContent = createSensitiveContentMatcher();
    return ({ file, found, size }: (typeof searched)[number]) =>
      !file.explicit && sensitiveContent(file.judged, found.bytes, size) !== null ? "unclear" : stillNamesOpenedFile(search, rules, file);
  }, search.signal);
  for (const [position, { index, file, found, size }] of searched.entries()) {
    const holds = shown[position] === "unclear"
      ? await wholeContentClears(search, file, found.bytes, size) && withLocalityDecision(() => stillNamesOpenedFile(search, pathRules(search), file))
      : shown[position];
    if (holds) results[index] = found.entries;
  }
}

/**
 * Whether the whole file clears a name its searched prefix could not: a successful search can finish before it consumes the
 * file. The rest is read through the same handle, and the prefix already searched is kept, not read again from a mutable file.
 */
async function wholeContentClears(search: BoundSearch, { handle, judged }: Pick<OpenedFile, "handle" | "judged">, prefix: Buffer, size: number): Promise<boolean> {
  if (prefix.length >= size || size > KEY_MATERIAL_SCAN_BYTES) return false;
  const bytes = Buffer.alloc(size);
  prefix.copy(bytes);
  let filled = prefix.length;
  while (filled < size) {
    search.signal.throwIfAborted();
    const { bytesRead } = await handle.read(bytes, filled, size - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  const completed = await handle.stat({ bigint: true });
  return isSensitiveContent(judged, bytes.subarray(0, filled), Number(completed.size)) === null;
}

interface BoundResult { readonly entries: GrepEntry[]; readonly bytes: Buffer }

/** Search one file by itself, streamed from its handle, keeping its first bytes for the content rules. */
async function searchHandle(search: BoundSearch, handle: FileHandle, path: string): Promise<BoundResult> {
  const { input, needed } = search;
  const chunks: Buffer[] = [];
  let captured = 0;
  const source = async function* (): AsyncGenerator<Buffer> {
    for (let position = 0;;) {
      const buffer = Buffer.allocUnsafe(BOUND_READ_CHUNK_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) return;
      const capture = Math.min(bytesRead, KEY_MATERIAL_SCAN_BYTES - captured);
      if (capture > 0) {
        chunks.push(buffer.subarray(0, capture));
        captured += capture;
      }
      position += bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
  };
  const entries: GrepEntry[] = [];
  let counted = 0;
  const code = await searchStdin(search.executable, buildRipgrepStdinArgs(input), source(), search.cwd, record => {
    const entry = parseBoundRecord(record, input.outputMode, path);
    if (entry === null) return "none";
    entries.push(entry);
    if (entry.kind === "gap") return "none";
    counted += 1;
    return counted >= needed ? "enough" : "result";
  }, search.signal);
  if (input.outputMode === "files_with_matches" && code === 0) entries.push({ kind: "file", path });
  return { entries, bytes: Buffer.concat(chunks, captured) };
}

/**
 * Run one search over `source` on standard input and hand each output record to `accept`, until it has enough. Empty input
 * compiles the pattern only. The engine decodes stdin and applies the same binary heuristics as for an explicit file operand.
 */
function searchStdin(
  executable: string,
  args: string[],
  source: Iterable<Buffer> | AsyncIterable<Buffer>,
  cwd: string,
  accept: (record: string) => "none" | "result" | "enough",
  signal: AbortSignal | undefined,
): Promise<number | null> {
  signal?.throwIfAborted();
  const child = spawnManaged(executable, args, {
    cwd,
    env: buildSafeChildEnv(),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  }, { label: "grep-files-ripgrep" });

  const { stdin, stdout, stderr } = pipedStreams(child);
  if (stdin === null) {
    void forceKillManagedChildProcess(child, "grep-files-stop");
    throw new Error("grep_files: ripgrep was started without an input pipe.");
  }
  return new Promise((resolvePromise, reject) => {
    let hasResults = false;
    let pending = "";
    let enough = false;
    let limited = false;
    let closed = false;
    let failure: Error | undefined;
    let diagnostics = "";
    let termination: void | Promise<void>;
    const decoder = new TextDecoder("utf-8");

    // The first listener on the search's end, so every wait for room in its input sees it ended once it has.
    child.once("close", (code, endedBy) => {
      closed = true;
      void settle(code, endedBy);
    });

    const stop = (error?: Error): void => {
      if (error) failure ??= error;
      termination ??= forceKillManagedChildProcess(child, "grep-files-stop");
    };
    const onAbort = (): void => {
      stop(signal?.reason instanceof Error ? signal.reason : new Error("grep_files was cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const take = (record: string): void => {
      if (enough || failure) return;
      const taken = accept(record);
      if (taken === "none") return;
      hasResults = true;
      if (taken === "enough") {
        enough = true;
        if (!closed && !child.killed && child.exitCode === null && child.signalCode === null) {
          limited = true;
          stop();
        }
      }
    };
    const consume = (text: string): void => {
      pending += text;
      for (let index = pending.indexOf("\n"); index !== -1; index = pending.indexOf("\n")) {
        take(pending.slice(0, index));
        pending = pending.slice(index + 1);
      }
      if (pending.length > MAX_PENDING_RECORD_BYTES) stop(new Error("grep_files: ripgrep produced an unbounded output record."));
    };

    // The search may stop reading early (it has an answer, or it was stopped); later writes then have nowhere to go.
    stdin.on("error", () => {});
    stdout.on("data", (chunk: Buffer) => consume(decoder.decode(chunk, { stream: true })));
    stderr.on("data", (chunk: Buffer) => {
      diagnostics += chunk.toString("utf8").slice(0, MAX_STDERR_CHARS - diagnostics.length);
    });
    child.once("error", (error) => {
      failure ??= new Error(`grep_files could not start ripgrep: ${error.message}`);
      if (child.pid) stop();
    });

    // Whether the search has ended, or will without more input; then no byte is written to it and nothing is waited for.
    const ended = (): boolean => enough || failure !== undefined || closed || stdin.destroyed;
    // Room in the input pipe, or the end of the search. Asked only while the search runs, so its end is still to come.
    const room = (): Promise<void> => new Promise((resolveRoom) => {
      const done = (): void => {
        stdin.off("drain", done);
        stdin.off("close", done);
        child.off("close", done);
        resolveRoom();
      };
      stdin.once("drain", done);
      stdin.once("close", done);
      child.once("close", done);
    });
    const feed = async (): Promise<void> => {
      if (!ended()) {
        for await (const chunk of source) {
          // The search can end while a read is under way.
          if (ended()) break;
          if (!stdin.write(chunk) && !ended()) await room();
          if (ended()) break;
        }
      }
      if (!stdin.destroyed) stdin.end();
    };
    const fed = feed().catch((error: unknown) => stop(error instanceof Error ? error : new Error(String(error))));

    const settle = async (code: number | null, endedBy: NodeJS.Signals | null): Promise<void> => {
      await fed;
      if (termination) await termination;
      signal?.removeEventListener("abort", onAbort);
      consume(decoder.decode());
      if (pending.length > 0) take(pending);
      if (!limited && !searchCompletedNormally(child, code, endedBy, hasResults)) {
        failure ??= searchExitFailure(code, endedBy, diagnostics);
      }
      if (failure) reject(failure);
      else resolvePromise(code);
    };
  });
}

/** Group entries into numbered pages; content-mode gaps never count as entries. */
function paginate(entries: GrepEntry[], offset: number, limit: number): GrepEntry[] {
  const page: GrepEntry[] = [];
  let index = -1;
  for (const entry of entries) {
    if (entry.kind === "gap") {
      if (index >= offset && index < offset + limit) page.push(entry);
      continue;
    }
    index += 1;
    if (index >= offset + limit) break;
    if (index >= offset) page.push(entry);
  }
  return page;
}

// Render numbered match/context lines under each file, using -- for nonadjacent gaps.
function render(page: GrepEntry[]): string {
  const lines: string[] = [];
  let currentPath: string | undefined;
  let gapPending = false;
  for (const entry of page) {
    switch (entry.kind) {
      case "file":
        lines.push(entry.path);
        break;
      case "count":
        lines.push(`${entry.path}: ${entry.count}`);
        break;
      case "gap":
        gapPending = currentPath !== undefined;
        break;
      case "line":
        if (entry.path !== currentPath) {
          if (currentPath !== undefined) lines.push("");
          lines.push(entry.path);
          currentPath = entry.path;
        } else if (gapPending) {
          lines.push("  --");
        }
        gapPending = false;
        lines.push(`  ${entry.value.line}${entry.value.kind === "match" ? ":" : "-"} ${entry.value.text}`);
        break;
    }
  }
  return lines.join("\n");
}

function grepError(output: string): ToolExecutionResult {
  return { output, isError: true };
}

// Search under an authorized root; production always resolves the bundled executable.
/**
 * How many files the search was asked about that a saved rule closes for reading. They are counted by name, whatever the
 * pattern is: a count of the closed files that match would tell what they hold.
 */
async function countClosedFiles(executable: string, root: string, cwd: string, input: GrepFilesInput, signal: AbortSignal | undefined, scheduled: boolean, closedBy: SavedFileDenies | undefined): Promise<number> {
  const scope = withLocalityDecision(() => {
    const closed = closedByName(closedBy);
    return closed && { closed, real: localFs.realpath(admitLocalRoute(resolve(root)).verdict) };
  });
  if (scope === undefined) return 0;
  const args = buildRipgrepArgs(root, input, true).filter(arg => scheduled || arg !== "--no-ignore");
  let count = 0;
  for await (const path of listedFiles(executable, args, cwd, signal, { exitCode: null, stderr: "" }, false)) {
    if ((scope.closed(resolve(cwd, path)) ?? scope.closed(resolve(scope.real, relative(root, path)))) !== undefined) count += 1;
  }
  return count;
}

export async function searchWithRipgrep(
  root: string,
  input: GrepFilesInput,
  signal: AbortSignal | undefined,
  resolveExecutable: () => string = resolveBundledRipgrep,
  seal?: TargetSeal,
  authorizeCandidate?: CandidateAuthorization,
  closedBy?: SavedFileDenies,
): Promise<ToolExecutionResult> {
  const isWindows = process.platform === "win32";
  let cwd: string;
  let windowsRealRoot: string | undefined;
  if (!isWindows) {
    if (withLocalityDecision(() => admissionDeniedFilePattern(root) !== null)) {
      return { output: `Searched ${root}.\n\nNo matches found.`, isError: false, metadata: { path: root, matchCount: 0 } };
    }
    try {
      const rootStat = await stat(root);
      if (!rootStat.isFile() && !rootStat.isDirectory()) {
        return grepError(`grep_files requires a file or directory: ${root}`);
      }
      cwd = rootStat.isDirectory() ? root : dirname(root);
    } catch (error) {
      return grepError(`grep_files: cannot search ${root}: ${errorMessage(error)}`);
    }
  } else {
    let scope: { cwd: string; realRoot: string | undefined } | null | undefined;
    try {
      scope = withLocalityDecision(() => {
        seal?.verify();
        if (admissionDeniedFilePattern(root) !== null) return null;
        const route = admitLocalRoute(resolve(root)).verdict;
        const rootStat = localFs.stat(route);
        if (!rootStat.isFile() && !rootStat.isDirectory()) return undefined;
        return {
          cwd: rootStat.isDirectory() ? root : dirname(root),
          realRoot: authorizeCandidate === undefined ? localFs.realpath(route) : undefined,
        };
      });
    } catch (error) {
      return grepError(`grep_files: cannot search ${root}: ${errorMessage(error)}`);
    }
    if (scope === null) {
      return { output: `Searched ${root}.\n\nNo matches found.`, isError: false, metadata: { path: root, matchCount: 0 } };
    }
    if (scope === undefined) return grepError(`grep_files requires a file or directory: ${root}`);
    ({ cwd, realRoot: windowsRealRoot } = scope);
  }

  let executable: string;
  try {
    executable = resolveExecutable();
  } catch (error) {
    return grepError(errorMessage(error));
  }

  let run: RipgrepRun;
  let closed = 0;
  try {
    if (authorizeCandidate !== undefined) seal ??= sealReadTargets([root]);
    seal?.verify();
    const explicitSecretRoot = authorizeCandidate === undefined && !isWindows && sensitiveFilePattern(root) !== null ? root : undefined;
    run = await runRipgrep(executable, root, cwd, windowsRealRoot, input, signal, seal, explicitSecretRoot, authorizeCandidate, closedBy);
    closed = await countClosedFiles(executable, root, cwd, input, signal, authorizeCandidate !== undefined, closedBy);
    seal?.verify();
  } catch (error) {
    return grepError(errorMessage(error));
  }

  // Exit 1 means no matches; exit 2 can follow partial matches and still indicates failure.
  const hasResults = run.entries.some((entry) => entry.kind !== "gap");
  if (run.exitCode !== 0 && run.exitCode !== 1 && !hasResults) {
    return grepError(`grep_files failed: ${run.stderr || `ripgrep exited with code ${String(run.exitCode)}`}`);
  }

  const page = paginate(run.entries, input.offset, input.limit);
  const shown = page.filter((entry) => entry.kind !== "gap").length;
  const fileCount = new Set(page.filter((entry) => entry.kind !== "gap").map((entry) => entry.path)).size;
  const notes: string[] = [];
  if (run.more) {
    notes.push(
      `[Truncated: more results exist. Pass offset=${input.offset + input.limit} for the next page, `
        + "or narrow the search with path, include or type.]",
    );
  }
  if (run.exitCode === 2) {
    notes.push(`[Some paths could not be searched: ${run.stderr.split("\n", 1)[0] ?? "ripgrep reported an error"}]`);
  }

  if (closed > 0) notes.push(`[${closedForReadingNotice(closed, "not searched")}.]`);

  const body = shown === 0
    ? (input.offset > 0 && hasResults ? `No results at offset ${input.offset}.` : "No matches found.")
    : render(page);
  const header = shown === 0
    ? `Searched ${root}.`
    : `Searched ${root}: ${describeCount(input.outputMode, shown, fileCount)}`
      + (input.offset > 0 ? ` (from offset ${input.offset})` : "") + ".";
  return {
    output: [header, body, ...notes].join("\n\n"),
    isError: false,
    metadata: {
      path: root,
      matchCount: shown,
      truncated: run.more,
      ...(run.more ? { nextOffset: input.offset + input.limit } : {}),
    },
  };
}

function describeCount(mode: GrepFilesInput["outputMode"], shown: number, files: number): string {
  if (mode === "content") return `${shown} line${shown === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"}`;
  return `${shown} file${shown === 1 ? "" : "s"}`;
}
