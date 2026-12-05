import { basename, dirname, isAbsolute, join, sep } from "node:path";
import {
  admitLocalRoute, admitRouteAncestor, type LocalFilesystemFacts, localFs, MAX_FILESYSTEM_SYMLINK_HOPS, withLocalityDecision,
} from "./local-path-io.js";
import { isWindowsNetworkOrDevicePath, modelShellPath, type ShellPathModel } from "./shell-native-path.js";

/** Compare native absolute paths without changing the filesystem's spelling. */
export function relativeNativePath(root: string, target: string): string | undefined {
  if (!isAbsolute(root) || !isAbsolute(target)) return undefined;
  if (root === target) return "";
  const prefix = root.endsWith(sep) ? root : root + sep;
  return target.startsWith(prefix) ? target.slice(prefix.length) : undefined;
}

export function tryNativeRealpath(path: string): string | undefined {
  try { return localFs.realpathNative(admitLocalRoute(path).verdict); }
  catch { return undefined; }
}

function rejectNetworkOrDevicePath(path: string, platform: NodeJS.Platform = process.platform): void {
  if (isWindowsNetworkOrDevicePath(path, platform)) {
    throw Object.assign(new Error(`Shell path requires network or device authority: ${path}`), { code: "ENETWORKSHAREPATH", path });
  }
}

/** Check each link from a local volume root before any syscall can follow it. */
export function verifyLocalFilesystemChain(path: string, platform: NodeJS.Platform = process.platform, maxSymlinkHops = MAX_FILESYSTEM_SYMLINK_HOPS, facts?: LocalFilesystemFacts): void {
  if (platform !== "win32") return;
  withLocalityDecision(() => admitLocalRoute(path, { platform, maxSymlinkHops, facts }));
}

/** Resolve a protected local path through links, even if a target has yet to be created. */
export function projectLocalWindowsFilesystemPath(path: string, maxSymlinkHops = MAX_FILESYSTEM_SYMLINK_HOPS): string {
  const projected = withLocalityDecision(() => admitLocalRoute(path, { platform: "win32", maxSymlinkHops, projectMissing: true }).physical);
  if (projected === undefined) throw new Error("Could not project the local filesystem path");
  return projected;
}

// Follow existing links before collapsing operand components: path.resolve changes link/.. targets. Refuse ambiguous link-parent semantics on Windows; new suffixes inherit the observed existing parent identity.
export function resolveShellFilesystemPath(path: string, cwd: string, model: Omit<ShellPathModel, "location"> = { dialect: "native" },
  observe?: (absolute: string) => string): string {
  return withLocalityDecision(() => {
    rejectNetworkOrDevicePath(path);
    if (sep === "\\") {
      const absolute = anchorFilesystemPath(path, cwd, model);
      rejectNetworkOrDevicePath(absolute);
      const { normalizedPath, volumeRoot: root } = modelShellPath(absolute, { dialect: "native" });
      const lexical = (observe ?? resolveExistingShellPath)(normalizedPath);
      // Children can collapse parents before following links or follow each prefix first. Neither reading alone establishes the operand's identity.
      const physical = (observe ?? resolveExistingShellPath)(physicalParentPath(absolute, root, observe));
      if (lexical !== physical) {
        throw Object.assign(new Error("Shell path has ambiguous directory-link parents"), { code: "EAMBIGUOUSLINKPARENT" });
      }
      return physical;
    }
    return resolveExistingShellPath(path, cwd);
  });
}

function physicalParentPath(absolute: string, root: string, resolvePath = resolveExistingShellPath): string {
  let cursor = root;
  for (const component of absolute.slice(root.length).split(/[\\/]+/)) {
    if (component === "..") cursor = cursor === root ? root : dirname(resolvePath(cursor));
    else if (component) cursor = join(cursor, component);
  }
  return cursor;
}

/** Win32 APIs fold ".." lexically; this reading follows each existing link before its "..". */
export function physicalParentReading(absolute: string): string {
  rejectNetworkOrDevicePath(absolute);
  return withLocalityDecision(() => physicalParentPath(absolute, modelShellPath(absolute, { dialect: "native" }).volumeRoot));
}

function resolveExistingShellPath(path: string, cwd = ""): string {
  return resolveFilesystemPath(path, cwd, Number.POSITIVE_INFINITY).path;
}

// Resolve through the nearest existing ancestor without rewriting path bytes.
export function resolvePhysicalFilesystemPath(
  path: string,
  cwd: string,
  maxMissingAncestors: number,
): string {
  return withLocalityDecision(() => resolveFilesystemPath(path, cwd, maxMissingAncestors).path);
}

export interface PhysicalFilesystemPathResolution {
  path: string;
  firstMissingPath: string | undefined;
  /** POSIX: a `..` after a missing component, whose meaning depends on what that component becomes. Win32 normalizes `..` lexically before opening, so there the resolved path is already the opened one and this stays false. */
  unresolvedParentTraversal: boolean;
  routingSymlinkPaths: readonly string[];
}

export function inspectPhysicalFilesystemPath(
  path: string,
  cwd: string,
  maxMissingAncestors: number,
  { maxRoutingComponents = maxMissingAncestors } = {},
): PhysicalFilesystemPathResolution {
  return withLocalityDecision(() => ({
    ...resolveFilesystemPath(path, cwd, maxMissingAncestors),
    routingSymlinkPaths: inspectRoutingSymlinks(path, cwd, maxRoutingComponents),
  }));
}

type BasicPhysicalFilesystemPathResolution = Omit<PhysicalFilesystemPathResolution, "routingSymlinkPaths">;

function anchorFilesystemPath(path: string, cwd: string, model: Omit<ShellPathModel, "location"> = { dialect: "native" }): string {
  if (sep === "\\") {
    const result = modelShellPath(path, { ...model, location: cwd });
    if (result.nativePath === undefined) throw Object.assign(new Error("Shell path namespace is unresolved"), { code: "EUNRESOLVEDSHELLPATH" });
    return result.nativePath;
  }
  if (!isAbsolute(path)) return `${cwd}${sep}${path}`;
  return path;
}

function resolveFilesystemPath(path: string, cwd: string, maxMissingAncestors: number): BasicPhysicalFilesystemPathResolution {
  rejectNetworkOrDevicePath(path);
  if (maxMissingAncestors < 0 || (!Number.isSafeInteger(maxMissingAncestors) && maxMissingAncestors !== Number.POSITIVE_INFINITY)) {
    throw new RangeError("Missing ancestor limit must be a non-negative integer");
  }
  const anchored = anchorFilesystemPath(path, cwd);
  rejectNetworkOrDevicePath(anchored);
  const absolute = sep === "\\"
    ? modelShellPath(anchored, { dialect: "native" }).normalizedPath : anchored;
  const route = admitLocalRoute(absolute);
  const suffix: string[] = [];
  let cursor = absolute;
  for (;;) {
    try {
      const physicalAncestor = localFs.realpathNative(admitRouteAncestor(route, cursor));
      const unresolvedParentTraversal = suffix.includes("..");
      return {
        path: join(physicalAncestor, ...suffix),
        firstMissingPath: suffix.length > 0 && !unresolvedParentTraversal
          ? join(physicalAncestor, suffix[0]!)
          : undefined,
        unresolvedParentTraversal,
      };
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error)
        || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) throw error;
      if (suffix.length >= maxMissingAncestors) {
        throw new Error("Filesystem path exceeds the missing ancestor limit");
      }
      // A dangling link is an existing entry, not a new regular destination.
      const entry = localFs.lstat(admitRouteAncestor(route, cursor));
      if (entry?.isSymbolicLink()) throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      suffix.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

function inspectRoutingSymlinks(path: string, cwd: string, maxComponents: number): string[] {
  rejectNetworkOrDevicePath(path);
  const absolute = isAbsolute(path);
  if (absolute) path = anchorFilesystemPath(path, cwd);
  const root = absolute ? modelShellPath(path, { dialect: "native", location: cwd }).volumeRoot : cwd;
  rejectNetworkOrDevicePath(root);
  const anchored = absolute ? path : anchorFilesystemPath(path, cwd);
  const route = admitLocalRoute(anchored);
  const remainder = absolute ? path.slice(root.length) : path;
  const splitComponents = (value: string) => value.split(sep === "\\" ? /[\\/]+/u : /\/+/u).filter(Boolean);
  const components = splitComponents(remainder);
  if (components.length > maxComponents) {
    throw new Error("Filesystem path exceeds the component limit");
  }
  // POSIX link text can contain more links and parent traversal. Start at
  // the volume root so a relative operand also records links in its cwd.
  const pending = (sep === "\\" ? components : splitComponents(anchorFilesystemPath(anchored, process.cwd()))).reverse();
  let physicalParent = sep === "\\" ? localFs.realpathNative(admitRouteAncestor(route, root)) : "/";
  let hops = 0;
  const routingSymlinkPaths: string[] = [];
  for (let component = pending.pop(); component !== undefined; component = pending.pop()) {
    if (component === ".") continue;
    if (component === "..") {
      if (sep === "\\"
        && physicalParent.length <= modelShellPath(physicalParent, { dialect: "native" }).volumeRoot.length) continue;
      physicalParent = dirname(physicalParent);
      continue;
    }
    const candidate = join(physicalParent, component);
    // The physical parent is a lookup's answer: walk the candidate, and so any link target it names, before opening it.
    const step = admitLocalRoute(candidate);
    const entry = localFs.lstat(step.verdict);
    if (entry === undefined) break;
    if (entry.isSymbolicLink()) {
      routingSymlinkPaths.push(candidate);
      if (sep !== "\\") {
        if (++hops > MAX_FILESYSTEM_SYMLINK_HOPS) {
          throw new Error("Filesystem path exceeds the symbolic link hop limit");
        }
        const target = localFs.readlink(step.verdict);
        if (isAbsolute(target)) physicalParent = "/";
        pending.push(...splitComponents(target).reverse());
        continue;
      }
    }
    physicalParent = localFs.realpathNative(step.verdict);
  }
  return routingSymlinkPaths;
}
