// Store project rules under app home, never in the repository; identity uses the eligible repository root or cwd canonical realpath and only rules-language specifiers are persisted.
import { readdir } from "node:fs/promises";
import { closeSync, constants, fstatSync, lstatSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { bindAveHomeFiles, openNonblockingReadOnlyFileSync, withAveHomeAuthorityLock, writeAveHomeAuthorityFileAsync } from "../../shared/ave-home-authority.js";
import { isMissingPathError, PRIVATE_DIR_MODE } from "../../lib/atomic-file.js";
import { captureApprovalWorkingDirectory } from "../user-approval-store.js";
import { captureShellWorkingDirectoryIdentity, sameShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "../shell-working-directory-identity.js";
import { caseFoldForMatch } from "../sensitive-paths.js";
import type { ScopedPermissionRuleError } from "../../shared/permissions-events.js";
import type { PermissionRule } from "../permission-manager.js";
import { PermissionRulesFileCorruptError, inertRulePatterns, invalidJsonDetail, unverifiedDenyRules, validateRuleList } from "./rule-files.js";
import { assertAveHomeInputWritable, readAveHomeInput } from "../../shared/ave-home-trust.js";
import { withShellPolicyMutation } from "../shell-policy-handoff.js";
import { admitLocalPath, admitLocalRoute, localFs, rethrowLocalityFailure, withLiveLookups, withLocalityDecision } from "../../shared/local-path-io.js";

import { assertApprovalPersistenceCurrent, commitApprovalFile, type ApprovalPersistenceGuard } from "../approval-persistence-guard.js";

export interface ProjectRulesFile {
  version: 1;
  // Canonical project root; must agree with the file name's identity.
  projectRoot: string;
  rules: PermissionRule[];
  updatedAt: string;
}

export interface ProjectRulesLocation {
  filePath: string;
  projectRoot: string;
  identity: string;
}

const MAX_REPOSITORY_METADATA_BYTES = 65_536;

function repositoryEntry(path: string) {
  if (process.platform === "win32") {
    admitLocalPath(path);
    admitLocalRoute(dirname(path));
  }
  return lstatSync(path);
}

function isRepositoryDirectory(path: string): boolean {
  return (process.platform === "win32" ? localFs.stat(admitLocalRoute(path).verdict) : statSync(path)).isDirectory();
}

// Bound reads on the opened regular file, including concurrent growth.
function readRepositoryMetadata(path: string): string {
  const entry = repositoryEntry(path);
  if (!entry.isFile()) throw new Error("Invalid repository metadata");
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);
  const fd = process.platform === "win32" ? withLiveLookups(() => localFs.open(admitLocalRoute(path).verdict, flags)) : openNonblockingReadOnlyFileSync(path);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_REPOSITORY_METADATA_BYTES) throw new Error("Invalid repository metadata");
    const buffer = Buffer.alloc(MAX_REPOSITORY_METADATA_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > MAX_REPOSITORY_METADATA_BYTES) throw new Error("Invalid repository metadata");
    return buffer.toString("utf8", 0, length).trim();
  } finally {
    closeSync(fd);
  }
}

function isRepositoryMarker(marker: string): boolean {
  const entry = repositoryEntry(marker);
  let gitDir = marker;
  if (entry.isFile()) {
    const match = /^gitdir: ([^\r\n\0]+)$/.exec(readRepositoryMetadata(marker));
    if (!match) return false;
    gitDir = resolve(dirname(marker), match[1]);
  } else if (!entry.isDirectory()) {
    return false;
  }
  if (!isRepositoryDirectory(gitDir)) return false;
  const head = readRepositoryMetadata(join(gitDir, "HEAD"));
  if (!/^(?:ref: refs\/[^\s\0]+|[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(head)) return false;
  let commonDir = gitDir;
  let commonPath: string | undefined;
  try {
    commonPath = readRepositoryMetadata(join(gitDir, "commondir"));
  } catch (error) {
    rethrowLocalityFailure(error);
    if (!isMissingPathError(error)) throw error;
  }
  if (commonPath !== undefined) {
    if (!commonPath || /[\r\n\0]/.test(commonPath)) return false;
    commonDir = resolve(gitDir, commonPath);
    // Linked worktrees must point back to this checkout's own marker.
    const backlink = resolve(gitDir, readRepositoryMetadata(join(gitDir, "gitdir")));
    if (captureApprovalWorkingDirectory(backlink).identity !== captureApprovalWorkingDirectory(marker).identity) return false;
  }
  return isRepositoryDirectory(join(commonDir, "objects")) && isRepositoryDirectory(join(commonDir, "refs"));
}

interface ProjectRoot {
  readonly path: string;
  readonly markerPath: string | null;
}

export interface ProjectRuleRootBinding extends ProjectRoot {
  readonly directory: ShellWorkingDirectoryIdentity;
}

export class ProjectRuleScopeChangedError extends Error {
  constructor() {
    super("Project scope changed. Request a fresh approval.");
    this.name = "ProjectRuleScopeChangedError";
  }
}

// Nearest verified marker below home; uncertain discovery stays at cwd.
function discoverProjectRoot(projectCwd: string): ProjectRoot {
  const start = captureApprovalWorkingDirectory(projectCwd).path;
  const fallback = { path: start, markerPath: null };
  let home: string;
  try {
    const homePath = homedir();
    if (!isAbsolute(homePath)) return fallback;
    home = captureApprovalWorkingDirectory(homePath).path;
    if (dirname(home) === home) return fallback;
  } catch (error) {
    rethrowLocalityFailure(error);
    // Without a trustworthy home boundary, project rules stay at cwd.
    return fallback;
  }
  const homeKey = caseFoldForMatch(home);
  for (let dir = start, guard = 0; guard < 256; guard += 1) {
    const dirKey = caseFoldForMatch(dir);
    // Home and every ancestor of home may identify only an exact-cwd session.
    if (dir !== start && (homeKey === dirKey || homeKey.startsWith(`${dirKey.replace(/\/$/, "")}/`))) break;
    const markerPath = join(dir, ".git");
    try {
      if (isRepositoryMarker(markerPath)) return { path: dir, markerPath };
      // An invalid inner marker must not inherit an outer repository's allows.
      return fallback;
    } catch (error) {
      rethrowLocalityFailure(error);
      if (!isMissingPathError(error)) return fallback;
      // A present but incomplete marker is a boundary too.
      try {
        repositoryEntry(markerPath);
        return fallback;
      } catch (markerError) {
        rethrowLocalityFailure(markerError);
        if (!isMissingPathError(markerError)) return fallback;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fallback;
}

export function projectRootFor(projectCwd: string): string {
  return withLocalityDecision(() => discoverProjectRoot(projectCwd).path);
}

export function captureProjectRuleRootBinding(projectCwd: string): ProjectRuleRootBinding | undefined {
  return withLocalityDecision(() => {
    const root = discoverProjectRoot(projectCwd);
    const directory = captureShellWorkingDirectoryIdentity(root.path);
    if (directory === undefined) return undefined;
    return Object.freeze({ ...root, path: captureApprovalWorkingDirectory(directory.realpath).path, directory });
  });
}

export function matchesProjectRuleRootBinding(projectCwd: string, expected: ProjectRuleRootBinding): boolean {
  const actual = captureProjectRuleRootBinding(projectCwd);
  return actual !== undefined && actual.path === expected.path && actual.markerPath === expected.markerPath &&
    sameShellWorkingDirectoryIdentity(actual.directory, expected.directory);
}

// The directory a project rule saved from `projectCwd` applies to; shown in the dock before saving.
export function projectRuleRoot(projectCwd: string): string {
  return withLocalityDecision(() => captureApprovalWorkingDirectory(projectRootFor(projectCwd)).path);
}

// Canonical directory shared by rule persistence and sandbox write protection.
export function projectRulesDirectory(baseDir: string): string {
  return resolve(baseDir, "permissions", "project-rules");
}

export function projectRulesLocation(baseDir: string, projectCwd: string): ProjectRulesLocation {
  const { path, identity } = withLocalityDecision(() => captureApprovalWorkingDirectory(projectRootFor(projectCwd)));
  return {
    filePath: resolve(projectRulesDirectory(baseDir), `${identity}.json`),
    projectRoot: path,
    identity,
  };
}

// In a home refused at boot the file is unverified: it reads as absent apart from the deny rules it holds for its own project
// (R2 restriction overlay), and bytes that do not parse read as absent rather than corrupt.
// The same holds for a file pending review in the home content trust manifest.
export async function readProjectRulesFile(location: ProjectRulesLocation): Promise<ProjectRulesFile | null> {
  const input = await readAveHomeInput(location.filePath);
  if (input.status === "untrusted") return readUnverifiedProjectRulesFile(location, input.bytes);
  if (input.status === "absent") return null;
  const raw = input.bytes.toString("utf8");
  // The lock helper creates an empty placeholder before the first write.
  if (!raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new PermissionRulesFileCorruptError(location.filePath, invalidJsonDetail(error, raw));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PermissionRulesFileCorruptError(location.filePath, "not an object");
  }
  const file = parsed as Record<string, unknown>;
  if (file.version !== 1) throw new PermissionRulesFileCorruptError(location.filePath, `unsupported version ${String(file.version)}`);
  if (file.projectRoot !== location.projectRoot) {
    throw new PermissionRulesFileCorruptError(location.filePath, "projectRoot does not match the file identity");
  }
  const rules = validateRuleList(location.filePath, file.rules, { specifiersOnly: true, sourceText: raw, keepInertWildcards: "all" });
  return {
    version: 1,
    projectRoot: location.projectRoot,
    rules,
    updatedAt: typeof file.updatedAt === "string" ? file.updatedAt : "",
  };
}

function readUnverifiedProjectRulesFile(location: ProjectRulesLocation, bytes: Buffer): ProjectRulesFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const file = parsed as Record<string, unknown>;
  if (file.projectRoot !== location.projectRoot) return null;
  const rules = unverifiedDenyRules(file.rules, { specifiersOnly: true });
  return rules.length === 0 ? null : { version: 1, projectRoot: location.projectRoot, rules, updatedAt: "" };
}

export async function updateProjectRulesFile(
  location: ProjectRulesLocation,
  mutator: (file: ProjectRulesFile) => void,
  authority?: ApprovalPersistenceGuard,
): Promise<ProjectRulesFile> {
  // The store reads as absent in a refused home; rewriting it from that view would erase the user's file.
  assertAveHomeInputWritable(location.filePath);
  return withShellPolicyMutation(async () => {
    assertApprovalPersistenceCurrent(authority);
    await bindAveHomeFiles(location.filePath).mkdir(dirname(location.filePath), { recursive: true, mode: PRIVATE_DIR_MODE });
    return withAveHomeAuthorityLock(location.filePath, async () => {
      const existing = await readProjectRulesFile(location);
      const file: ProjectRulesFile = existing ?? {
        version: 1,
        projectRoot: location.projectRoot,
        rules: [],
        updatedAt: new Date().toISOString(),
      };
      const inert = inertRulePatterns(existing?.rules);
      mutator(file);
      file.rules = validateRuleList(location.filePath, file.rules, { specifiersOnly: true, keepInertWildcards: inert });
      file.updatedAt = new Date().toISOString();
      if (authority) {
        await commitApprovalFile(location.filePath, `${JSON.stringify(file, null, 2)}\n`, authority);
      } else {
        await writeAveHomeAuthorityFileAsync(location.filePath, `${JSON.stringify(file, null, 2)}\n`, 0o600);
      }
      return file;
    }, { createTarget: authority === undefined });
  });
}

// Exact stored identity; listing and revoke must not repeat repository discovery.
function storedProjectRulesLocation(baseDir: string, projectRoot: string): ProjectRulesLocation {
  const captured = captureApprovalWorkingDirectory(projectRoot);
  return {
    filePath: resolve(baseDir, "permissions", "project-rules", captured.identity + ".json"),
    projectRoot: captured.path,
    identity: captured.identity,
  };
}

// The rules file named by a stored identity, for revoking from a row the listing produced. It never re-runs discovery, so a file whose project root no longer resolves to its name can still be edited in place.
export function storedFileRulesLocation(baseDir: string, identity: string, projectRoot: string): ProjectRulesLocation {
  if (!/^[a-f0-9]{64}$/.test(identity)) throw new Error("Invalid project rules file identity");
  return { filePath: resolve(baseDir, "permissions", "project-rules", `${identity}.json`), projectRoot, identity };
}

// A listed project rules file with the identity its name stores.
export type StoredProjectRulesFile = ProjectRulesFile & { identity: string };

// Enumerate stored projects, retaining independent corruption errors. A file whose root no longer derives its own name is reported as an error and its rules are still listed, so they stay revocable by that stored identity.
export async function listStoredProjectRules(baseDir: string): Promise<{
  files: StoredProjectRulesFile[];
  errors: ScopedPermissionRuleError[];
}> {
  const directory = projectRulesDirectory(baseDir);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isMissingPathError(error)) return { files: [], errors: [] };
    throw error;
  }
  const files: StoredProjectRulesFile[] = [];
  const errors: ScopedPermissionRuleError[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const filePath = resolve(directory, name);
    try {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new PermissionRulesFileCorruptError(filePath, "invalid file identity");
      const identity = name.slice(0, -".json".length);
      // An unverified file (a refused home's, or one pending review) reads only as its deny rules; unparseable ones are absent, not listing errors.
      const input = await readAveHomeInput(filePath);
      if (input.status === "absent") continue;
      const unverified = input.status === "untrusted";
      const raw = input.bytes.toString("utf8");
      if (!raw.trim()) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch (error) {
        if (unverified) continue;
        throw new PermissionRulesFileCorruptError(filePath, invalidJsonDetail(error, raw));
      }
      const projectRoot = parsed && typeof parsed === "object" ? (parsed as { projectRoot?: unknown }).projectRoot : undefined;
      if (typeof projectRoot !== "string" || !isAbsolute(projectRoot)) {
        if (unverified) continue;
        throw new PermissionRulesFileCorruptError(filePath, "invalid project root");
      }
      const file = await readProjectRulesFile(storedFileRulesLocation(baseDir, identity, projectRoot));
      if (!file) continue;
      files.push({ ...file, identity });
      const location = storedProjectRulesLocation(baseDir, projectRoot);
      if (location.filePath !== filePath || location.projectRoot !== projectRoot) {
        console.error("[permission]", new PermissionRulesFileCorruptError(filePath, "projectRoot does not match the file identity"));
        errors.push({ filePath, errorCode: "rules-file-unavailable" });
      }
    } catch (error) {
      console.error("[permission]", error);
      errors.push({ filePath, errorCode: "rules-file-unavailable" });
    }
  }
  return { files, errors };
}
