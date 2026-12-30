import { isDeepStrictEqual } from "node:util";
import { dirname, isAbsolute, join, normalize, parse, relative, resolve } from "node:path";
import { aveHome } from "../shared/ave-home.js";
import { errorMessage } from "../shared/error-message.js";
import { buildSafeChildEnv } from "../tools/safe-env.js";
import { prepareVerifiedWorkspaceGitProbe } from "../shared/host-git-executable.js";
import { admitLocalPath, admitLocalRoute, localFs, withLocalityDecision } from "../shared/local-path-io.js";
import { tryNativeRealpath } from "../shared/shell-filesystem-path.js";
import { policyHomeAnchors } from "../shared/policy-home.js";
import { isWindowsNetworkOrDevicePath } from "../shared/shell-native-path.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { windowsHandleMetadata } from "../shared/verified-file-identity.js";
import { admitWindowsReparse, readWindowsBootDacls, readWindowsDacls, windowsObjectKey, windowsPathKey, type WindowsDaclFacts } from "../shared/windows-path-facts.js";
import { enclosingGitMetadataRows, type EnclosingGitMetadataRows } from "./enclosing-repository-policy.js";
import { readWorktreeGitfile, validateLinkedWorktreeGitdir } from "./linked-worktree-gitdir.js";

const MAX_DISCOVERY_ANCESTORS = 64;
let readEnabled = (): boolean => false;

export function configureEnclosingRepository(readSetting: () => boolean): void {
  readEnabled = readSetting;
}

function pathKey(path: string): string {
  const normalized = normalize(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isEnclosingPath(path: string, root: string): boolean {
  const suffix = relative(pathKey(root), pathKey(path));
  return suffix === "" || (!/^\.\.(?:[/\\]|$)/u.test(suffix) && !isAbsolute(suffix));
}

export function crossesEnclosingRootFloor(path: string, homeRoots: readonly string[], stateRoot: string): boolean {
  return pathKey(path) === pathKey(parse(path).root) || [...homeRoots, stateRoot].some(home => isEnclosingPath(home, path))
    || isEnclosingPath(path, stateRoot);
}

function inspect(path: string, missing = false) {
  if (!isAbsolute(path) || isWindowsNetworkOrDevicePath(path)) throw new Error("Repository path is not local");
  const route = admitLocalRoute(path, { projectMissing: missing });
  if (route.followedLink || route.physical === undefined || pathKey(path) !== pathKey(route.physical)) throw new Error("Repository path has an alias");
  const stat = localFs.lstatBigint(admitLocalPath(path));
  if (process.platform !== "win32") {
    let existing = path;
    while (localFs.lstatBigint(admitLocalPath(existing)) === undefined) {
      const parent = dirname(existing);
      if (existing === parent) throw new Error("Repository path has no local ancestor");
      existing = parent;
    }
    const physical = localFs.realpathNative(admitLocalRoute(existing).verdict);
    if (pathKey(existing) !== pathKey(physical)) throw new Error("Repository path has an alias");
  }
  return stat;
}

function requireDirectory(path: string): void {
  if (inspect(path)?.isDirectory() !== true) throw new Error("Repository directory is unavailable");
}

function ownerObservation(paths: readonly string[], inventory?: readonly WindowsDaclFacts[]): string {
  if (process.platform === "win32") {
    const rows = inventory ?? readWindowsDacls(paths);
    if (rows.length !== paths.length || rows.some((row, i) => row.exists !== true || admitWindowsReparse(row, "evidence") !== true
      || !row.canonical || windowsPathKey(row.canonical) !== windowsPathKey(paths[i] ?? "") || row.dacl?.owner !== row.currentUserSid)) {
      throw new Error("Repository owner could not be verified");
    }
    // Only the first observation can yield. Bind each returned owner to the current ordinary object
    // and change time before Git sees the layout. Every later check reads the DACL synchronously.
    if (inventory) for (const [i, path] of paths.entries()) {
      const row = rows[i];
      const current = windowsHandleMetadata(path, true);
      if (!row?.changeTime || !current || (current.attributes & 0x400) !== 0
        || current.changeTime !== row.changeTime || windowsObjectKey(current) !== windowsObjectKey(row)) {
        throw new Error("Repository owner changed during discovery");
      }
    }
    return JSON.stringify(rows.map(row => [row.currentUserSid, windowsObjectKey(row)]));
  }
  const uid = process.geteuid?.();
  return JSON.stringify(paths.map(path => {
    const stat = inspect(path);
    if (uid === undefined || stat?.uid !== BigInt(uid)) throw new Error("Repository owner could not be verified");
    return [String(stat.dev), String(stat.ino), uid];
  }));
}

interface EnclosingRepositoryLayout {
  readonly root: string;
  readonly marker: string;
  readonly gitdir: string;
  readonly common: string;
  readonly markerFile: boolean;
  readonly submodule?: { readonly marker: string; readonly modules: string };
  readonly ownerPaths: readonly string[];
  readonly discoveryEntries: readonly string[];
  readonly routingEntries: readonly string[];
}

function submoduleCarrier(root: string, gitdir: string, anchors: readonly string[], state: string, entries: string[]) {
  let parent = dirname(root);
  for (let depth = 0; depth < MAX_DISCOVERY_ANCESTORS && !crossesEnclosingRootFloor(parent, anchors, state); depth++) {
    const marker = join(parent, ".git");
    const entry = inspect(marker, true);
    if (entry !== undefined) {
      const modules = join(marker, "modules");
      if (!entry.isDirectory() || pathKey(gitdir) === pathKey(modules) || !isEnclosingPath(gitdir, modules)) return;
      requireDirectory(modules);
      return { marker, modules };
    }
    entries.push(marker);
    parent = dirname(parent);
  }
}

export function seatbeltSupportsEnclosingMetadata(grant: Pick<EnclosingRepositoryGrant, "root" | "gitdir" | "common">): boolean {
  return [grant.gitdir, grant.common].every(path => path !== grant.root && isEnclosingPath(path, grant.root));
}

function nearestLayout(project: string, cwd: string): EnclosingRepositoryLayout {
  if (!isEnclosingPath(cwd, project)) throw new Error("Shell cwd is outside the project");
  const configuredState = aveHome();
  const state = tryNativeRealpath(configuredState) ?? configuredState;
  const anchors = [...policyHomeAnchors(), configuredState];
  requireDirectory(project);
  requireDirectory(cwd);
  const discoveryEntries: string[] = [];
  let local = true;
  let path = cwd;
  for (let depth = 0; depth < MAX_DISCOVERY_ANCESTORS && !crossesEnclosingRootFloor(path, anchors, state); depth++) {
    const marker = join(path, ".git");
    const entry = inspect(marker, true);
    if (entry !== undefined) {
      if (local) throw new Error("Project already has a repository marker");
      if (!entry.isDirectory() && !entry.isFile()) throw new Error("Repository marker is not a file or directory");
      const markerFile = entry.isFile();
      const gitdir = markerFile ? readWorktreeGitfile(path) : marker;
      if (crossesEnclosingRootFloor(gitdir, anchors, state)) {
        throw new Error("Git directory overlaps a protected root");
      }
      requireDirectory(gitdir);
      const commonFile = join(gitdir, "commondir");
      const routingEntries = [marker, commonFile, join(gitdir, "gitdir")];
      const linked = inspect(commonFile, true) === undefined ? undefined : validateLinkedWorktreeGitdir(path);
      if (linked !== undefined && (!linked.ok || pathKey(linked.gitdir) !== pathKey(gitdir))) {
        throw new Error("Linked worktree association could not be verified");
      }
      if (linked === undefined && inspect(join(gitdir, "gitdir"), true) !== undefined) {
        throw new Error("Ordinary Git directory contains a worktree backlink");
      }
      const common = linked?.common ?? gitdir;
      if (crossesEnclosingRootFloor(common, anchors, state)) {
        throw new Error("Common Git directory overlaps a protected root");
      }
      if (process.platform === "darwin" && !seatbeltSupportsEnclosingMetadata({ root: path, gitdir, common })) {
        throw new Error("macOS requires Git metadata inside the enclosing worktree");
      }
      const submodule = markerFile && linked === undefined ? submoduleCarrier(path, gitdir, anchors, state, discoveryEntries) : undefined;
      if (markerFile && linked === undefined && submodule === undefined) {
        throw new Error("Git file has no verified worktree association");
      }
      const ownerPaths = [...new Set([path, marker, gitdir, common,
        ...(submodule === undefined ? [] : [submodule.marker, submodule.modules]),
        ...(linked === undefined ? [] : [dirname(gitdir), commonFile, join(gitdir, "gitdir")])])];
      return { root: path, marker, gitdir, common, markerFile, submodule, ownerPaths, discoveryEntries, routingEntries };
    }
    discoveryEntries.push(marker);
    if (pathKey(path) === pathKey(project)) local = false;
    path = dirname(path);
  }
  throw new Error("No enclosing repository before the protected root or discovery limit");
}

function routedPath(stdout: string): string[] {
  return stdout.trimEnd().split(/\r?\n/u).map(line => normalize(line));
}

function probeEnvironment(): NodeJS.ProcessEnv {
  const env = buildSafeChildEnv({});
  for (const key of Object.keys(env)) {
    if (/^GIT_/iu.test(key)) delete env[key];
  }
  return {
    ...env,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export interface EnclosingRepositoryGrant {
  readonly root: string;
  readonly marker: string;
  readonly markerFile: boolean;
  readonly gitdir: string;
  readonly common: string;
  readonly safeDirectory?: string;
  readonly rows: EnclosingGitMetadataRows;
  readonly movementPins: readonly string[];
  verify(): void;
}

export async function discoverEnclosingRepository(
  project: string | undefined, cwd: string, signal?: AbortSignal, onRefused?: (reason: string) => void,
): Promise<EnclosingRepositoryGrant | undefined> {
  const refuse = (reason: string): undefined => { onRefused?.(reason); return undefined; };
  if (process.platform !== "win32" && process.platform !== "darwin") return refuse("Unsupported platform");
  if (!readEnabled()) return refuse("Enclosing repository setting is off");
  if (project === undefined) return refuse("No project directory");
  if (signal?.aborted) return refuse("Launch cancelled");
  try {
    const layout = withLocalityDecision(() => nearestLayout(project, cwd));
    const { root, marker, gitdir, common, markerFile, submodule, ownerPaths, discoveryEntries, routingEntries } = layout;
    const config = join(common, "config");
    const worktreeConfigs = [...new Set([join(common, "config.worktree"), join(gitdir, "config.worktree")])];
    const routingFiles = [...new Set([config, ...worktreeConfigs, ...routingEntries])];
    const observe = (inventory?: readonly WindowsDaclFacts[]) => withLocalityDecision(() => {
      if (inventory && !isDeepStrictEqual(nearestLayout(project, cwd), layout)) throw new Error("Repository layout changed during discovery");
      if (discoveryEntries.some(path => inspect(path, true) !== undefined)) throw new Error("Repository discovery changed");
      return JSON.stringify([ownerObservation(ownerPaths, inventory), routingFiles.map(path => {
        const stat = inspect(path, true);
        if (stat === undefined) return null;
        if (path === marker && !markerFile && stat.isDirectory()) return [String(stat.dev), String(stat.ino)];
        if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Repository routing entry is not a regular file");
        return [String(stat.dev), String(stat.ino), String(stat.ctimeNs), String(stat.size)];
      })]);
    });
    const inventory = process.platform === "win32" ? await readWindowsBootDacls(ownerPaths, { signal }) : undefined;
    if (signal?.aborted) return refuse("Launch cancelled");
    if (!readEnabled()) return refuse("Enclosing repository setting is off");
    const initial = observe(inventory);
    if (markerFile && withLocalityDecision(() => {
      if (pathKey(readWorktreeGitfile(root)) !== pathKey(gitdir)) return true;
      if (submodule !== undefined) return false;
      const linked = validateLinkedWorktreeGitdir(root);
      return !linked.ok || pathKey(linked.gitdir) !== pathKey(gitdir) || pathKey(linked.common) !== pathKey(common);
    })) return refuse("Git file association changed during discovery");
    if (withLocalityDecision(() => inspect(config)?.isFile() !== true
      || ["alternates", "http-alternates"].some(name => inspect(join(common, "objects", "info", name), true) !== undefined))) {
      return refuse("Git config is missing or object alternates are configured");
    }

    const runProbe = await prepareVerifiedWorkspaceGitProbe(root);
    if (runProbe === undefined) return refuse("No verified host Git installation");
    if (signal?.aborted) return refuse("Launch cancelled");
    const deadline = performance.now() + TOOL_TIMEOUT_POLICY.projectGitQueryMs;
    const env = probeEnvironment();
    if (submodule !== undefined) {
      const backlink = await runProbe(["config", "--file", config, "--no-includes", "--null",
        "--get-all", "core.worktree"], { cwd: parse(root).root, env, signal }, deadline);
      const [worktree, terminator, ...other] = backlink.stdout.split("\0");
      if (backlink.exitCode !== 0 || !worktree || /[\r\n]/u.test(worktree) || isWindowsNetworkOrDevicePath(worktree)
        || terminator !== "" || other.length !== 0 || pathKey(resolve(gitdir, worktree)) !== pathKey(root)) return refuse("Submodule worktree proof failed");
    }
    const probeLayout = (trust?: string) => runProbe([
      "rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir",
      "--git-path", "HEAD", "--git-path", "objects", "--git-path", "config", "--git-path", "config.worktree",
    ], { cwd, env, signal, captureStderr: true }, deadline, trust === undefined ? undefined : ["-c", `safe.directory=${trust}`]);
    // An include conditional may change the effective hooks path as HEAD changes.
    const configuredFiles = withLocalityDecision(() => [config, ...worktreeConfigs.filter(path => inspect(path, true) !== undefined)]);
    const hookTargets: string[] = [];
    for (const file of configuredFiles) {
      const configReply = await runProbe(["config", "--file", file, "--no-includes", "--null", "--get-regexp",
        "^(include[.]|includeif[.]|core[.]hookspath$)"], { cwd: parse(root).root, env, signal }, deadline);
      if (configReply.exitCode !== 0 && configReply.exitCode !== 1) {
        return refuse(`Git config probe failed (exit ${configReply.exitCode ?? "unavailable"})`);
      }
      const entries = configReply.stdout.split("\0").filter(Boolean);
      if (entries.some(entry => !entry.startsWith("core.hookspath\n"))) return refuse("Git config contains includes");
      for (const entry of entries) {
        const configured = entry.slice("core.hookspath\n".length);
        if (configured.length === 0 || /[\r\n]/u.test(configured) || configured.startsWith("~")) return refuse("Configured hook path cannot be verified");
        hookTargets.push(...(isAbsolute(configured) ? [normalize(configured)] : [resolve(root, configured), resolve(gitdir, configured)]));
      }
    }
    if (observe() !== initial) return refuse("Repository routing changed during probing");
    let layoutReply = await probeLayout();
    let safeDirectory: string | undefined;
    if (layoutReply.exitCode === 128 && /(?:^|\n)fatal: detected dubious ownership in repository at /u.test(layoutReply.stderr ?? "")) {
      safeDirectory = root.replaceAll("\\", "/");
      layoutReply = await probeLayout(safeDirectory);
    }
    const expected = [root, gitdir, common, join(gitdir, "HEAD"), join(common, "objects"), config, join(gitdir, "config.worktree")];
    const resolved = routedPath(layoutReply.stdout);
    if (layoutReply.exitCode !== 0) {
      return refuse(`Git layout probe failed (exit ${layoutReply.exitCode ?? "unavailable"}${safeDirectory === undefined ? "" : " after exact safe.directory retry"})`);
    }
    if (resolved.length !== expected.length || expected.some((entry, i) => pathKey(entry) !== pathKey(resolved[i] ?? ""))) {
      return refuse("Git layout probe disagrees with the verified paths");
    }
    const state = aveHome();
    const rows = enclosingGitMetadataRows(gitdir, common, hookTargets);
    const homes = policyHomeAnchors();
    const physicalState = tryNativeRealpath(state) ?? state;
    if (hookTargets.some(path => crossesEnclosingRootFloor(path, [...homes, state], physicalState)
      || [project, root, ...rows.writableRoots, ...rows.fileSlots, ...rows.subtreeSlots]
        .some(required => isEnclosingPath(required, path))
      || rows.subtreeSlots.some(slot => isEnclosingPath(path, slot)))) return refuse("Configured hook path overlaps a required or protected path");
    const controlsObservation = () => withLocalityDecision(() => JSON.stringify(rows.controls.map(({ path }) => {
      const stat = inspect(path, true);
      if (stat === undefined) return null;
      if ((!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink !== 1n)) {
        throw new Error("Repository control has an ambiguous identity");
      }
      return [String(stat.dev), String(stat.ino), stat.isFile() ? String(stat.ctimeNs) : null];
    })));
    const controlsBefore = controlsObservation();
    const verify = (): void => {
      if (!readEnabled() || observe() !== initial || controlsObservation() !== controlsBefore) {
        throw new Error("Enclosing repository changed before launch");
      }
    };
    verify();
    return {
      root, marker, markerFile, gitdir, common, rows, verify,
      ...(safeDirectory === undefined ? {} : { safeDirectory }),
      movementPins: [...new Set([marker, gitdir, common, ...(rows.readonlyCarrier === undefined ? [] : [rows.readonlyCarrier])])],
    };
  } catch (error) {
    return refuse(errorMessage(error));
  }
}

export function enclosingRepositoryFitsWrites(grant: EnclosingRepositoryGrant, project: string, writes: readonly string[]): boolean {
  const overlaps = (left: string, right: string) => isEnclosingPath(left, right) || isEnclosingPath(right, left);
  return writes.every(write => (!overlaps(write, grant.root) || isEnclosingPath(write, project))
    && grant.rows.writableRoots.every(root => !overlaps(write, root)));
}

export function enclosingRepositoryEnvironment(env: Readonly<Record<string, string>>, grant: EnclosingRepositoryGrant): Record<string, string> {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_(?:CONFIG(?:_|$)|DIR$|COMMON_DIR$|WORK_TREE$|OBJECT_DIRECTORY$|ALTERNATE_OBJECT_DIRECTORIES$)/iu.test(key))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    ...(grant.safeDirectory === undefined ? {} : { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: grant.safeDirectory }),
  };
}
