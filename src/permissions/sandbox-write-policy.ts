import { type BigIntStats, type Stats, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { FilesystemPathEntry } from "./sandbox-config-types.js";
import { settingsFilePath } from "../data/settings-store.js";
import { AVE_HOME_CONFIGURATION_DIRECTORY, aveHome, aveHomeConfigurationDirectory } from "../shared/ave-home.js";
import { inspectPhysicalFilesystemPath, resolvePhysicalFilesystemPath } from "../shared/shell-filesystem-path.js";
import { routeLocality, withLocalityDecision } from "../shared/local-path-io.js";
import { isWindowsNetworkOrDevicePath } from "../shared/shell-native-path.js";
import { PERMISSION_SETTINGS_FILENAME, permissionSettingsPath } from "./permission-settings-store.js";
import { egressGrantFilePath } from "./egress-grants.js";
import { userApprovalFilePath } from "./user-approval-store.js";
import { getAdminPolicyPath, USER_POLICY_FILENAME, userPolicyPath } from "./policy-store.js";
import { permissionsFilePath } from "./permissions-store.js";
import { projectRulesDirectory } from "./rules/project-rule-files.js";
import { PROTECTED_ROOT_ENTRIES, canonicalizePathForMatch, caseFoldForMatch } from "./sensitive-paths.js";
import { sandboxQuarantineRoot } from "./sandbox-quarantine.js";
import { t } from "../i18n/index.js";
import { globToRegex } from "./linux-read-deny-glob-pattern.js";
import { policyFloorRow, policyGrantRow, type PolicyGrantRow } from "./policy-model.js";

// Git execution controls use platform-specific rules and the Linux post-command sweep; exclude .git from this shared floor so objects/refs remain writable without creating absent mountpoints. Keep .gitconfig and .githooks denied.
export function isSandboxGitMetadataEntry(entry: string): boolean {
  return entry === ".git" || entry.startsWith(".git/");
}
export const SANDBOX_LOADER_ENTRIES = [
  ".bash_profile", ".githooks", ".pre-commit-config.yaml", "lefthook.yml",
  ".idea/workspace.xml",
  ".envrc", ".mise.toml", "mise.toml", ".tool-versions", ".npmrc", ".yarnrc.yml", "bunfig.toml", ".husky",
] as const;
const SANDBOX_PROTECTED_ROOT_ENTRIES = [...new Set([
  // `.agents` rides with the named entries below, not as a row per root on every platform.
  ...PROTECTED_ROOT_ENTRIES.filter(entry => !isSandboxGitMetadataEntry(entry) && entry !== ".agents"), ...SANDBOX_LOADER_ENTRIES,
])];

// More entries directly beneath each write root, the same depth as the rest of this floor. `.agents` holds the skills, commands and
// plugins agent hosts load, and is denied whole. `.ave/commands` and `.ave/hooks` are what Ave itself loads from a project
// (custom-commands.ts, hook-source-controller.ts): the file tools ask before touching any `.ave`, and a confined command must not
// edit them without that card. The two children are named, not `.ave` itself: under a write root that holds the Ave home,
// `<root>/.ave` is the home, and a deny there would take the command's own HOME and temp with it. `.codex` and a project `.aws`
// are not named (owner decision 2026-11-25).
// Linux and Windows carry one row per root for each entry. The macOS wrap appends rules anchored at the write roots
// (macos-sandbox-wrap.ts) to fit the policy budget and pin the `.ave` directory itself.
export const SANDBOX_NAMED_ENTRIES = [".agents", ".ave/commands", ".ave/hooks"] as const;
function caseInsensitivePattern(path: string): string {
  return path.replace(/[a-z]/gu, character => `[${character}${character.toUpperCase()}]`);
}

const MAX_GIT_METADATA_BYTES = 65_536;
const MAX_GIT_METADATA_TOTAL_BYTES = 1_048_576;
// One allowance for all submodule stores and linked worktrees of the write roots. Repositories with more names to look at and files
// to read lose their write access. A store whose rows no longer fit stays closed; the bytes leave room for the other controls below
// MAX_GIT_DISCOVERY_POLICY_BYTES.
const MAX_GIT_STORES_LOOKUPS = 800;
const MAX_GIT_STORES_POLICY_BYTES = 24_576;
const MAX_GIT_DISCOVERY_POLICY_BYTES = 32_768;
// Reserve space in the POSIX exec budget for profile expansion, mount arguments, other rules and environment.
const MAX_POSIX_WRITE_DENY_POLICY_BYTES = 65_536;

export function assertSandboxWritePolicySize(entries: readonly FilesystemPathEntry[], mandatoryPaths?: ReadonlySet<string>, configuredDenies: readonly FilesystemPathEntry[] = []): void {
  if (mandatoryPaths !== undefined) {
    const discovery = entries.filter(entry => !mandatoryPaths.has(typeof entry === "string" ? entry : entry.path));
    if (Buffer.byteLength(JSON.stringify(discovery)) > MAX_GIT_DISCOVERY_POLICY_BYTES) {
      throw new Error(t("sandboxPolicy.tooLarge"));
    }
  }
  // The Windows ACL admission and stamp senders bound their shared stdin frame
  // independently of this POSIX assembly allowance (windows-sandbox-utils.js).
  // Per-exec deltas are checked with the command and env overlay at the
  // CreateProcessW boundary (windows-sandbox-utils.js, wrapCommandWithSandboxWindows).
  // Container requests have their own whole-request guard in mxc-windows.ts.
  if (process.platform === "win32") return;

  const totalBytes = Buffer.byteLength(JSON.stringify(entries));
  if (totalBytes > MAX_POSIX_WRITE_DENY_POLICY_BYTES) {
    const configuredDominates = Buffer.byteLength(JSON.stringify(configuredDenies)) > totalBytes / 2;
    throw new Error(t(configuredDominates ? "sandboxPolicy.configuredDeniesTooLarge" : "sandboxPolicy.tooLarge"));
  }
}
const MAX_MISSING_PATH_ANCESTORS = 64;
const MAX_REPOSITORY_ANCESTORS = 256;
export const GIT_CONTROL_ENTRIES = [
  "hooks", "config", "config.worktree", "commondir", "gitdir",
  "objects/info/alternates", "objects/info/http-alternates", "remotes", "branches",
] as const;
const LINUX_GIT_CONTROL_ENTRIES = [...GIT_CONTROL_ENTRIES, "info/attributes"] as const;
export const SANDBOX_BARE_REPOSITORY_ENTRIES = ["HEAD", "objects", "refs", "config"] as const;
const MAC_GIT_CONTROL_GLOBS = GIT_CONTROL_ENTRIES.flatMap(entry => [
  `/**/${caseInsensitivePattern(`.git/${entry}`)}`,
  `/**/${caseInsensitivePattern(".git/modules")}/**/${caseInsensitivePattern(entry)}`,
  `/**/${caseInsensitivePattern(".git/worktrees")}/*/${caseInsensitivePattern(entry)}`,
  // A linked worktree keeps its own submodule stores.
  `/**/${caseInsensitivePattern(".git/worktrees")}/*/${caseInsensitivePattern("modules")}/**/${caseInsensitivePattern(entry)}`,
]).concat(`/**/${caseInsensitivePattern(".git/ave-pins")}`, `/**/${caseInsensitivePattern(".git/modules")}/**/${caseInsensitivePattern("ave-pins")}`, `/**/${caseInsensitivePattern(".git/worktrees")}/*/${caseInsensitivePattern("ave.id")}`,
  `/**/${caseInsensitivePattern(".git/worktrees")}/*/${caseInsensitivePattern("modules")}/**/${caseInsensitivePattern("ave-pins")}`,
  // A worktree of a submodule.
  `/**/${caseInsensitivePattern(".git/modules")}/**/${caseInsensitivePattern("worktrees")}/*/${caseInsensitivePattern("ave.id")}`,
  `/**/${caseInsensitivePattern(".git/worktrees")}/*/${caseInsensitivePattern("modules")}/**/${caseInsensitivePattern("worktrees")}/*/${caseInsensitivePattern("ave.id")}`);
interface GitMetadataBudget { metadataBytes: number; lookups: number; rowBytes: number }
function gitMetadataBudget(): GitMetadataBudget {
  return { metadataBytes: MAX_GIT_METADATA_TOTAL_BYTES, lookups: MAX_GIT_STORES_LOOKUPS, rowBytes: MAX_GIT_STORES_POLICY_BYTES };
}
interface GitControlEntryIdentity {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly size: number | bigint;
  readonly mtimeMs: number | bigint;
  readonly ctimeMs: number | bigint;
  readonly kind: "directory" | "file" | "link" | "other";
}
/** Each write root's own Git controls before a Linux command, for the sweep after it. */
export interface SandboxGitControlSnapshot {
  readonly isPathExcluded?: (path: string, includesChildren?: boolean) => boolean;
  readonly roots: ReadonlyMap<string, GitControlEntryIdentity | undefined>;
  readonly bareRoots: ReadonlySet<string>;
  readonly markers: ReadonlyMap<string, GitControlEntryIdentity | undefined>;
  /** The metadata directories each marker resolves to. */
  readonly markerStores: ReadonlyMap<string, readonly string[]>;
  readonly stores: ReadonlyMap<string, GitControlEntryIdentity | undefined>;
  /** Control names that did not exist, so no mount denies them. */
  readonly absent: ReadonlySet<string>;
}
/** A `modules` or `worktrees` folder: read-only as a whole, except for the listed stores below it. */
export interface ClosedGitContainer {
  readonly path: string;
  readonly openStores: readonly string[];
}
interface GitControls {
  readonly paths: Set<string>;
  readonly routingPins: Set<string>;
  /** Hook and configuration targets: denied even when absent. */
  readonly loaderPaths: Set<string>;
  readonly budget: GitMetadataBudget;
  readonly roots: readonly string[];
  /** The metadata directories the write roots' own markers resolve to, and the stores opened below them. */
  readonly stores: Map<string, GitControlEntryIdentity | undefined>;
  readonly containers: GitContainer[];
  /** False when no inherited hook path depends on the store it is used from. */
  readonly inheritedPerStore: boolean;
}
interface GitContainer {
  readonly path: string;
  /** The store that holds this folder. None for a metadata directory of a write root. */
  readonly parent?: GitStore;
  readonly openStores: string[];
  /** For `worktrees`: whether the common configuration names hook folders or included files. */
  namesTargets?: boolean;
}
interface GitStore {
  readonly path: string;
  readonly container: GitContainer;
  readonly rows: Set<string>;
  readonly containers: GitContainer[];
  opened: boolean;
}
// The host anchors a run's admin folder with ave.id and keeps a repository's pins in ave-pins (work-board workspace-layout.ts).
// As in git rev-parse --git-common-dir, only a store whose commondir resolves to the common dir holding it in worktrees/ is an admin folder.
function storeControlEntries(directory: string, budget: GitMetadataBudget): readonly string[] {
  const controls = process.platform === "linux" ? LINUX_GIT_CONTROL_ENTRIES : GIT_CONTROL_ENTRIES;
  const container = dirname(directory);
  const commonPath = basename(container) === "worktrees" ? readGitMetadata(join(directory, "commondir"), budget) : undefined;
  const commonContainer = commonPath ? resolvePolicyPath(join(commonPath, "worktrees"), directory) : undefined;
  const admin = commonContainer !== undefined && isPhysicalPathWithin(container, commonContainer) && isPhysicalPathWithin(commonContainer, container);
  return [...controls, admin ? "ave.id" : "ave-pins"];
}
export function gitEntryIdentity(path: string): GitControlEntryIdentity | undefined {
  let stat;
  try { stat = lstatSync(path); }
  catch (error) { if (isMissingPath(error)) return undefined; throw error; }
  return {
    dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
    kind: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : stat.isSymbolicLink() ? "link" : "other",
  };
}
export function sameGitEntry(left: GitControlEntryIdentity | undefined, right: GitControlEntryIdentity | undefined): boolean {
  return left !== undefined && right !== undefined && left.dev === right.dev && left.ino === right.ino && left.kind === right.kind;
}
// Canonical snapshots use forward slashes, independent of the native separator. Both inputs arrive case-folded.
export function isCanonicalPathWithin(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);
}

// Physical snapshots retain Unicode and POSIX backslashes as filesystem identity.
function isPhysicalPathWithin(root: string, path: string): boolean {
  const foldedRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const foldedPath = process.platform === "win32" ? path.toLowerCase() : path;
  const rel = relative(foldedRoot, foldedPath);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function resolvePolicyPath(path: string, cwd: string): string {
  return resolvePhysicalFilesystemPath(path, cwd, MAX_MISSING_PATH_ANCESTORS);
}

function resolvePolicyDenyPath(path: string): string {
  try { return resolvePolicyPath(path, process.cwd()); }
  catch (error) {
    // A control below a pointer file cannot exist until that denied entry is replaced.
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return path;
    throw error;
  }
}

function minimalLiteralDenyPaths(paths: readonly string[], inherited: readonly string[], caseInsensitive = process.platform === "win32"): string[] {
  const keyFor = (path: string) => {
    const native = sep === "\\" ? path.replaceAll("/", "\\") : path;
    return caseInsensitive ? native.toLowerCase() : native;
  };
  const inheritedKeys = new Set(inherited.map(path => {
    while (path.endsWith(sep) && dirname(path) !== path) path = path.slice(0, -1);
    return keyFor(path);
  }));
  const retained = new Set(inheritedKeys);
  for (const path of [...paths].sort((left, right) => left.length - right.length)) {
    const key = keyFor(path);
    if (retained.has(key)) continue;
    let parent = dirname(key);
    while (parent !== dirname(parent) && !retained.has(parent)) parent = dirname(parent);
    if (!retained.has(parent)) retained.add(key);
  }
  const emitted = new Set<string>();
  return paths.filter(path => {
    const key = keyFor(path);
    if (inheritedKeys.has(key) || !retained.has(key) || emitted.has(key)) return false;
    emitted.add(key);
    return true;
  });
}

function nativeWriteDenyPath(path: string): string {
  // Ordinary drive operands accept either separator. Extended and network
  // namespaces keep their own grammar; names and directory hints stay intact.
  if (!/^[A-Za-z]:[\\/][^:]*$/u.test(path)) return path;
  // The runtime preserves the original separators of absent deny targets.
  if (process.platform === "win32") return path.replaceAll("/", "\\");
  return process.platform === "darwin" && sep === "\\" ? path.replaceAll("\\", "/") : path;
}

function nativeWriteDenyEntries(entries: readonly FilesystemPathEntry[]): FilesystemPathEntry[] {
  if (process.platform !== "win32" && (process.platform !== "darwin" || sep !== "\\")) return [...entries];
  const seen = new Set<string>();
  const result: FilesystemPathEntry[] = [];
  for (const entry of entries) {
    const path = typeof entry === "string" ? entry : entry.path;
    const literal = typeof entry !== "string" || !/[*?[\]]/u.test(entry);
    const native = literal ? nativeWriteDenyPath(path) : path;
    const key = `${typeof entry === "string" ? "spelling" : "literal"}:${native}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (native === path) result.push(entry);
    else if (typeof entry === "string") result.push(native);
    else {
      const literalEntry = { ...entry, path: native };
      result.push(Object.isFrozen(entry) ? Object.freeze(literalEntry) : literalEntry);
    }
  }
  return result;
}

/** Remove only backend-equivalent rows without folding filesystem names or changing patterns. */
export function compactSandboxWriteDenies(entries: readonly FilesystemPathEntry[]): FilesystemPathEntry[] {
  // Only the declarative subtree profile proves this reduction. Native ACLs
  // and mount rules keep every explicit row for their own enforcement logic.
  if (process.platform !== "darwin") return nativeWriteDenyEntries(entries);
  const isLiteral = (entry: FilesystemPathEntry): boolean => typeof entry !== "string" || !/[*?[\]]/u.test(entry);
  const literalPaths = entries.filter(isLiteral).map(entry => typeof entry === "string" ? entry : entry.path);
  const retained = new Set(minimalLiteralDenyPaths(literalPaths, [], false));
  const emitted = new Set<string>();
  const compacted = entries.filter(entry => {
    if (!isLiteral(entry)) return true;
    const path = typeof entry === "string" ? entry : entry.path;
    if (emitted.has(path)) return false;
    if (!retained.has(path)) {
      if (isWindowsNetworkOrDevicePath(path, "win32")) return true;
      // A lexical child link can target outside its denied parent. Only the
      // unchanged physical spelling proves that the parent's deny covers it.
      // Resolution uncertainty keeps the explicit row.
      try { if (nativeWriteDenyPath(resolvePolicyDenyPath(path)) === nativeWriteDenyPath(path)) return false; }
      catch { /* Keep the existing deny when coverage cannot be proved. */ }
    }
    emitted.add(path);
    return true;
  });
  return nativeWriteDenyEntries(compacted);
}

function inspectSandboxControlPath(path: string, cwd: string) {
  // Seatbelt holds the links found on the way. Existing directories do not
  // spend either the missing-ancestor budget or the symlink-hop budget.
  const maxRoutingComponents = process.platform === "darwin" ? Number.POSITIVE_INFINITY : MAX_MISSING_PATH_ANCESTORS;
  return inspectPhysicalFilesystemPath(path, cwd, MAX_MISSING_PATH_ANCESTORS, { maxRoutingComponents });
}

function addGitMetadataTarget(path: string, cwd: string, paths: Set<string>, routingPins: Set<string>): string {
  const resolved = inspectSandboxControlPath(path, cwd);
  if (resolved.unresolvedParentTraversal) {
    throw new Error("Sandbox Git control metadata has unresolved parent traversal");
  }
  if (resolved.firstMissingPath !== undefined) {
    paths.add(resolved.path);
    paths.add(resolved.firstMissingPath);
  }
  for (const routingPath of resolved.routingSymlinkPaths) routingPins.add(routingPath);
  return resolved.path;
}

function addProtectedRoutingPins(path: string, routingPins: Set<string>, deniedPaths?: ReadonlySet<string>): void {
  try {
    const resolved = inspectSandboxControlPath(path, process.cwd());
    if (resolved.firstMissingPath !== undefined && lstatSync(dirname(resolved.firstMissingPath), { throwIfNoEntry: false })?.isFile()) {
      // Some native APIs report a child below a regular file as missing. The
      // existing ancestor proof must still establish that the blocker is denied.
      throw Object.assign(new Error("ENOTDIR: sandbox control path has a regular-file ancestor"), { code: "ENOTDIR" });
    }
    for (const routingPath of resolved.routingSymlinkPaths) routingPins.add(routingPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
      let ancestor = dirname(path);
      for (let depth = 0; depth < MAX_MISSING_PATH_ANCESTORS; depth += 1) {
        let entry: Stats;
        try { entry = lstatSync(ancestor); }
        catch (inspectionError) {
          if (!isMissingPath(inspectionError)) throw inspectionError;
          const parent = dirname(ancestor);
          if (parent === ancestor) break;
          ancestor = parent;
          continue;
        }
        const physical = resolvePolicyPath(ancestor, process.cwd());
        // A denied regular entry cannot contain children until that protected
        // entry is replaced. Retain its own routing pins before omitting the
        // structurally impossible descendant, including prior deny placeholders.
        if ((entry.isFile() || entry.isSymbolicLink() && lstatSync(physical).isFile())
          && (basename(ancestor) === ".git" || deniedPaths?.has(ancestor))) {
          addProtectedRoutingPins(ancestor, routingPins);
          return;
        }
        break;
      }
    }
    throw error;
  }
}

// Compare filesystem grants, including canonical Windows aliases and casing.
export function isGrantPathWithin(root: string, path: string, canonicalize = canonicalizePathForMatch): boolean {
  if (process.platform !== "win32") {
    const rel = relative(resolve(root), resolve(path));
    return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
  }
  return withLocalityDecision(() => {
    const foldedRoot = caseFoldForMatch(canonicalize(root));
    const foldedPath = caseFoldForMatch(canonicalize(path));
    return isCanonicalPathWithin(foldedRoot, foldedPath);
  });
}

function isMissingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR";
}

// No pipes, links or unbounded reads may turn discovery into an arbitrary file read.
function readGitMetadata(path: string, budget: GitMetadataBudget): string | undefined {
  let fd: number;
  let entry: BigIntStats | undefined;
  budget.lookups -= 1;
  try {
    if (constants.O_NOFOLLOW === undefined) {
      // Windows file IDs are 64-bit; Number stats can round two IDs together.
      entry = lstatSync(path, { bigint: true });
      if (!entry.isFile()) throw new Error("Invalid sandbox Git control metadata");
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  }
  catch (error) { if (isMissingPath(error)) return undefined; throw error; }
  try {
    if (entry !== undefined) {
      const opened = fstatSync(fd, { bigint: true });
      if (entry.dev !== opened.dev || entry.ino !== opened.ino) throw new Error("Sandbox Git metadata changed during discovery");
    }
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_GIT_METADATA_BYTES) throw new Error("Invalid sandbox Git control metadata");
    if (stat.size > budget.metadataBytes) throw new Error("Sandbox Git metadata budget exhausted");
    const buffer = Buffer.alloc(Math.min(MAX_GIT_METADATA_BYTES, budget.metadataBytes) + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length);
      if (count === 0) break;
      length += count;
    }
    if (length > MAX_GIT_METADATA_BYTES) throw new Error("Sandbox Git control metadata is too large");
    if (length > budget.metadataBytes) throw new Error("Sandbox Git metadata budget exhausted");
    const after = fstatSync(fd);
    if (length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw new Error("Sandbox Git metadata changed during discovery");
    }
    const bytes = buffer.subarray(0, length);
    const decoded = bytes.toString("utf8");
    if (!Buffer.from(decoded, "utf8").equals(bytes)) {
      throw new Error("Sandbox Git control metadata is not valid UTF-8");
    }
    budget.metadataBytes -= length;
    // Only terminal CR/LF bytes delimit these control records. Other whitespace is path data, including a trailing space, tab or NBSP.
    return decoded.replace(/[\r\n]+$/u, "");
  } finally { closeSync(fd); }
}


// Read only the path-bearing configuration subset; unknown settings never execute.
// Conditional includes are over-approximated, so a later condition change cannot expose hooks.
function decodeGitConfigPath(value: string): string {
  let result = "";
  let quoted = false;
  let pendingSpace = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (!quoted && (character === "#" || character === ";")) break;
    if (character === '"') { result += pendingSpace; pendingSpace = ""; quoted = !quoted; continue; }
    if (character === "\\") {
      const escaped = value[++index];
      const escapes: Record<string, string> = { n: "\n", t: "\t", b: "\b", "\\": "\\", '"': '"' };
      if (escaped === undefined || escapes[escaped] === undefined) throw new Error("Invalid sandbox Git configuration path escape");
      result += pendingSpace + escapes[escaped]; pendingSpace = "";
      continue;
    }
    if (!quoted && /[ \t]/u.test(character)) { if (result) pendingSpace += character; continue; }
    result += pendingSpace + character; pendingSpace = "";
  }
  if (quoted || !result || /[\0\r\n]/u.test(result) || result.includes("%(")) throw new Error("Unsupported sandbox Git configuration path");
  return result;
}

function expandGitConfigurationPath(path: string): string {
  if (path === "~" || path.startsWith("~/")) {
    const home = process.env.HOME ?? process.env.USERPROFILE;
    if (!home) throw new Error("Sandbox Git configuration home is unavailable");
    return join(home, path.slice(2));
  }
  if (path.startsWith("~")) throw new Error("Named-home sandbox Git configuration paths are unsupported");
  return path;
}

// The settings of a configuration file, one per logical line. Section names keep their quoted part.
function* gitConfigSettings(content: string): Generator<{ section: string; key: string; value: string }> {
  let section = "";
  const logicalLines: string[] = [];
  let current = "";
  for (const line of content.split(/\r?\n/u)) {
    current += line;
    const trailing = /\\+$/u.exec(current)?.[0].length ?? 0;
    if (trailing % 2 === 1) { current = current.slice(0, -1); continue; }
    logicalLines.push(current); current = "";
  }
  if (current) throw new Error("Invalid sandbox Git configuration continuation");
  for (const line of logicalLines) {
    const header = /^\s*\[([^\]]+)\]/u.exec(line);
    if (header) section = header[1]!.trim().toLowerCase();
    const setting = /^\s*([a-z][a-z0-9-]*)\s*=\s*(.*)$/iu.exec(header ? line.slice(header[0].length) : line);
    if (setting) yield { section, key: setting[1]!.toLowerCase(), value: setting[2]! };
  }
}

function addConfiguredGitHookPaths(
  configuration: string, workingDirectories: readonly string[], paths: Set<string>, routingPins: Set<string>,
  budget: GitMetadataBudget, visited = new Set<string>(), depth = 0, protectMissing = true,
): void {
  if (depth > 10) throw new Error("Sandbox Git configuration include depth exceeded");
  const configPath = resolvePolicyDenyPath(configuration);
  if (visited.has(configPath)) return;
  visited.add(configPath);
  const content = readGitMetadata(configPath, budget);
  if (content !== undefined || protectMissing) {
    paths.add(configuration);
    paths.add(configPath);
    addProtectedRoutingPins(configuration, routingPins, paths);
  }
  if (content === undefined) return;
  for (const { section, key, value } of gitConfigSettings(content)) {
    if (section === "core" && key === "hookspath") {
      const target = expandGitConfigurationPath(decodeGitConfigPath(value));
      // A POSIX null device cannot contain hooks; retaining its ordinary write role is necessary for shell redirection.
      if (process.platform !== "win32" && target === "/dev/null") continue;
      for (const cwd of workingDirectories) {
        const resolved = resolve(target.startsWith("/") || isAbsolute(target) ? target : join(cwd, target));
        paths.add(resolved);
        paths.add(resolvePolicyDenyPath(resolved));
        addProtectedRoutingPins(resolved, routingPins);
      }
    } else if ((section === "include" || /^includeif\s+"/u.test(section)) && key === "path") {
      const included = expandGitConfigurationPath(decodeGitConfigPath(value));
      addConfiguredGitHookPaths(resolve(dirname(configPath), included), workingDirectories, paths, routingPins, budget, visited, depth + 1);
    }
  }
}

function regularFileAncestor(path: string): string | undefined {
  let ancestor = dirname(path);
  for (let depth = 0; depth < MAX_MISSING_PATH_ANCESTORS; depth += 1) {
    let entry: Stats;
    try { entry = lstatSync(ancestor); }
    catch (error) {
      if (!isMissingPath(error)) throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) return undefined;
      ancestor = parent;
      continue;
    }
    return entry.isFile() || entry.isSymbolicLink() && lstatSync(resolvePolicyPath(ancestor, process.cwd())).isFile()
      ? ancestor : undefined;
  }
  throw new Error("Sandbox Git configuration ancestor limit exceeded");
}

export function defaultSystemGitConfigPaths(): string[] {
  if (process.platform === "win32") return [];
  return process.platform === "darwin"
    ? ["/etc/gitconfig", "/usr/local/etc/gitconfig", "/opt/homebrew/etc/gitconfig"]
    : ["/etc/gitconfig"];
}

function addInheritedGitConfigHookPaths(workingDirectories: readonly string[], paths: Set<string>, routingPins: Set<string>, budget: GitMetadataBudget): void {
  const home = process.env.HOME ?? process.env.USERPROFILE;
  const userConfigDirectory = !process.env.GIT_CONFIG_GLOBAL && home
    ? join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "git") : undefined;
  if (userConfigDirectory !== undefined && regularFileAncestor(userConfigDirectory) === undefined) {
    // Protect the loader directory itself before probing its possibly impossible child.
    paths.add(userConfigDirectory);
    paths.add(resolvePolicyDenyPath(userConfigDirectory));
    addProtectedRoutingPins(userConfigDirectory, routingPins, paths);
  }
  const configs = new Set([
    // Git for Windows reads its system file below its own install (a machine root), never `etc` on the current drive.
    ...(process.env.GIT_CONFIG_SYSTEM === undefined
      ? defaultSystemGitConfigPaths().filter(path => path !== "/etc/gitconfig" || process.env.GIT_CONFIG_NOSYSTEM !== "1")
      : process.env.GIT_CONFIG_NOSYSTEM === "1" ? [] : [process.env.GIT_CONFIG_SYSTEM]),
    ...(process.env.GIT_CONFIG_GLOBAL ? [process.env.GIT_CONFIG_GLOBAL] : home ? [join(home, ".gitconfig"), join(userConfigDirectory!, "config")] : []),
  ]);
  const explicitConfigs = new Set([process.env.GIT_CONFIG_GLOBAL, process.env.GIT_CONFIG_SYSTEM]);
  for (const config of configs) {
    // Only optional defaults may be omitted below regular files. An explicit
    // override remains a required deny even when its current parent blocks it.
    const blocker = regularFileAncestor(config);
    if (explicitConfigs.has(config) || blocker === undefined) {
      addConfiguredGitHookPaths(config, workingDirectories, paths, routingPins, budget);
    } else if (!paths.has(blocker) && workingDirectories.some(root =>
      isPhysicalPathWithin(root, blocker) || isPhysicalPathWithin(root, resolvePolicyPath(blocker, process.cwd())))) {
      throw Object.assign(new Error("ENOTDIR: inherited sandbox configuration has a writable regular-file ancestor"), { code: "ENOTDIR" });
    }
  }
}

/** Returns, per root, the nearest folder at or above it that holds a `.git`. */
function addInheritedGitHookPaths(roots: readonly string[], paths: Set<string>, routingPins: Set<string>, budget: GitMetadataBudget): ReadonlyMap<string, string> {
  addInheritedGitConfigHookPaths(roots, paths, routingPins, budget);
  const repositories = new Map<string, string>();
  for (const root of roots) {
    let current = root;
    for (let depth = 0; depth < MAX_REPOSITORY_ANCESTORS; depth += 1) {
      const marker = join(current, ".git");
      let identity;
      try { identity = lstatSync(marker); }
      catch (error) { if (!isMissingPath(error)) throw error; }
      if (identity?.isSymbolicLink()) throw new Error("Linked sandbox Git markers are unsupported");
      if (identity?.isDirectory() || identity?.isFile()) {
        repositories.set(root, current);
        let gitDir = marker;
        if (identity.isFile()) {
          const pointer = readGitMetadata(marker, budget) ?? "";
          const match = /^gitdir: ([^\r\n\0]+)$/u.exec(pointer);
          if (match === null) break;
          gitDir = resolvePolicyPath(match[1]!, current);
        }
        const contexts = [current, gitDir];
        for (const name of ["config", "config.worktree"]) addConfiguredGitHookPaths(join(gitDir, name), contexts, paths, routingPins, budget, new Set(), 0, false);
        const commonPath = readGitMetadata(join(gitDir, "commondir"), budget);
        if (commonPath !== undefined) {
          if (!commonPath || /[\r\n\0]/u.test(commonPath)) throw new Error("Invalid sandbox Git common directory");
          const commonDir = resolvePolicyPath(commonPath, gitDir);
          addConfiguredGitHookPaths(join(commonDir, "config"), contexts, paths, routingPins, budget, new Set(), 0, false);
        }
        break;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
      if (depth === MAX_REPOSITORY_ANCESTORS - 1) throw new Error("Sandbox Git hook ancestry exceeds its depth limit");
    }
  }
  return repositories;
}

function hasGitHead(directory: string): boolean {
  try { return lstatSync(join(directory, "HEAD")).isFile(); }
  catch (error) { if (isMissingPath(error)) return false; throw error; }
}

// Filesystem-only classification; a bare layout deliberately remains a non-worktree root.
export function findNonRepositoryWriteRoots(writeRoots: readonly string[]): string[] {
  return classifyNonRepositoryWriteRoots(writeRoots, gitMetadataBudget());
}

function classifyNonRepositoryWriteRoots(writeRoots: readonly string[], budget: GitMetadataBudget): string[] {
  return [...new Set(writeRoots.map(root => resolvePolicyPath(root, process.cwd())))].filter(root => {
    let current = root;
    for (let depth = 0; depth < MAX_REPOSITORY_ANCESTORS; depth += 1) {
      try {
        const marker = lstatSync(join(current, ".git"));
        if (marker.isDirectory() && hasGitHead(join(current, ".git"))) return false;
        if (marker.isFile()) {
          const pointer = readGitMetadata(join(current, ".git"), budget) ?? "";
          const match = /^gitdir: ([^\r\n\0]+)$/.exec(pointer);
          if (match !== null && hasGitHead(resolvePolicyPath(match[1]!, current))) return false;
        }
        if (marker.isSymbolicLink()) throw new Error("Linked sandbox Git markers are unsupported");
      } catch (error) { if (!isMissingPath(error)) throw error; }
      const parent = dirname(current);
      if (parent === current) return true;
      current = parent;
    }
    throw new Error("Sandbox repository ancestry exceeds its depth limit");
  });
}

function gitStoresAllowanceSpent({ lookups, rowBytes, metadataBytes }: GitMetadataBudget): boolean {
  return lookups <= 0 || rowBytes <= 0 || metadataBytes < MAX_GIT_METADATA_TOTAL_BYTES / 2;
}

function policyBytes(paths: Iterable<string>): number {
  let total = 0;
  for (const path of paths) total += Buffer.byteLength(path);
  return total;
}

// The rule here: what is not recognised stays closed. `modules` and `worktrees` are read-only as a whole, and a store in them is
// recognised only by names that are themselves protected.

// The stores directly below a container. Submodule names may contain slashes, so a folder without a configuration is a group and is
// searched. A link is held with its target, never opened, and nothing is looked up behind it: it can lead to a share.
function* storesOf(folder: string, worktrees: boolean, rows: Set<string>, controls: GitControls): Generator<string> {
  const { budget, routingPins } = controls;
  budget.lookups -= 1;
  for (const name of readdirSync(folder)) {
    if (gitStoresAllowanceSpent(budget)) return;
    budget.lookups -= 1;
    const path = join(folder, name);
    const kind = gitEntryIdentity(path)?.kind;
    if (kind === "link") {
      addProtectedRoutingPins(path, routingPins);
      rows.add(path);
    } else if (kind === "directory") {
      if (worktrees || gitEntryIdentity(join(path, "config"))?.kind === "file") yield path;
      else yield* storesOf(path, false, rows, controls);
    }
  }
}

// The checkout a store belongs to and its `.git` file. Only a checkout inside a write root matters, and a path outside one is not
// looked up.
function storeCheckout(directory: string, configuration: string | undefined, { roots, budget }: GitControls): { folder: string; marker: string } | undefined {
  let marker: string | undefined;
  if (configuration === undefined) marker = readGitMetadata(join(directory, "gitdir"), budget);
  else {
    // With this extension Git keeps `core.worktree` in `config.worktree`.
    const perWorktree = /worktreeconfig/iu.test(configuration) ? readGitMetadata(join(directory, "config.worktree"), budget) ?? "" : "";
    for (const content of [configuration, perWorktree]) {
      for (const { section, key, value } of gitConfigSettings(content)) {
        if (section === "core" && key === "worktree") marker = join(decodeGitConfigPath(value), ".git");
      }
    }
  }
  if (!marker || /[\r\n\0]/u.test(marker)) return undefined;
  marker = resolve(directory, marker);
  return roots.some(root => isPhysicalPathWithin(root, marker)) ? { folder: dirname(marker), marker } : undefined;
}

// What the configuration of one store points to. A relative hook path is relative to the checkout.
function addGitStoreTargets(
  directory: string, { loaderPaths, routingPins, budget, inheritedPerStore }: GitControls, checkout?: string, configuration?: string,
): void {
  const contexts = [directory, dirname(directory), ...(checkout === undefined ? [] : [checkout])];
  if (inheritedPerStore) addInheritedGitConfigHookPaths(contexts, loaderPaths, routingPins, budget);
  for (const name of ["config", "config.worktree"]) {
    const file = join(directory, name);
    const kind = gitEntryIdentity(file)?.kind;
    const content = (): string => (name === "config" ? configuration : undefined) ?? readGitMetadata(file, budget) ?? "";
    if (kind === undefined || kind === "file" && !/hookspath|include/iu.test(content())) continue;
    addConfiguredGitHookPaths(file, contexts, loaderPaths, routingPins, budget, new Set(), 0, false);
  }
}

function addGitContainers(directory: string, rows: Set<string>, controls: GitControls, parent?: GitStore): void {
  for (const name of ["worktrees", "modules"]) {
    const path = join(directory, name);
    const kind = gitEntryIdentity(path)?.kind;
    if (kind === "directory") {
      const container: GitContainer = { path, openStores: [], ...(parent === undefined ? {} : { parent }) };
      controls.containers.push(container);
      parent?.containers.push(container);
      continue;
    }
    // Here a fixed rule of the macOS profile covers the name.
    if (kind === undefined && process.platform === "darwin" && /\/\.git(?:\/(?:modules|worktrees)\/[^/]+)*$/iu.test(directory)) continue;
    if (kind === "link") addProtectedRoutingPins(path, controls.routingPins);
    rows.add(path);
  }
}

// A metadata directory of a write root's own repository.
function addGitStoreControls(directory: string, controls: GitControls): void {
  if (controls.stores.has(directory)) return;
  controls.stores.set(directory, gitEntryIdentity(directory));
  addGitStoreTargets(directory, controls);
  for (const entry of storeControlEntries(directory, controls.budget)) controls.paths.add(join(directory, entry));
  addGitContainers(directory, controls.paths, controls);
}

function readGitStore(path: string, container: GitContainer, controls: GitControls): GitStore {
  const worktree = basename(container.path) === "worktrees";
  const { budget, loaderPaths } = controls;
  const store: GitStore = { path, container, rows: new Set(), containers: [], opened: false };
  const targets = { ...controls, loaderPaths: new Set<string>() };
  const configuration = worktree ? undefined : readGitMetadata(join(path, "config"), budget) ?? "";
  const checkout = storeCheckout(path, configuration, controls);
  addGitStoreTargets(path, targets, checkout?.folder, configuration);
  if (worktree && checkout !== undefined) {
    // The common configuration applies to this checkout too, and a relative hook path starts here.
    const shared = join(dirname(container.path), "config");
    container.namesTargets ??= /hookspath|include/iu.test(readGitMetadata(shared, budget) ?? "");
    if (container.namesTargets) addConfiguredGitHookPaths(shared, [checkout.folder], targets.loaderPaths, targets.routingPins, budget, new Set(), 0, false);
  }
  if (checkout !== undefined && gitEntryIdentity(checkout.marker)?.kind === "file") targets.loaderPaths.add(checkout.marker);
  // The configuration files are controls themselves.
  for (const file of ["config", "config.worktree"]) targets.loaderPaths.delete(join(path, file));
  for (const target of targets.loaderPaths) {
    if (loaderPaths.has(target)) continue;
    loaderPaths.add(target);
    budget.rowBytes -= Buffer.byteLength(target);
  }
  // The macOS patterns name the controls below any folder called .git. A linked worktree takes the others from the common directory.
  if (process.platform !== "darwin" || !/\/\.git\//iu.test(path)) {
    for (const entry of worktree ? ["gitdir", "commondir", "config.worktree", "ave.id"] : storeControlEntries(path, budget)) {
      if (entry !== "ave.id" || gitEntryIdentity(join(path, entry)) !== undefined) store.rows.add(join(path, entry));
    }
  }
  addGitContainers(path, store.rows, controls, store);
  return store;
}

/** False when the allowance ended first: what the rest of the configuration points to is then unknown. */
function openGitStores(controls: GitControls): boolean {
  const { containers, stores, paths, routingPins, budget } = controls;
  if (containers.length === 0) return true;
  const own = [...stores.keys()];
  const [one, other] = [containers[0]!.path, dirname(containers[0]!.path)].map(directory => {
    const targets = new Set<string>();
    addInheritedGitConfigHookPaths([directory], targets, routingPins, budget);
    return [...targets].join("\0");
  });
  const perStore = { ...controls, inheritedPerStore: one !== other };
  const found: GitStore[] = [];
  // The list grows while it is read: outer folders first.
  for (const container of containers) {
    const rows = new Set<string>();
    for (const path of storesOf(container.path, basename(container.path) === "worktrees", rows, perStore)) {
      if (!stores.has(path)) found.push(readGitStore(path, container, perStore));
    }
    for (const row of rows) paths.add(row);
    if (gitStoresAllowanceSpent(budget)) return false;
  }
  for (const store of found) {
    if (store.container.parent?.opened === false) continue;
    // Seatbelt names an open store twice, and every other system once.
    const bytes = policyBytes(store.rows) + policyBytes(store.containers.map(({ path }) => path))
      + Buffer.byteLength(JSON.stringify(store.path)) * (process.platform === "darwin" ? 2 : 1);
    if (bytes > budget.rowBytes) continue;
    budget.rowBytes -= bytes;
    store.opened = true;
    store.container.openStores.push(store.path);
    stores.set(store.path, gitEntryIdentity(store.path));
    for (const row of store.rows) paths.add(row);
  }
  // The checkouts in use are open whatever else is found.
  for (const path of own) {
    containers.filter(container => container.parent?.opened !== false && isPhysicalPathWithin(container.path, path))
      .toSorted((left, right) => right.path.length - left.path.length)[0]?.openStores.push(path);
  }
  return true;
}

/** A closed container is a read-only grant, not a deny: the open stores are write grants inside it. */
export function closedGitContainerRows(containers: readonly ClosedGitContainer[]): PolicyGrantRow[] {
  return containers.flatMap(({ path, openStores }) => [
    policyGrantRow(path, "ro", "launch-grant", true), ...openStores.map(store => policyGrantRow(store, "rw", "launch-grant", true)),
  ]);
}

export class SandboxGitWriteRootChangedError extends Error {
  constructor() {
    super("Sandbox Git cleanup write root identity changed during invocation");
    this.name = "SandboxGitWriteRootChangedError";
  }
}

/** Keep what the final write roots can reach, without reading the disk again. */
export function restrictSandboxGitControlSnapshot(
  snapshot: SandboxGitControlSnapshot, effectiveWriteRoots: readonly string[],
  isPathExcluded = snapshot.isPathExcluded,
): SandboxGitControlSnapshot {
  const effective = new Set(effectiveWriteRoots.map(root => resolve(root)));
  const roots = new Map([...snapshot.roots].filter(([root]) => effective.has(root) && !isPathExcluded?.(root)));
  const within = (path: string): boolean => !isPathExcluded?.(path) && [...roots.keys()].some(root => isPhysicalPathWithin(root, path));
  return {
    roots,
    bareRoots: new Set([...snapshot.bareRoots].filter(root => roots.has(root))),
    markers: new Map([...snapshot.markers].filter(([path]) => within(path))),
    markerStores: new Map([...snapshot.markerStores].filter(([path]) => within(path))),
    stores: new Map([...snapshot.stores].filter(([path]) => within(path))),
    absent: new Set([...snapshot.absent].filter(within)),
    ...(isPathExcluded ? { isPathExcluded } : {}),
  };
}

// The stores a write root's own marker resolves to, or undefined when the marker cannot be read.
function addGitControlPaths(marker: string, controls: GitControls, vacantMarkers?: string[]): readonly string[] | undefined {
  const { paths, routingPins, loaderPaths, budget } = controls;
  let entry;
  try { entry = lstatSync(marker); }
  catch (error) {
    if (isMissingPath(error)) {
      paths.add(marker);
      vacantMarkers?.push(marker);
      return [];
    }
    if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
  // A marker link is not a supported repository pointer. Never read its target as host metadata; regular gitdir pointer files cover linked worktrees.
  if (entry.isSymbolicLink()) throw new Error("Linked sandbox Git markers are unsupported");
  let gitDir = marker;
  if (entry.isFile()) {
    paths.add(marker);
    const pointer = readGitMetadata(marker, budget) ?? "";
    const match = /^gitdir: ([^\r\n\0]+)$/.exec(pointer);
    if (match === null) {
      if (pointer.startsWith("gitdir: ")) throw new Error("Invalid sandbox Git directory pointer");
      return [];
    }
    gitDir = addGitMetadataTarget(match[1]!, dirname(marker), paths, routingPins);
  } else if (!entry.isDirectory()) {
    throw new Error("Invalid sandbox Git marker");
  }
  // Inherited relative hook paths are relative to the repository, not its covering write grant.
  addInheritedGitConfigHookPaths([dirname(marker), gitDir], loaderPaths, routingPins, budget);
  addGitStoreControls(gitDir, controls);
  const commonPath = readGitMetadata(join(gitDir, "commondir"), budget);
  if (commonPath === undefined) return [gitDir];
  if (!commonPath || /[\r\n\0]/.test(commonPath)) throw new Error("Invalid sandbox Git common directory");
  const commonDir = addGitMetadataTarget(commonPath, gitDir, paths, routingPins);
  addGitStoreControls(commonDir, controls);
  return [gitDir, commonDir];
}

// Sensitive/application literal denies include absent paths. Linux Git controls alone use existing entries plus a recoverable post-command quarantine sweep. Only each write root's own repository is held: no write root is walked. Store locations come from their writers so changing a layout also changes this boundary. Routing paths supply identity only. Inherited write denies must be absolute literal denies independently emitted in the caller's final union; they can cover redundant descendants after every target is resolved.
export function buildMandatorySandboxWritePolicy(
  writeRoots: readonly FilesystemPathEntry[],
  userDataDir?: string,
  protectedRoutingPaths: readonly string[] = [],
  inheritedWriteDenies: readonly string[] = [],
  target?: "seatbelt",
  /** The project of a contained Windows command. Without it every missing `.git` stays denied. */
  project?: string,
): {
  allowWrite: string[];
  denyWrite: FilesystemPathEntry[];
  windowsRequiredWriteDenies: readonly string[];
  windowsVacantGitMarkers: readonly string[];
  /** `config.worktree` in the Git directory and the common directory each kept write root's own marker names, not in any other store. */
  windowsOwnWorktreeConfigs: readonly string[];
  routingPins: readonly string[];
  /** `link`: for `routing-link`, the protected name that is a symbolic link the container cannot mask. */
  narrowedWriteRoots: readonly { root: string; reason: "filesystem-access" | "routing-link" | "git-stores"; link?: string }[];
  /** Outside `denyWrite`: a deny would also close the open stores. */
  closedGitContainers: readonly ClosedGitContainer[];
  gitControlSnapshot?: SandboxGitControlSnapshot;
} {
  if (inheritedWriteDenies.some(path => !isAbsolute(path) || /[*?\[\]]/.test(path))) throw new Error("Invalid inherited sandbox write deny");
  const rootSnapshots = writeRoots.map(entry => {
    const original = typeof entry === "string" ? entry : entry.path;
    // A marked literal already carries the admitted identity; discovery must retain that canonical path.
    return { original, physical: typeof entry === "string" ? resolvePolicyPath(original, process.cwd()) : original };
  });
  const rootEntries = process.platform === "linux" || target === "seatbelt"
    ? [...SANDBOX_PROTECTED_ROOT_ENTRIES, ...SANDBOX_NAMED_ENTRIES]
    : SANDBOX_PROTECTED_ROOT_ENTRIES;
  const rootSpellings = [...new Set(rootSnapshots.flatMap(({ original, physical }) => [original, physical]))];
  const windowsNamedEntries = new Map<string, string>();
  const windowsProtectedBoundaries = [...rootSpellings];
  if (process.platform === "win32") {
    for (const { original, physical } of rootSnapshots) {
      // A grant on a file has no writable children.
      if (gitEntryIdentity(physical)?.kind === "file") continue;
      for (const root of new Set([original, physical])) {
        const carrier = join(root, ".ave");
        windowsProtectedBoundaries.push(carrier, resolvePolicyDenyPath(carrier));
        for (const entry of SANDBOX_NAMED_ENTRIES) windowsNamedEntries.set(join(root, entry), entry);
      }
    }
  }
  const configurationDirectory = process.platform === "win32" ? aveHomeConfigurationDirectory() : undefined;
  const paths = new Set([
    ...rootSpellings.flatMap((root) => rootEntries.map((entry) => join(root, entry))),
    ...windowsNamedEntries.keys(),
    // The configuration directory is a control boundary, including future files.
    join(aveHome(), AVE_HOME_CONFIGURATION_DIRECTORY),
    configurationDirectory === undefined ? permissionSettingsPath() : resolve(configurationDirectory, PERMISSION_SETTINGS_FILENAME),
    userApprovalFilePath(),
    egressGrantFilePath(),
    configurationDirectory === undefined ? userPolicyPath() : resolve(configurationDirectory, USER_POLICY_FILENAME),
    getAdminPolicyPath(),
    permissionsFilePath(),
    sandboxQuarantineRoot(),
    dirname(projectRulesDirectory(aveHome())),
    ...(userDataDir === undefined ? [] : [settingsFilePath(userDataDir)]),
  ]);
  const budget = gitMetadataBudget();
  const mandatoryPaths = new Set(paths);
  const routingPins = new Set<string>();
  const roots = [...new Set(rootSnapshots.map(root => root.physical))];
  const repositories = addInheritedGitHookPaths(roots, paths, routingPins, budget);
  const rootIdentities = new Map(roots.map(root => [root, gitEntryIdentity(root)] as const));
  const bareRoots = new Set(classifyNonRepositoryWriteRoots(roots, budget));
  const absent = new Set<string>();
  for (const root of bareRoots) {
    for (const entry of [...SANDBOX_BARE_REPOSITORY_ENTRIES, "hooks"]) {
      const path = join(root, entry);
      // Only macOS denies an absent name. Elsewhere, never manufacture a host bare-layout entry merely to mount a deny.
      if (process.platform !== "darwin" && gitEntryIdentity(path) === undefined) absent.add(path);
      else if (entry !== "hooks" || hasGitHead(root)) paths.add(path);
    }
  }
  const revoked = new Set<string>();
  const narrowed = new Map<string, { reason: "filesystem-access" | "routing-link" | "git-stores"; link?: string }>();
  const revoke = (root: string, reason: "filesystem-access" | "routing-link" | "git-stores", link?: string): void => {
    // A surviving ancestor would re-open an incompletely discovered child.
    for (const candidate of roots) if (isPhysicalPathWithin(candidate, root)) {
      revoked.add(candidate);
      narrowed.set(candidate, link === undefined ? { reason } : { reason, link });
    }
  };
  const discovered = new Set<string>();
  const windowsVacantGitMarkers: string[] = [];
  const discoveredRoutingPins = new Set<string>();
  const markers = new Map<string, GitControlEntryIdentity | undefined>();
  const markerStores = new Map<string, readonly string[]>();
  const stores = new Map<string, GitControlEntryIdentity | undefined>();
  const controls: GitControls = { paths: discovered, routingPins: discoveredRoutingPins, loaderPaths: paths, budget, roots, stores, containers: [], inheritedPerStore: true };
  for (const root of roots) {
    const marker = join(root, ".git");
    // A root no local route proves loses its write grant.
    const own = withLocalityDecision(() => routeLocality(root) === "local")
      ? addGitControlPaths(marker, controls, process.platform === "win32" ? windowsVacantGitMarkers : undefined) : undefined;
    if (own === undefined) { revoke(root, "filesystem-access"); continue; }
    markers.set(marker, gitEntryIdentity(marker));
    markerStores.set(marker, own);
  }
  if (!openGitStores(controls)) {
    for (const root of roots) {
      if (markerStores.get(join(root, ".git"))?.length || controls.containers.some(({ path }) => isPhysicalPathWithin(root, path))) revoke(root, "git-stores");
    }
  }
  if (process.platform === "linux") {
    // Missing Git binds manufacture host mountpoints and can change repository interpretation. The post-command owner handles newly created controls.
    for (const path of discovered) if (gitEntryIdentity(path) === undefined) { discovered.delete(path); absent.add(path); }
  }
  if (process.platform === "linux" || target === "seatbelt") {
    const literalWriteDenies = new Set([...paths, ...inheritedWriteDenies]);
    for (const path of paths) addProtectedRoutingPins(path, routingPins, literalWriteDenies);
    for (const path of discovered) addProtectedRoutingPins(path, discoveredRoutingPins, literalWriteDenies);
    for (const path of protectedRoutingPaths) addProtectedRoutingPins(path, routingPins, literalWriteDenies);
  }
  if (process.platform === "linux") {
    // A bind mount follows a routing symlink to its target; it cannot pin the directory entry while leaving that entry's parent writable. Remove every grant that could replace the link. Independent child and sibling grants remain available because they do not make the routing parent writable.
    for (const routingPath of [...routingPins, ...discoveredRoutingPins]) {
      const routingParent = dirname(routingPath);
      for (const root of roots) {
        if (isPhysicalPathWithin(root, routingParent)) revoke(root, "routing-link", routingPath);
      }
    }
  }
  const retained = roots.filter(root => !revoked.has(root));
  const withinRetained = (path: string): boolean => retained.some(root => isPhysicalPathWithin(root, path));
  const closedGitContainers = controls.containers.filter(({ path, parent }) => parent?.opened !== false && withinRetained(path))
    .map(({ path, openStores }) => ({ path, openStores: openStores.filter(withinRetained) }));
  // A Windows container reads a write-denied absent name as unreadable, so git would not find a repository above it. Such a marker loses its deny
  // when a folder above, up to an enclosing writable root, has a `.git`. The project's own marker never does.
  const projectRoot = project === undefined ? undefined : resolvePolicyPath(project, process.cwd());
  const enclosedVacantMarkers = new Set(projectRoot === undefined ? [] : windowsVacantGitMarkers.filter((marker) => {
    const own = dirname(marker), repository = repositories.get(own);
    return repository !== undefined && retained.some(root => isPhysicalPathWithin(root, repository))
      && !(isPhysicalPathWithin(own, projectRoot) && isPhysicalPathWithin(projectRoot, own));
  }));
  for (const path of discovered) {
    if (enclosedVacantMarkers.has(path)) continue;
    // Revoked roots are read-only through the default filesystem jail. Never put a deny on their ancestor: it would also override retained child grants.
    if (retained.some(root => isPhysicalPathWithin(root, path) || isPhysicalPathWithin(path, root))
      || !roots.some(root => isPhysicalPathWithin(root, path))) {
      paths.add(path);
    }
  }
  for (const path of discoveredRoutingPins) {
    if (retained.some(root => isPhysicalPathWithin(root, path) || isPhysicalPathWithin(path, root))
      || !roots.some(root => isPhysicalPathWithin(root, path))) routingPins.add(path);
  }
  // Preserve both the directory entry and its target when a setting is a link.
  const windowsRequiredWriteDenies = new Set<string>();
  const ownWorktreeConfigs = new Set(process.platform === "win32"
    ? retained.flatMap(root => markerStores.get(join(root, ".git")) ?? []).map(store => join(store, "config.worktree")) : []);
  const windowsOwnWorktreeConfigs = new Set<string>();
  const resolvedDenyPaths = [...new Set([...paths].flatMap((path) => {
    const physical = resolvePolicyDenyPath(path);
    const name = windowsNamedEntries.get(path);
    if (name !== undefined) {
      if (path.toLowerCase() !== physical.toLowerCase()
        && windowsProtectedBoundaries.some(boundary => isPhysicalPathWithin(physical, boundary))) {
        throw new Error(t("sandboxPolicy.namedEntryLinksToWriteBoundary", { entry: name }));
      }
      windowsRequiredWriteDenies.add(path);
      windowsRequiredWriteDenies.add(physical);
    }
    if (mandatoryPaths.has(path)) mandatoryPaths.add(physical);
    if (ownWorktreeConfigs.has(path)) windowsOwnWorktreeConfigs.add(nativeWriteDenyPath(path)).add(nativeWriteDenyPath(physical));
    return [path, physical];
  }))];
  // Resolve every child first so a linked loader keeps its physical deny even
  // when its lexical spelling is already covered by a denied parent directory.
  // Windows may omit an inherited deny during ACL narrowing; retain its full
  // mandatory set until that later platform-specific decision has finished.
  const compacted = minimalLiteralDenyPaths(resolvedDenyPaths, process.platform === "win32" ? [] : inheritedWriteDenies);
  const entries: FilesystemPathEntry[] = [...new Set([...compacted, ...windowsRequiredWriteDenies])]
    .map((path) => /[*?\[\]]/.test(path) || (windowsRequiredWriteDenies.has(path) && path.includes("%")) ? { path, literal: true } : path);
  // Linux consumes routing links only to revoke covering grants. Replaying one as a deny bind would follow its target and could mask an unrelated subtree.
  if (process.platform !== "linux" && target !== "seatbelt") {
    entries.push(...[...routingPins].map(path => ({ path, literal: true } as const)));
  }
  // Backend globs cover future controls at any depth without denying ordinary object, ref, index and HEAD updates in existing metadata directories.
  if (process.platform === "darwin" && target !== "seatbelt") entries.push(...MAC_GIT_CONTROL_GLOBS);
  // Mandatory loader denies scale with admitted root lengths, not metadata discovery.
  const backendEntries = nativeWriteDenyEntries(entries);
  const backendMandatoryPaths = new Set([...mandatoryPaths].map(nativeWriteDenyPath));
  assertSandboxWritePolicySize([...backendEntries, ...closedGitContainers.flatMap(({ path, openStores }) => [path, ...openStores])], backendMandatoryPaths);
  return {
    allowWrite: retained, denyWrite: backendEntries,
    windowsRequiredWriteDenies: [...windowsRequiredWriteDenies].map(nativeWriteDenyPath),
    windowsVacantGitMarkers: windowsVacantGitMarkers.filter(marker => !enclosedVacantMarkers.has(marker)),
    windowsOwnWorktreeConfigs: [...windowsOwnWorktreeConfigs],
    routingPins: [...routingPins],
    narrowedWriteRoots: [...narrowed].map(([root, entry]) => ({ root, ...entry })),
    closedGitContainers,
    ...(process.platform === "linux" ? { gitControlSnapshot: restrictSandboxGitControlSnapshot(
      { roots: rootIdentities, bareRoots, markers, markerStores, stores, absent }, retained) } : {}),
  };
}

/** Whether a command isolated to `writeRoots` can write a path, by the same denials its container gets. */
export function createSandboxWriteTest(writeRoots: readonly string[]): (path: string) => boolean {
  const fold = (path: string): string => caseFoldForMatch(canonicalizePathForMatch(path));
  const within = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);
  const roots = writeRoots.map(fold);
  let closed: ((path: string) => boolean) | undefined;
  return path => {
    const asked = fold(path);
    if (!roots.some(root => within(asked, root))) return false;
    if (closed === undefined) {
      const { denyWrite, closedGitContainers } = withLocalityDecision(() => buildMandatorySandboxWritePolicy(writeRoots));
      const isPattern = (entry: FilesystemPathEntry): entry is string => typeof entry === "string" && /[*?[\]]/u.test(entry);
      const patterns = denyWrite.filter(isPattern).map(entry => new RegExp(globToRegex(entry), "u"));
      const denied = denyWrite.filter(entry => !isPattern(entry)).map(entry => fold(typeof entry === "string" ? entry : entry.path));
      const containers = closedGitContainers.map(entry => ({ path: fold(entry.path), open: entry.openStores.map(fold) }));
      closed = at => denied.some(entry => within(at, entry)) || patterns.some(pattern => pattern.test(at))
        || containers.some(entry => within(at, entry.path) && !entry.open.some(store => within(at, store)));
    }
    return !closed(asked);
  };
}

export function buildSeatbeltSandboxWritePolicy(
  writeRoots: readonly FilesystemPathEntry[],
  userDataDir?: string,
  protectedRoutingPaths: readonly string[] = [],
  inheritedWriteDenies: readonly string[] = [],
) {
  if (process.platform !== "darwin") throw new Error("Seatbelt write policy requires macOS");
  const { allowWrite, denyWrite, narrowedWriteRoots, routingPins, closedGitContainers } = buildMandatorySandboxWritePolicy(
    writeRoots, userDataDir, protectedRoutingPaths, inheritedWriteDenies, "seatbelt",
  );
  return {
    allowWrite,
    narrowedWriteRoots,
    routingPins,
    closedGitContainers,
    literalRows: denyWrite.map(entry =>
      policyFloorRow(typeof entry === "string" ? entry : entry.path, "ro", "protected-name", true)),
    patternRows: MAC_GIT_CONTROL_GLOBS.map(path => policyFloorRow(path, "ro", "protected-name", false)),
  };
}
