import { basename, join } from "node:path";
import type { WorktreeSeedFailure } from "../../shared/worktree-seed-failure.js";
import type { HostGit } from "./host-git.js";
import { holdDir, type NodeId, type OwnedDir, realWithin, selectSourceFile, type SourceRoot } from "./owned-fs.js";
import { IGNORE_PREFIX } from "./workspace-layout.js";
import { isRecordFilePath, type SeedIdentity } from "./workspace-record.js";
import { copySeedFiles } from "./workspace-seed.js";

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

/** Probe the actual destination parent, including filesystems with a per-directory case rule. */
function probeCaseFolding(parent: OwnedDir): boolean {
  const probe = parent.makeTemp(".case-");
  let alternate: NodeId | undefined;
  let removed: boolean;
  try {
    alternate = parent.entryId(basename(probe.path).toUpperCase());
  } finally {
    removed = probe.removeSelfIfEmpty();
  }
  if (!removed) throw new Error("The worktree name probe could not be removed");
  if (alternate !== undefined && alternate !== probe.id) throw new Error("The worktree name probe is ambiguous");
  return alternate === probe.id;
}

// Portions adapted from microsoft/vscode extensions/git/src/repository.ts @ 0b25cc730fb3ae93e9a3d113634217fe28e4bafd, Copyright (c) Microsoft Corporation, MIT License.
// Portions adapted from microsoft/vscode src/vs/platform/agentHost/node/shared/worktreeIsolation.ts @ 0b25cc730fb3ae93e9a3d113634217fe28e4bafd, Copyright (c) Microsoft Corporation, MIT License.
export async function seedGitWorktree(
  source: SourceRoot, target: OwnedDir, run: OwnedDir, git: HostGit, tracked: readonly string[],
  patterns: WorktreeSeedPatterns, check: () => void,
): Promise<{ failures: WorktreeSeedFailure[]; entries: SeedIdentity[] }> {
  const failures: WorktreeSeedFailure[] = [];
  const entries: SeedIdentity[] = [];
  const caseRules = new Map<NodeId, boolean>();
  const locationOf = (parent: OwnedDir): Pick<SeedIdentity, "parentId" | "foldsCase"> => {
    let foldsCase = caseRules.get(parent.id);
    if (foldsCase === undefined) {
      foldsCase = probeCaseFolding(parent);
      caseRules.set(parent.id, foldsCase);
    }
    return { parentId: parent.id, foldsCase };
  };
  let evidenceIncomplete = false;
  const linked = new Set<string>();
  async function seed(kind: WorktreeSeedFailure["kind"], configured: readonly string[]): Promise<void> {
    const warn = (code: WorktreeSeedFailure["code"], path: string | null = null): void => {
      if (path === null && failures.some(failure => failure.kind === kind && failure.code === code && failure.path === null)) return;
      failures.push({ kind, code, path });
    };
    const sanitized = safePatterns(configured);
    if (sanitized.length !== configured.length) warn("unsafe-pattern");
    if (sanitized.length === 0) return;
    let scratch: OwnedDir | undefined;

    const read = async (cwd: string, args: readonly string[], options?: Parameters<GitRun>[2], noMatch = false): Promise<string[]> => {
      check();
      const result = await git.run(cwd, args, { ...options, exact: true, requiresFloor: true });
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
        const files = select(includePaths(ignored, matched, tracked, linked), file => selectSourceFile(source, file.split("/")));
        for (const { path: file, sourceEntry: selected } of files) {
          try {
            if (!(await stillIgnored(file))) continue;
            // Keep seal protection even if a later write or cleanup fails.
            await copySeedFiles(source, target, [file], undefined, true, undefined, {
              exclusive: true, check, selected,
              onCreated: (path, id, parent) => { entries.push({ path, id, kind, ...locationOf(parent) }); },
            });
          } catch {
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
      const folders = select(linkFolders(candidates, ignoredFolders, matchedFolders, whole), folder => {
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
          const location = locationOf(parent);
          parent.linkDirectory(basename(folder), original, id => {
            if (id === undefined) evidenceIncomplete = true;
            else entries.push({ path: folder, id, kind, ...location });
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
  if (evidenceIncomplete) throw new Error("The created worktree link has no seed identity");
  return { failures, entries };
}
