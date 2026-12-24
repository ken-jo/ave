/** Load root-first project instructions below personal guidance, stopping repository discovery at home and first-touch discovery at nested repos or dependencies.
 * Each directory prefers nonempty AGENTS.md over CLAUDE.md; imports are depth-limited, unique, repository-contained, and sensitive-path checked.
 * Ignore import syntax inside code and clamp the shared byte budget root-first. */
import { closeSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getIsPackaged, isConfigured, isPackagedElectronProcess } from "../boot/dev-flags.js";
import { isSensitivePath } from "../permissions/sensitive-paths.js";
import { admitLocalRoute, localFs, rethrowLocalityFailure, withLocalityDecision } from "../shared/local-path-io.js";
import { expandLeadingTilde } from "../shared/home-tilde.js";
import { buildHostGitArgs, isHostGitWorkspaceAvailable, spawnHostGitIfWorkspaceFree } from "../shared/host-git.js";
import { withHostGitLaunch } from "../shared/host-git-executable.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";

interface ProjectAgentsMdLayer {
  /** Path of the instruction file relative to the repository root. */
  relativePath: string;
  /** LF-normalized content with imports appended, head-truncated to the remaining byte budget. */
  content: string;
  /** True when the layer exceeded the byte budget and was head-clamped. */
  truncated: boolean;
}

export interface ProjectAgentsMd {
  /** Canonicalized project root the discovery was scoped to. */
  projectRoot: string;
  /** Ordered root-first (closest-last). */
  layers: ProjectAgentsMdLayer[];
  /** Total UTF-8 bytes of injected content, always <= maxTotalBytes. */
  totalBytes: number;
  /** Every path whose change can change the result: each candidate file name in each chain directory (present or not) and each imported file read. */
  watchedPaths: string[];
}

/** Committed instructions are capped so they cannot flood the prompt. */
export const PROJECT_AGENTS_MD_MAX_TOTAL_BYTES = 32 * 1024;

/** How many `@path` hops an import chain may take from the instruction file. */
export const PROJECT_INSTRUCTIONS_MAX_IMPORT_DEPTH = 4;

/** Per directory, first match wins. */
const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;

function canonical(path: string): string | null {
  try {
    return process.platform === "win32" ? withLocalityDecision(() => localFs.realpath(admitLocalRoute(path).verdict)) : realpathSync(path);
  } catch (error) {
    rethrowLocalityFailure(error);
    return null;
  }
}

function isWithin(canonicalRoot: string, canonicalPath: string): boolean {
  if (canonicalPath === canonicalRoot) return true;
  // The filesystem root already ends in a separator.
  return canonicalPath.startsWith(canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`);
}

/** Slice to at most `maxBytes` without splitting a multi-byte UTF-8 sequence. */
function utf8HeadSlice(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf-8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  // Back off while `end` lands on a continuation byte (10xxxxxx): slicing there would split a character. Stop on an ASCII/lead byte so [0, end) is clean.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf-8");
}

/** Read a regular file whose realpath stays inside `canonicalRoot`. Returns null for absent, non-regular,
 * escaping or unreadable files; the expected filesystem cases of discovery, all of which mean "no file here". */
function readConfinedFile(canonicalRoot: string, path: string): { canonicalPath: string; text: string } | null {
  const canonicalPath = canonical(path);
  if (!canonicalPath || !isWithin(canonicalRoot, canonicalPath)) return null;
  if (isSensitivePath(canonicalPath, "read")) return null;
  let fd: number | null = null;
  try {
    fd = openSync(canonicalPath, "r");
    if (!fstatSync(fd).isFile()) return null; // EISDIR / socket / fifo; not an instruction file
    return { canonicalPath, text: readFileSync(fd, "utf-8").replace(/\r\n/g, "\n") };
  } catch (error) {
    rethrowLocalityFailure(error);
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** `@path` references outside fenced code blocks and inline code spans. */
function importReferences(text: string): string[] {
  const references: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const prose = line.replace(/`[^`]*`/g, " ");
    for (const match of prose.matchAll(/(?:^|\s)@([^\s`]+)/g)) {
      references.push(match[1]!.replace(/[.,;:!?)\]]+$/, ""));
    }
  }
  return references;
}

/** The file's text followed by its imports, depth-first, each read once. */
function expandImports(
  canonicalRoot: string,
  file: { canonicalPath: string; text: string },
  seen: Set<string>,
  watched: Set<string>,
  depth: number,
): string {
  const parts = [file.text.trimEnd()];
  if (depth >= PROJECT_INSTRUCTIONS_MAX_IMPORT_DEPTH) return parts[0]!;
  for (const reference of importReferences(file.text)) {
    if (!reference || isAbsolute(reference) || reference.startsWith("~")) continue;
    const imported = readConfinedFile(canonicalRoot, resolve(dirname(file.canonicalPath), reference));
    if (!imported || seen.has(imported.canonicalPath)) continue;
    seen.add(imported.canonicalPath);
    watched.add(imported.canonicalPath);
    const body = expandImports(canonicalRoot, imported, seen, watched, depth + 1);
    if (body.trim()) {
      parts.push(`<!-- imported: ${relative(canonicalRoot, imported.canonicalPath)} -->\n${body}`);
    }
  }
  return parts.join("\n\n");
}

/** The instruction file of one directory with its imports, or null when the directory has none. `seen` carries files already included elsewhere so a file is never injected twice. */
function directoryLayer(
  canonicalRoot: string,
  dir: string,
  seen: Set<string>,
  watched: Set<string>,
): { relativePath: string; content: string } | null {
  for (const name of INSTRUCTION_FILE_NAMES) {
    const path = join(dir, name);
    watched.add(path);
    const file = readConfinedFile(canonicalRoot, path);
    if (!file || file.text.trim().length === 0) continue;
    if (seen.has(file.canonicalPath)) return null;
    seen.add(file.canonicalPath);
    return {
      relativePath: relative(canonicalRoot, file.canonicalPath) || name,
      content: expandImports(canonicalRoot, file, seen, watched, 0),
    };
  }
  return null;
}

function hasGitEntry(dir: string): boolean {
  const marker = join(dir, ".git");
  try {
    if (process.platform === "win32") withLocalityDecision(() => localFs.stat(admitLocalRoute(marker).verdict));
    else statSync(marker);
    return true;
  } catch (error) {
    rethrowLocalityFailure(error);
    return false;
  }
}

/** The home directory `~` names, as the filesystem resolves it, when it exists. */
function canonicalHome(): string | null {
  return canonical(expandLeadingTilde("~"));
}

/** Nearest ancestor of `start` (inclusive) holding `.git`, or `start` when none does. A repository at `home` or above
 * it is not taken: there the walk would leave the project for the user's own files, so `start` is the root instead. */
function repositoryRoot(start: string, home: string | null): string {
  let dir = start;
  for (;;) {
    if (dir !== start && home !== null && isWithin(dir, home)) return start;
    if (hasGitEntry(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

/** Directories from `top` down to `bottom`, inclusive. `bottom` must be at or below `top`. */
function chainDirectories(top: string, bottom: string): string[] {
  const rel = relative(top, bottom);
  const dirs = [top];
  if (!rel) return dirs;
  let current = top;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    dirs.push(current);
  }
  return dirs;
}

/** Discover the committed instruction chain for `projectRoot`. Returns empty `layers` when no
 * directory on the chain has a usable file. Never throws for the expected filesystem cases. */
export function discoverProjectAgentsMd(
  projectRoot: string,
  /** `folderOnly`: `projectRoot` is all there is; nothing above it is read or imported, also when it lies inside a repository. */
  opts: { maxTotalBytes?: number; homeDir?: string; folderOnly?: boolean } = {},
): ProjectAgentsMd {
  return withLocalityDecision(() => {
    const maxTotalBytes = opts.maxTotalBytes ?? PROJECT_AGENTS_MD_MAX_TOTAL_BYTES;
    const root = resolve(projectRoot);
    const canonicalProject = canonical(root);
    // A root that does not exist yet is watched itself, so its creation is noticed.
    if (!canonicalProject) return { projectRoot: root, layers: [], totalBytes: 0, watchedPaths: [root] };
    const top = opts.folderOnly ? canonicalProject
      : repositoryRoot(canonicalProject, opts.homeDir !== undefined ? canonical(opts.homeDir) : canonicalHome());
    const seen = new Set<string>();
    const watched = new Set<string>();
    const found = chainDirectories(top, canonicalProject)
      .map((dir) => directoryLayer(top, dir, seen, watched))
      .filter((layer): layer is { relativePath: string; content: string } => layer !== null);

    const layers: ProjectAgentsMdLayer[] = [];
    let totalBytes = 0;
    for (const layer of found) {
      // Several layers are joined into one block; a source line keeps each one's origin, and with it which one is closest, readable.
      const text = found.length > 1
        ? `<!-- instructions: ${layer.relativePath} -->\n${layer.content}`
        : layer.content;
      const remaining = maxTotalBytes - totalBytes;
      if (remaining <= 0) break;
      const truncated = Buffer.byteLength(text, "utf-8") > remaining;
      const content = truncated ? utf8HeadSlice(text, remaining) : text;
      layers.push({ relativePath: layer.relativePath, content, truncated });
      totalBytes += Buffer.byteLength(content, "utf-8");
      if (truncated) break;
    }
    return { projectRoot: root, layers, totalBytes, watchedPaths: [...watched] };
  });
}

/** Session-scoped memo of git's ignore verdicts, keyed by repository root and path. The owner (the conversation loop) clears it on a session switch. */
export type GitIgnoreVerdicts = Map<string, boolean>;

// Keep only definitive ignore verdicts for the session.
async function gitIgnores(repoRoot: string, path: string, verdicts: GitIgnoreVerdicts | undefined): Promise<boolean> {
  if (!isHostGitWorkspaceAvailable(repoRoot)) return false;
  const key = `${repoRoot}\0${path}`;
  const memo = process.platform === "win32" ? undefined : verdicts;
  const known = memo?.get(key);
  if (known !== undefined) return known;
  const verdict = await askGitIgnores(repoRoot, path);
  if (verdict !== undefined) memo?.set(key, verdict);
  return verdict ?? false;
}

/** Whether git reports `path` as ignored in the repository at `repoRoot`. A tracked file is never reported. Any failure to ask
 * reads as "not ignored". A missing executable is not a verdict, so the session can pick up a new Git installation; neither is a
 * workspace an unsettled sandbox write holds. */
async function askGitIgnores(repoRoot: string, path: string): Promise<boolean | undefined> {
  if (!hasGitEntry(repoRoot)) return undefined;
  const packaged = isConfigured() ? getIsPackaged() : isPackagedElectronProcess();
  // Older Git must refuse the option before it can read a missing object.
  const args = buildHostGitArgs(["--no-lazy-fetch", "-C", repoRoot, "check-ignore", "-q", "--", relative(repoRoot, path)], {
    configArgs: ["-c", "protocol.allow=never"],
  });
  try {
    return await withHostGitLaunch(packaged, async (git) => {
      if (!git) return undefined;
      return new Promise<boolean | undefined>((resolve, reject) => {
        const child = spawnHostGitIfWorkspaceFree(repoRoot, git.path, args, {
          ...git.options, windowsHide: true, stdio: "ignore", timeout: TOOL_TIMEOUT_POLICY.projectGitQueryMs,
        });
        if (typeof child === "string") return resolve(undefined);
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve(true);
          else if (code === 1) resolve(false);
          else reject(new Error(`git check-ignore ended with ${code ?? "no exit code"}`));
        });
      });
    });
  } catch {
    return undefined;
  }
}

/** Instruction files for directories BELOW `projectRoot` on the way to `targetPath` (a file or directory the agent touched; relative paths resolve against the project root), root-first, skipping any whose `relativePath` is already in `attached`. Each layer is capped at the project
 * budget. A target outside the project root, or the root itself, yields nothing. The descent stops at the first directory that is `node_modules` or holds `.git` (a nested repository or submodule): instruction files from there down belong to another project. A file git ignores is skipped. */
export async function discoverDirectoryInstructions(
  projectRoot: string,
  targetPath: string,
  attached: { has(relativePath: string): boolean },
  opts: { homeDir?: string; gitIgnoreVerdicts?: GitIgnoreVerdicts; folderOnly?: boolean } = {},
): Promise<ProjectAgentsMdLayer[]> {
  const scope = withLocalityDecision(() => {
    const canonicalProject = canonical(resolve(projectRoot));
    if (!canonicalProject) return undefined;
    const absolute = resolve(canonicalProject, targetPath);
    let targetDir = dirname(absolute);
    try {
      if ((process.platform === "win32" ? localFs.stat(admitLocalRoute(absolute).verdict) : statSync(absolute)).isDirectory()) targetDir = absolute;
    } catch (error) {
      rethrowLocalityFailure(error);
      // A path that does not exist yet (a file being written) still names its directory.
    }
    const canonicalTarget = canonical(targetDir);
    if (!canonicalTarget || canonicalTarget === canonicalProject || !isWithin(canonicalProject, canonicalTarget)) {
      return undefined;
    }
    const top = opts.folderOnly ? canonicalProject
      : repositoryRoot(canonicalProject, opts.homeDir !== undefined ? canonical(opts.homeDir) : canonicalHome());
    return { canonicalProject, canonicalTarget, top };
  });
  if (scope === undefined) return [];
  const { canonicalProject, canonicalTarget, top } = scope;
  const layers: ProjectAgentsMdLayer[] = [];
  for (const dir of chainDirectories(canonicalProject, canonicalTarget).slice(1)) {
    if (basename(dir) === "node_modules") break;
    const layer = withLocalityDecision(() => {
      if (process.platform === "win32" && (canonical(resolve(projectRoot)) !== canonicalProject || canonical(dir) !== dir)) return null;
      if (hasGitEntry(dir)) return "nested-repository";
      return directoryLayer(top, dir, new Set(), new Set());
    });
    if (layer === "nested-repository") break;
    if (!layer || attached.has(layer.relativePath)) continue;
    if (await gitIgnores(top, join(top, layer.relativePath), opts.gitIgnoreVerdicts)) continue;
    const truncated = Buffer.byteLength(layer.content, "utf-8") > PROJECT_AGENTS_MD_MAX_TOTAL_BYTES;
    layers.push({
      relativePath: layer.relativePath,
      content: truncated ? utf8HeadSlice(layer.content, PROJECT_AGENTS_MD_MAX_TOTAL_BYTES) : layer.content,
      truncated,
    });
  }
  return layers;
}
