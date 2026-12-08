import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import type { WorktreeSeedFailure } from "../../shared/worktree-seed-failure.js";
import type { HostGit } from "./host-git.js";
import { holdDir, type NodeId, openSource, type OwnedDir, realWithin, selectSourceFile, type SourceRoot } from "./owned-fs.js";
import { IGNORE_PREFIX } from "./workspace-layout.js";
import { type GitNameRules, isRecordFilePath, type SeedIdentity } from "./workspace-record.js";
import { copySeedFiles, hashSeedFile } from "./workspace-seed.js";

export interface WorktreeSeedPatterns {
  worktreeIncludeFiles?: readonly string[] | null;
  worktreeSymlinkFolders?: readonly string[] | null;
}

type GitRun = HostGit["run"];
const IGNORED_ARGS = ["ls-files", "--others", "--ignored", "-z"];
const CHECK_IGNORE_ARGS = ["check-ignore", "-z", "--stdin"];

function pathsOf(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

// Portions adapted from microsoft/vscode extensions/git/src/worktreeInclude.ts @ 0b25cc730fb3ae93e9a3d113634217fe28e4bafd, Copyright (c) Microsoft Corporation, MIT License.
function safePatterns(patterns: readonly string[]): string[] {
  // A leading slash anchors a Git ignore pattern to the repository root.
  return patterns.filter(pattern => !/[\r\n\0]/u.test(pattern) && !/^(?:!)?(?:[a-z]:|[/\\]{2})/iu.test(pattern)
    && !pattern.replace(/^!/u, "").split("/").includes(".."));
}

function containingFolder(path: string, folders: ReadonlySet<string>): boolean {
  for (let index = path.indexOf("/"); index !== -1; index = path.indexOf("/", index + 1)) {
    if (folders.has(path.slice(0, index + 1))) return true;
  }
  return false;
}

function includePaths(ignored: readonly string[], matched: readonly string[], tracked: readonly string[], linked: ReadonlySet<string>): string[] {
  const included = new Set(matched);
  const trackedFiles = new Set(tracked);
  const trackedParents = new Set(tracked.map(file => `${file}/`));
  const trackedFolders = new Set<string>();
  for (const file of tracked) {
    for (let index = file.indexOf("/"); index !== -1; index = file.indexOf("/", index + 1)) {
      trackedFolders.add(file.slice(0, index));
    }
  }
  // Materialize the selected regular files individually so the copy never walks a link or picks up an unselected entry.
  return ignored.filter(file => included.has(file) && !containingFolder(file, linked)
    && !trackedFiles.has(file) && !trackedFolders.has(file)
    && !containingFolder(file, trackedParents));
}

// Portions adapted from microsoft/vscode extensions/git/src/worktreeSymlink.ts @ 0b25cc730fb3ae93e9a3d113634217fe28e4bafd, Copyright (c) Microsoft Corporation, MIT License.
function folderCandidates(ignored: readonly string[], matched: readonly string[]): string[] {
  const matchedFiles = new Set(matched);
  const candidates = new Set<string>();
  for (const path of ignored) {
    if (!matchedFiles.has(path)) continue;
    for (let index = path.lastIndexOf("/"); index > 0; index = path.lastIndexOf("/", index - 1)) {
      candidates.add(path.slice(0, index));
    }
  }
  return [...candidates];
}

function linkFolders(candidates: readonly string[], ignored: readonly string[], matched: readonly string[], whole: readonly string[]): string[] {
  const ignoredFolders = new Set(ignored);
  const matchedFolders = new Set(matched);
  const whollyIgnoredFolders = new Set(whole);
  const folders = candidates.filter(folder => ignoredFolders.has(`${folder}/`) && matchedFolders.has(`${folder}/`)
    && containingFolder(`${folder}/`, whollyIgnoredFolders));
  const selected = new Set(folders.map(folder => `${folder}/`));
  return folders.filter(folder => !containingFolder(folder, selected));
}

export type SourceGit = (args: readonly string[], call?: Parameters<GitRun>[2]) => ReturnType<GitRun>;

/** Where a stage's own ignore rules are asked: an empty repository of the host's and an empty excludes file. Neither the project's
 * shared `info/exclude` nor a user or system excludes file decides, so only the `.gitignore` files of the stage's work tree do. */
export interface RunIgnoreRules { readonly gitDir: string; readonly excludesFile: string; readonly nameRules: GitNameRules }

export async function runIgnoreRulesIn(git: HostGit, scratch: OwnedDir, nameRules: GitNameRules): Promise<RunIgnoreRules> {
  scratch.writeFileAtomic("excludes", "");
  const repo = scratch.make("rules");
  const made = await git.run(repo.path, ["init", "--quiet", "--template="], { isolated: true, exact: true, requiresFloor: true });
  repo.check();
  if (made.code !== 0 || made.stderr !== "") throw new Error("The stage ignore matcher could not be made");
  return { gitDir: join(repo.path, ".git"), excludesFile: join(scratch.path, "excludes"), nameRules };
}

/** Git refuses a whole check when one path lies beyond a link or a file, and never lists a path through one. A missing parent is fine. */
export function reachableIn(dir: OwnedDir, path: string): boolean {
  let current = dir.path;
  for (const name of path.split("/").slice(0, -1)) {
    current = join(current, name);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) return true;
    if (!stat.isDirectory()) return false;
  }
  return true;
}

// Each answer lists at most its own input, so a batch this size stays far below the host's output cap.
const IGNORE_BATCH_BYTES = 1024 * 1024;

/** The paths among `paths` that Git ignores in `workTree` under `rules`. Paths must be reachable; see `reachableIn`. */
export async function runIgnored(git: HostGit, workTree: OwnedDir, rules: RunIgnoreRules, paths: readonly string[],
  onRefused?: (path: string) => void): Promise<Set<string>> {
  const call = {
    isolated: true, exact: true, requiresFloor: true, worktree: { gitDir: rules.gitDir, workTree: workTree.path },
    drivers: [...gitNameConfig(rules.nameRules), "-c", `core.excludesFile=${rules.excludesFile}`],
  };
  const ignored = new Set<string>();
  async function match(batch: readonly string[]): Promise<string[]> {
    workTree.check();
    const { code, stdout, stderr } = await git.run(workTree.path, ["check-ignore", "--no-index", "-z", "--stdin"], { ...call, stdin: batch.map(path => `${path}\0`).join("") });
    workTree.check();
    const answer = stdout === "" ? [] : stdout.endsWith("\0") ? stdout.slice(0, -1).split("\0") : undefined;
    if (stderr !== "" || answer === undefined || code !== (answer.length === 0 ? 1 : 0)) throw new Error("The stage ignore rules could not be verified");
    // Git answers in input order and names each ignored input once.
    let at = 0;
    for (const path of answer) {
      while (at < batch.length && batch[at] !== path) at += 1;
      if (at === batch.length) throw new Error("The stage ignore answer does not match its inputs");
      at += 1;
    }
    return answer;
  }
  for (let start = 0; start < paths.length;) {
    const batch: string[] = [];
    for (let bytes = 0; start < paths.length && (batch.length === 0 || bytes + Buffer.byteLength(paths[start]) < IGNORE_BATCH_BYTES); start += 1) {
      bytes += Buffer.byteLength(paths[start]) + 1;
      batch.push(paths[start]);
    }
    try {
      for (const path of await match(batch)) ignored.add(path);
    } catch (error) {
      if (onRefused === undefined) throw error;
      for (const path of batch) {
        try {
          if (batch.length === 1) throw error;
          for (const matchPath of await match([path])) ignored.add(matchPath);
        } catch { onRefused(path); }
      }
    }
  }
  return ignored;
}

export async function readGitNameRules(git: SourceGit): Promise<GitNameRules> {
  async function flag(key: string): Promise<boolean> {
    const { code, stdout, stderr } = await git(["config", "--type=bool", "--get", key], { exact: true });
    if (stderr === "" && code === 1 && stdout === "") return false;
    if (stderr !== "" || code !== 0 || (stdout !== "true\n" && stdout !== "false\n")) {
      throw new Error("Git name rules could not be verified");
    }
    return stdout === "true\n";
  }
  return { ignoreCase: await flag("core.ignorecase"), precomposeUnicode: await flag("core.precomposeUnicode") };
}

export async function hashSeedBlobs(stage: OwnedDir, path: string, git: SourceGit, drivers: readonly string[]): Promise<[string, ...string[]]> {
  const segments = path.split("/");
  const selected = selectSourceFile(stage, segments);
  const hash = async (mode: string): Promise<string> => {
    const file = await openSource(stage, segments, selected);
    try {
      const result = await git(["hash-object", mode, "--stdin"], { stdinFd: file.fd, drivers });
      const oid = result.stdout.trim();
      if (result.code !== 0 || result.stderr !== "" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) {
        throw new Error("Git could not hash a worktree seed");
      }
      return oid;
    } finally { await file.close(); }
  };
  const raw = await hash("--no-filters");
  const normalized = await hash(`--path=${path}`);
  return raw === normalized ? [raw] : [raw, normalized];
}

export function gitNameConfig(rules: GitNameRules): string[] {
  return ["-c", `core.ignorecase=${rules.ignoreCase}`, "-c", `core.precomposeUnicode=${rules.precomposeUnicode}`];
}

// Portions adapted from microsoft/vscode extensions/git/src/repository.ts @ 0b25cc730fb3ae93e9a3d113634217fe28e4bafd, Copyright (c) Microsoft Corporation, MIT License.
// Portions adapted from microsoft/vscode src/vs/platform/agentHost/node/shared/worktreeIsolation.ts @ 0b25cc730fb3ae93e9a3d113634217fe28e4bafd, Copyright (c) Microsoft Corporation, MIT License.
export async function seedGitWorktree(
  source: SourceRoot, target: OwnedDir, run: OwnedDir, git: HostGit, sourceGit: SourceGit,
  names: { source: GitNameRules; stage: GitNameRules }, tracked: readonly string[],
  patterns: WorktreeSeedPatterns, check: () => void,
  hashBlob: (path: string) => Promise<[string, ...string[]]>,
): Promise<{ failures: WorktreeSeedFailure[]; entries: SeedIdentity[] }> {
  const failures: WorktreeSeedFailure[] = [];
  const entries: SeedIdentity[] = [];
  let evidenceIncomplete = false;
  const linked = new Set<string>();
  const trackedPaths = new Set(tracked);
  async function seed(kind: SeedIdentity["kind"], configured: readonly string[]): Promise<void> {
    const warn = (code: Exclude<WorktreeSeedFailure["code"], "seed-location-output-omitted">, path: string | null = null): void => {
      if (path === null && failures.some(failure => failure.kind === kind && failure.code === code && failure.path === null)) return;
      failures.push({ kind, code, path });
    };
    const sanitized = safePatterns(configured);
    if (sanitized.length !== configured.length) warn("unsafe-pattern");
    if (sanitized.length === 0) return;
    let scratch: OwnedDir | undefined;

    const read = async (cwd: string, args: readonly string[], options?: Parameters<GitRun>[2], noMatch = false): Promise<string[]> => {
      check();
      const call = { ...options, exact: true, requiresFloor: true, drivers: [...gitNameConfig(names.source), ...options?.drivers ?? []] };
      const result = cwd === source.path ? await sourceGit(args, call) : await git.run(cwd, args, call);
      check();
      if (result.stderr !== "" || (result.code !== 0 && !(noMatch && result.code === 1 && result.stdout === ""))) {
        throw new Error("Git could not match worktree seed patterns");
      }
      return pathsOf(result.stdout).filter(path => {
        if (isRecordFilePath(path.replace(/\/$/u, "")) && !path.split("/").some(name => name.toLowerCase() === ".git")) return true;
        warn("unsafe-path");
        return false;
      });
    };
    const stillIgnored = async (path: string): Promise<boolean> => {
      if ((await read(source.path, CHECK_IGNORE_ARGS, { stdin: `${path}\0` }, true)).includes(path)) return true;
      warn("ignore-changed", path.replace(/\/$/u, ""));
      return false;
    };
    // A path is seeded only where the stage's own committed rules ignore it, so its seal never has to tell it apart from output.
    const ignoredInRun = async (
      at: OwnedDir, paths: readonly string[], spelling: (path: string) => string, tracked: (path: string) => boolean,
    ): Promise<string[]> => {
      check();
      const reachable = paths.filter(path => {
        try {
          if (reachableIn(target, path) && (kind !== "link" || (!trackedPaths.has(path)
              && lstatSync(join(target.path, path), { throwIfNoEntry: false })?.isDirectory() !== false))) return true;
        } catch {
          // A destination that cannot be inspected is refused on its own.
        }
        warn("materialization-failed", path);
        return false;
      });
      if (reachable.length === 0) return [];
      const rules = await runIgnoreRulesIn(git, at, names.stage);
      const refused = new Set<string>();
      const ignored = await runIgnored(git, target, rules, reachable.map(spelling), kind === "link" ? path => {
        refused.add(path);
        warn("materialization-failed", path.replace(/\/$/u, ""));
      } : undefined);
      check();
      return reachable.filter(path => {
        if (refused.has(spelling(path))) return false;
        if (ignored.has(spelling(path)) && !tracked(path)) return true;
        warn("not-ignored-in-run", path);
        return false;
      });
    };
    function select<T>(paths: readonly string[], identify: (path: string) => T): { path: string; sourceEntry: T }[] {
      return paths.flatMap(path => {
        check();
        try { return [{ path, sourceEntry: identify(path) }]; }
        catch { warn("materialization-failed", path); return []; }
      });
    }

    try {
      check();
      scratch = run.makeTemp(IGNORE_PREFIX);
      scratch.writeFileAtomic("patterns", `${sanitized.join("\n")}\n`);
      const patternFile = join(scratch.path, "patterns");
      const ignored = await read(source.path, [...IGNORED_ARGS, "--exclude-standard"]);
      const matched = await read(source.path, [...IGNORED_ARGS, `--exclude-from=${patternFile}`]);
      if (kind === "copy") {
        const eligible = await ignoredInRun(scratch, includePaths(ignored, matched, tracked, linked), file => file, () => false);
        const files = select(eligible, file => selectSourceFile(source, file.split("/")));
        for (const { path: file, sourceEntry: selected } of files) {
          let created: NodeId | undefined;
          try {
            if (!(await stillIgnored(file))) continue;
            const [copied] = await copySeedFiles(source, target, [file], undefined, true, undefined, {
              exclusive: true, check, selected,
              onCreated: (_path, id) => { created = id; },
            });
            const blobOids = await hashBlob(file);
            const actual = await hashSeedFile(target, file);
            check();
            if (copied === undefined || actual.sha256 !== copied.sha256 || actual.size !== copied.size ||
                copied.directory.entryId(basename(file), "single-link-file") !== copied.id) {
              throw new Error("The copied worktree seed changed");
            }
            entries.push({ path: file, id: copied.id, kind, blobOids });
          } catch {
            if (created !== undefined) evidenceIncomplete = true;
            warn("materialization-failed", file);
          }
        }
        return;
      }

      const candidates = folderCandidates(ignored, matched);
      if (candidates.length === 0) return;
      const whole = await read(source.path, [...IGNORED_ARGS, "--exclude-standard", "--directory"]);
      const matcher = scratch.make("matcher");
      await read(matcher.path, ["init", "--quiet", "--template="], { isolated: true });
      const stdin = candidates.map(candidate => `${candidate}/\0`).join("");
      const ignoredFolders = await read(source.path, CHECK_IGNORE_ARGS, { stdin }, true);
      const matchedFolders = await read(matcher.path, CHECK_IGNORE_ARGS, { stdin, isolated: true, drivers: ["-c", `core.excludesFile=${patternFile}`] }, true);
      const eligible = await ignoredInRun(scratch, linkFolders(candidates, ignoredFolders, matchedFolders, whole), folder => `${folder}/`,
        folder => tracked.some(file => file.startsWith(`${folder}/`)));
      const folders = select(eligible, folder => {
        const original = holdDir(source.path, source.id).walk(folder.split("/"));
        if (original === undefined) throw new Error("The link source is missing");
        original.check();
        return original;
      });
      for (const { path: folder, sourceEntry: original } of folders) {
        try {
          const trackedChildren = await read(source.path, ["ls-files", "--cached", "-z"], { paths: [`${folder}/`] });
          if (trackedChildren.length !== 0) { warn("ignore-changed", folder); continue; }
          if (!(await stillIgnored(`${folder}/`))) continue;
          original.check();
          if (realWithin(original.path, target.path)) throw new Error("The link source contains the stage worktree");
          const parent = target.ensurePath(folder.split("/").slice(0, -1));
          check();
          parent.linkDirectory(basename(folder), original, id => {
            if (id === undefined) evidenceIncomplete = true;
            else entries.push({ path: folder, id, kind });
          });
          linked.add(`${folder}/`);
        } catch {
          warn("materialization-failed", folder);
        }
      }
    } catch {
      warn("selection-failed");
    } finally {
      if (scratch !== undefined) {
        try {
          await run.remove(basename(scratch.path), scratch.id);
        } catch {
          warn("cleanup-failed");
        }
      }
    }
  }

  await seed("link", patterns.worktreeSymlinkFolders ?? []);
  await seed("copy", patterns.worktreeIncludeFiles ?? []);
  if (evidenceIncomplete) throw new Error("The created worktree seed has incomplete evidence");
  return { failures, entries };
}
