import { basename, join } from "node:path";
import type { HostGit } from "./host-git.js";
import { holdDir, type OwnedDir, realWithin, type SourceRoot } from "./owned-fs.js";
import { maskWorkflowText } from "./run-read-projection.js";
import { IGNORE_PREFIX } from "./workspace-layout.js";
import { isRecordFilePath } from "./workspace-record.js";
import { copySeedFiles } from "./workspace-seed.js";

export interface WorktreeSeedPatterns {
  worktreeIncludeFiles?: readonly string[];
  worktreeSymlinkFolders?: readonly string[];
}

type GitRun = HostGit["run"];
type Operation = "link" | "copy";
const IGNORED_ARGS = ["ls-files", "--others", "--ignored", "-z"];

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

// Portions adapted from microsoft/vscode extensions/git/src/repository.ts @ 0b25cc730fb3ae93e9a3d113634217fe28e4bafd, Copyright (c) Microsoft Corporation, MIT License.
// Portions adapted from microsoft/vscode src/vs/platform/agentHost/node/shared/worktreeIsolation.ts @ 0b25cc730fb3ae93e9a3d113634217fe28e4bafd, Copyright (c) Microsoft Corporation, MIT License.
export async function seedGitWorktree(
  source: SourceRoot, target: OwnedDir, run: OwnedDir, git: HostGit, tracked: readonly string[],
  patterns: WorktreeSeedPatterns, check: () => void,
): Promise<string[]> {
  const warnings = new Set<string>();
  const linked = new Set<string>();
  const warn = (operation: Operation, subject: string, path?: string): void => {
    warnings.add(maskWorkflowText(`Could not ${operation}${path === undefined ? "" : ` ${JSON.stringify(path)}`} into the stage workspace: ${subject}.`));
  };

  async function seed(operation: Operation, configured: readonly string[]): Promise<void> {
    const sanitized = safePatterns(configured);
    if (sanitized.length !== configured.length) warn(operation, "an unsafe pattern was ignored");
    if (sanitized.length === 0) return;
    let scratch: OwnedDir | undefined;

    const read = async (cwd: string, args: readonly string[], options?: Parameters<GitRun>[2], noMatch = false): Promise<string[]> => {
      const result = await git.run(cwd, args, { ...options, exact: true, requiresFloor: true });
      check();
      if (result.stderr !== "" || (result.code !== 0 && !(noMatch && result.code === 1 && result.stdout === ""))) {
        throw new Error("Git could not match worktree seed patterns");
      }
      return pathsOf(result.stdout).filter(path => {
        if (isRecordFilePath(path.replace(/\/$/u, "")) && !path.split("/").some(name => name.toLowerCase() === ".git")) return true;
        warn(operation, "Git returned an unsafe path");
        return false;
      });
    };

    try {
      check();
      scratch = run.makeTemp(IGNORE_PREFIX);
      scratch.writeFileAtomic("patterns", `${sanitized.join("\n")}\n`);
      const patternFile = join(scratch.path, "patterns");
      const ignored = await read(source.path, [...IGNORED_ARGS, "--exclude-standard"]);
      const matched = await read(source.path, [...IGNORED_ARGS, `--exclude-from=${patternFile}`]);
      if (operation === "copy") {
        for (const file of includePaths(ignored, matched, tracked, linked)) {
          check();
          try {
            await copySeedFiles(source, target, [file], undefined, true, undefined, { exclusive: true, check });
          } catch {
            warn(operation, "the selected file could not be copied", file);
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
      const args = ["check-ignore", "--no-index", "-z", "--stdin"];
      const ignoredFolders = await read(source.path, args, { stdin }, true);
      const matchedFolders = await read(matcher.path, args, { stdin, isolated: true, drivers: ["-c", `core.excludesFile=${patternFile}`] }, true);
      for (const folder of linkFolders(candidates, ignoredFolders, matchedFolders, whole)) {
        check();
        try {
          linkWorktreeFolder(source, target, folder, check);
          linked.add(`${folder}/`);
        } catch {
          warn(operation, "the selected folder could not be linked", folder);
        }
      }
    } catch {
      warn(operation, "the selected paths could not be determined");
    } finally {
      if (scratch !== undefined) {
        try {
          await run.remove(basename(scratch.path), scratch.id);
        } catch {
          warn(operation, "the pattern matcher could not be removed");
        }
      }
    }
  }

  await seed("link", patterns.worktreeSymlinkFolders ?? []);
  await seed("copy", patterns.worktreeIncludeFiles ?? []);
  return [...warnings];
}

// Portions adapted from microsoft/vscode src/vs/platform/agentHost/node/worktreeSymlink.ts @ 0b25cc730fb3ae93e9a3d113634217fe28e4bafd, Copyright (c) Microsoft Corporation, MIT License.
function linkWorktreeFolder(source: SourceRoot, target: OwnedDir, folder: string, check: () => void): void {
  const segments = folder.split("/");
  const original = holdDir(source.path, source.id).walk(segments);
  if (original === undefined || realWithin(original.path, target.path)) {
    throw new Error("The link source is missing or contains the stage worktree");
  }
  const parent = target.ensurePath(segments.slice(0, -1));
  check();
  parent.linkDirectory(basename(folder), original);
}
