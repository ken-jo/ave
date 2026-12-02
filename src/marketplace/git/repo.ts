/** Bare partial clones retain commit history and trees; blobs are fetched only for requested paths.
 * Install refs remain reachable because automatic maintenance is disabled. */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Parser, type EntryData } from "tar/core/raw";
import { canonicalZipEntryPathIdentity, sanitizeZipEntryPath } from "../../plugins/zip-entry-path.js";
import { NULL_OBJECT_ID } from "../catalog/types.js";
import { MarketplaceError } from "../errors.js";
import { GitCommandError, type GitCommands, type GitRemote, type GitResult, type RunGitOptions, GIT_TIMEOUTS_MS } from "./run-git.js";

const OID = /^[0-9a-f]{40}$/u;
/** Upper bound on object ids requested in one fetch, to keep the command line bounded. */
const MAX_OIDS_PER_FETCH = 256;

export interface TreeEntry {
  mode: string;
  type: "blob" | "tree" | "commit";
  oid: string;
  path: string;
}

export interface ExportLimits {
  maxFiles: number;
  maxBytes: number;
}

export interface ExportedFile {
  path: string;
  size: number;
  executable: boolean;
}

function assertCommitId(value: string, what: string): void {
  if (!OID.test(value)) throw new Error(`${what} is not a 40-hex commit id: ${value}`);
  // Zero-commit legacy grant pins have no tree and must not reach git.
  if (value === NULL_OBJECT_ID) throw new Error(`${what} is the all-zero object id, which names no commit or tree`);
}

/** Refuse a repository path before it reaches git as a pathspec. */
export function assertRepoPath(path: string): void {
  if (
    path === ""
    || path.startsWith("/")
    || path.endsWith("/")
    || path.includes("\\")
    || /[\u0000-\u001f\u007f*?[\]:]/u.test(path)
    || path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`invalid repository path: ${JSON.stringify(path)}`);
  }
}

const LISTED_REFS = 10;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Retry only the same-origin path with .git appended; never trust a redirect Location. */
function suffixRetryUrl(remote: GitRemote, error: unknown): string | null {
  if (remote.url.scheme === "ssh" || remote.url.path.endsWith(".git")) return null;
  if (!(error instanceof MarketplaceError) || error.code !== "SOURCE_UNREACHABLE") return null;
  const detail = error.detail;
  if (detail?.reason !== "http-status" || !("status" in detail) || !REDIRECT_STATUSES.has(detail.status)) return null;
  return `${remote.url.url}.git`;
}

export class BareRepo {
  constructor(
    private readonly runner: GitCommands,
    readonly dir: string,
  ) {}

  /** Retry a redirect once at the explicit .git address; preserve the original redirect if it fails. */
  private async remoteRun(
    remote: GitRemote,
    args: (url: string) => string[],
    options: Omit<RunGitOptions, "remote">,
  ): Promise<GitResult> {
    try {
      return await this.runner.run(args(remote.url.url), { ...options, remote });
    } catch (error) {
      const retryUrl = suffixRetryUrl(remote, error);
      if (retryUrl === null) throw error;
      try {
        return await this.runner.run(args(retryUrl), { ...options, remote });
      } catch (retryError) {
        if (retryError instanceof MarketplaceError && retryError.code === "SOURCE_UNREACHABLE" && retryError.detail?.reason === "not-found") throw error;
        throw retryError;
      }
    }
  }

  static async init(runner: GitCommands, dir: string): Promise<BareRepo> {
    await mkdir(dirname(dir), { recursive: true });
    await runner.run(["init", "--bare", "--quiet", dir], { timeoutMs: GIT_TIMEOUTS_MS.local });
    return new BareRepo(runner, dir);
  }

  async lsRemote(remote: GitRemote, ref?: string, signal?: AbortSignal): Promise<Map<string, string>> {
    const result = await this.remoteRun(remote, (url) => ["ls-remote", "--", url, ...(ref ? [ref] : ["HEAD"])], {
      timeoutMs: GIT_TIMEOUTS_MS.lsRemote,
      ...(signal ? { signal } : {}),
    });
    const refs = new Map<string, string>();
    for (const line of result.stdout.toString("utf8").split("\n")) {
      const [oid, name] = line.split("\t");
      if (oid && name && OID.test(oid)) refs.set(name, oid);
    }
    return refs;
  }

  async refNames(remote: GitRemote, limit: number, signal?: AbortSignal): Promise<string[]> {
    const refs = await this.remoteRun(remote, (url) => ["ls-remote", "--refs", "--", url, "refs/heads/*", "refs/tags/*"], {
      timeoutMs: GIT_TIMEOUTS_MS.lsRemote,
      ...(signal ? { signal } : {}),
    });
    const names = refs.stdout.toString("utf8").split("\n").map((line) => line.split("\t")[1] ?? "");
    const branches = names.filter((name) => name.startsWith("refs/heads/")).map((name) => name.slice("refs/heads/".length));
    const tags = names.filter((name) => name.startsWith("refs/tags/")).map((name) => name.slice("refs/tags/".length));
    return [...branches, ...tags].slice(0, limit);
  }

  /** Fetch full history without blobs into an owned ref; missing refs report available branches and tags. */
  async fetchRef(remote: GitRemote, ref: string | undefined, localRef: string, signal?: AbortSignal): Promise<string> {
    const source = ref ?? "HEAD";
    if (source.startsWith("-") || /[\s:^~?*[\\]/u.test(source)) {
      throw new MarketplaceError("SOURCE_REF_NOT_FOUND", `invalid ref: ${source}`);
    }
    const target = `refs/ave/${localRef}`;
    try {
      await this.remoteRun(
        remote,
        (url) => ["fetch", "--filter=blob:none", "--no-tags", "--quiet", "--", url, `+${source}:${target}`],
        { gitDir: this.dir, timeoutMs: GIT_TIMEOUTS_MS.fetch, ...(signal ? { signal } : {}) },
      );
    } catch (error) {
      if (!(error instanceof MarketplaceError) || error.code !== "SOURCE_REF_NOT_FOUND") throw error;
      const available = await this.refNames(remote, LISTED_REFS, signal);
      throw new MarketplaceError("SOURCE_REF_NOT_FOUND", error.message, {
        cause: error,
        detail: { reason: "missing", ref: source, repository: remote.url.url, available },
      });
    }
    return this.resolve(target);
  }

  async resolve(rev: string): Promise<string> {
    const result = await this.runner.run(["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`], {
      gitDir: this.dir,
      timeoutMs: GIT_TIMEOUTS_MS.local,
    });
    const oid = result.stdout.toString("utf8").trim();
    assertCommitId(oid, rev);
    return oid;
  }

  async hasCommit(commit: string): Promise<boolean> {
    assertCommitId(commit, "commit");
    try {
      const result = await this.runner.run(["cat-file", "-t", commit], { gitDir: this.dir, timeoutMs: GIT_TIMEOUTS_MS.local });
      return result.stdout.toString("utf8").trim() === "commit";
    } catch (error) {
      if (error instanceof GitCommandError) return false;
      throw error;
    }
  }

  /** Use git log: show may diff parents and fetch missing blobs during rename detection. */
  async commitTime(commit: string): Promise<string> {
    assertCommitId(commit, "commit");
    const result = await this.runner.run(["log", "-1", "--format=%cI", commit], { gitDir: this.dir, timeoutMs: GIT_TIMEOUTS_MS.local });
    return new Date(result.stdout.toString("utf8").trim()).toISOString();
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    assertCommitId(ancestor, "ancestor");
    assertCommitId(descendant, "descendant");
    try {
      await this.runner.run(["merge-base", "--is-ancestor", ancestor, descendant], {
        gitDir: this.dir,
        timeoutMs: GIT_TIMEOUTS_MS.local,
      });
      return true;
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode === 1) return false;
      throw error;
    }
  }

  async lsTree(commit: string, path: string | null, recursive: boolean): Promise<TreeEntry[]> {
    assertCommitId(commit, "commit");
    if (path !== null) assertRepoPath(path);
    const args = ["ls-tree", "-z", "--full-tree", ...(recursive ? ["-r"] : []), commit, ...(path !== null ? ["--", path] : [])];
    const result = await this.runner.run(args, { gitDir: this.dir, timeoutMs: GIT_TIMEOUTS_MS.local });
    const entries: TreeEntry[] = [];
    for (const record of result.stdout.toString("utf8").split("\0")) {
      if (!record) continue;
      const tab = record.indexOf("\t");
      const [mode, type, oid] = record.slice(0, tab).split(" ");
      if (!mode || !oid || (type !== "blob" && type !== "tree" && type !== "commit")) {
        throw new Error(`unexpected ls-tree record: ${record}`);
      }
      entries.push({ mode, type, oid, path: record.slice(tab + 1) });
    }
    return entries;
  }

  /** Fetch missing blobs in bounded batches, then verify none remain.
     * --no-walk limits history; --sparse retains commits that did not change the selected paths. */
  async ensureBlobs(remote: GitRemote, commit: string, paths: readonly string[], signal?: AbortSignal): Promise<void> {
    assertCommitId(commit, "commit");
    for (const path of paths) assertRepoPath(path);
    const missing = await this.missingObjects(commit, paths);
    for (let index = 0; index < missing.length; index += MAX_OIDS_PER_FETCH) {
      const batch = missing.slice(index, index + MAX_OIDS_PER_FETCH);
      await this.remoteRun(
        remote,
        (url) => ["fetch", "--filter=blob:none", "--no-tags", "--quiet", "--", url, ...batch],
        { gitDir: this.dir, timeoutMs: GIT_TIMEOUTS_MS.fetch, ...(signal ? { signal } : {}) },
      );
    }
    if (missing.length > 0 && (await this.missingObjects(commit, paths)).length > 0) {
      throw new MarketplaceError("SOURCE_UNREACHABLE", `the remote did not supply every object under ${paths.join(", ")} at ${commit}`);
    }
  }

  private async missingObjects(commit: string, paths: readonly string[]): Promise<string[]> {
    const result = await this.runner.run(
      ["rev-list", "--objects", "--missing=print", "--no-walk", "--sparse", commit, "--", ...paths],
      { gitDir: this.dir, timeoutMs: GIT_TIMEOUTS_MS.local },
    );
    return result.stdout
      .toString("utf8")
      .split("\n")
      .filter((line) => line.startsWith("?"))
      .map((line) => line.slice(1).trim())
      .filter((oid) => OID.test(oid));
  }

  /** Contents of one file at `commit`, or null when the path is absent. Blobs must be present (see ensureBlobs). */
  async readFile(commit: string, path: string, maxBytes: number): Promise<Buffer | null> {
    const [entry] = await this.lsTree(commit, path, false);
    if (!entry || entry.path !== path) return null;
    if (entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path} is not a regular file at ${commit}`);
    }
    const size = await this.runner.run(["cat-file", "-s", entry.oid], { gitDir: this.dir, timeoutMs: GIT_TIMEOUTS_MS.local });
    if (Number(size.stdout.toString("utf8").trim()) > maxBytes) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path} is larger than ${maxBytes} bytes at ${commit}`);
    }
    const result = await this.runner.run(["cat-file", "blob", entry.oid], {
      gitDir: this.dir,
      timeoutMs: GIT_TIMEOUTS_MS.local,
      maxStdoutBytes: maxBytes,
    });
    return result.stdout;
  }

  /** Fetch blobs before exporting; accept only portable regular files and directories beneath the selected tree. */
  async exportPath(
    remote: GitRemote,
    commit: string,
    path: string,
    dest: string,
    limits: ExportLimits,
    signal?: AbortSignal,
  ): Promise<ExportedFile[]> {
    // Inspect tree modes before downloading: gitlinks become directories in tar and would otherwise hide submodules.
    const root = path === "";
    let fileCount = 0;
    for (const entry of await this.lsTree(commit, root ? null : path, true)) {
      if (entry.type === "commit") {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `submodules are not allowed: ${entry.path}`);
      }
      if (entry.type === "blob" && entry.mode !== "100644" && entry.mode !== "100755") {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `only regular files are allowed (mode ${entry.mode}): ${entry.path}`);
      }
      if (entry.type === "blob") fileCount += 1;
    }
    // Reject excessive entries before downloading blobs; streamed extraction checks byte limits.
    if (fileCount > limits.maxFiles) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `more than ${limits.maxFiles} files: ${path || "the repository root"}`);
    }
    await this.ensureBlobs(remote, commit, root ? [] : [path], signal);
    const prefix = "export/";
    const files = new Map<string, { data: Uint8Array[]; size: number; executable: boolean }>();
    const identities = new Set<string>();
    let totalBytes = 0;
    const parser = new Parser({ strict: true });
    function registerEntry(entry: EntryData) {
      const rejectEntry = (reason: string): never => {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${reason}: ${entry.path}`);
      };
      if (entry.type === "Directory") return;
      if (entry.type !== "File" || entry.ignore) return rejectEntry(`unsupported entry type ${entry.type}`);
      if (entry.linkpath) return rejectEntry("linked archive entry");
      if (!entry.path.startsWith(prefix)) return rejectEntry("entry outside the exported path");
      let relative: string | null;
      try {
        relative = sanitizeZipEntryPath(path || "export", entry.path.slice(prefix.length));
      } catch (error) {
        return rejectEntry((error as Error).message);
      }
      if (!relative) return rejectEntry("empty entry path");
      const identity = canonicalZipEntryPathIdentity(relative);
      if (identities.has(identity)) return rejectEntry("entry path collides with another on a case-insensitive filesystem");
      identities.add(identity);
      if (files.size + 1 > limits.maxFiles) return rejectEntry(`more than ${limits.maxFiles} files`);
      totalBytes += entry.size;
      if (totalBytes > limits.maxBytes) return rejectEntry(`more than ${limits.maxBytes} bytes`);
      const record = { data: [] as Uint8Array[], size: entry.size, executable: ((entry.mode ?? 0) & 0o111) !== 0 };
      files.set(relative, record);
      return record;
    }

    let record: ReturnType<typeof registerEntry>;
    let archiveEnded = false;
    let stdoutBytes = 0;
    function drainParser(): void {
      for (let event = parser.next(); event; event = parser.next()) {
        if (event.type === "entry") record = registerEntry(event.entry);
        if (event.type === "body" && record) record.data.push(event.data);
        if (event.type === "entryEnd") record = undefined;
        if (event.type === "end") archiveEnded = true;
      }
    }

    // Archive the subtree tree-ish; a commit plus pathspec can read blobs outside the selected path.
    await this.runner.run(["archive", "--format=tar", `--prefix=${prefix}`, root ? `${commit}^{tree}` : `${commit}:${path}`], {
      gitDir: this.dir,
      timeoutMs: GIT_TIMEOUTS_MS.export,
      ...(signal ? { signal } : {}),
      onStdout: (chunk) => {
        const chunkOffset = stdoutBytes;
        stdoutBytes += chunk.length;
        if (!archiveEnded) {
          parser.push(chunk);
          drainParser();
        }
        // The parser stops at the first zero block. Only zero padding may follow it.
        if (archiveEnded && chunk.subarray(Math.max(0, parser.offset - chunkOffset)).some((byte) => byte !== 0)) {
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Nonzero archive data after the terminal block");
        }
      },
    });
    parser.end();
    drainParser();

    const exported: ExportedFile[] = [];
    for (const [relative, record] of files) {
      const target = join(dest, ...relative.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, Buffer.concat(record.data), { mode: record.executable ? 0o755 : 0o644, flag: "wx" });
      exported.push({ path: relative, size: record.size, executable: record.executable });
    }
    return exported.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
}
