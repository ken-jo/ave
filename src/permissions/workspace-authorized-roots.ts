import { resolve as resolvePath } from "node:path";
import { getDefaultWorkspaceRoot } from "../main/default-workspace-root.js";
import { listAuthorizedWorkspaceProjects } from "../main/project-root-authorization.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { isWindowsNetworkOrDevicePath } from "../shared/shell-native-path.js";
import { sanitizeRuntimeAllowedDirectories } from "./allowed-directories.js";
import { readPermissionSettings } from "./permission-settings-store.js";
import { canonicalizePathForMatch, caseFoldForMatch, foldCanonicalPathSeparators, resolvePathForPolicy } from "./sensitive-paths.js";

interface WorkspaceDirectorySource {
  getTurnAdditionalDirectories(): readonly string[];
  getSessionExecutionCwd(): string;
}

// Retain readers, never copies of grants. Permission checks read these same live
// loop methods, including additions, turn expiry, session reset and revocation.
const workspaceDirectorySources = new Set<WeakRef<WorkspaceDirectorySource>>();

export function registerWorkspaceDirectorySource(source: WorkspaceDirectorySource): void {
  workspaceDirectorySources.add(new WeakRef(source));
}

// Native account grants can affect every live conversation, so protect all of
// their authorized roots, including conversations other than the current turn.
export function listAuthorizedWorkspaceRoots(): readonly string[] {
  const roots = listAuthorizedWorkspaceProjects().map(project => project.projectRoot);
  for (const reference of workspaceDirectorySources) {
    const source = reference.deref();
    if (source === undefined) {
      workspaceDirectorySources.delete(reference);
      continue;
    }
    roots.push(...source.getTurnAdditionalDirectories());
    roots.push(source.getSessionExecutionCwd());
  }
  return roots;
}

/** The key two spellings of one project root share: case-folded with "/" separators on Windows, canonical elsewhere. */
export function workspaceRootMatchKey(path: string): string {
  return process.platform === "win32"
    ? caseFoldForMatch(foldCanonicalPathSeparators(path))
    : caseFoldForMatch(canonicalizePathForMatch(path));
}

/**
 * The registered project roots, default first, read without reconciling: the workspace `listRoots` channel may remove
 * stale roots, this never does. Throws `PermissionSettingsUnreadableError` when the permission settings cannot be read.
 * Free of desktop dependencies, so the headless host's app-control API can list projects too.
 */
export function registeredWorkspaceRoots(): { path: string; isDefault: boolean }[] {
  return withLocalityDecision(() => {
    const defaultRoot = getDefaultWorkspaceRoot();
    const additional = readPermissionSettings().permissions.additionalDirectories;
    const canonicalAdds = sanitizeRuntimeAllowedDirectories(additional);
    const seen = new Set<string>([workspaceRootMatchKey(defaultRoot)]);
    const roots = [{ path: defaultRoot, isDefault: true }];
    for (const dir of canonicalAdds) {
      const key = workspaceRootMatchKey(dir);
      if (seen.has(key)) continue;
      seen.add(key);
      const path = process.platform !== "win32" ? resolvePathForPolicy(dir)
        : isWindowsNetworkOrDevicePath(dir) ? dir : resolvePath(dir).replace(/^[a-z]:/u, (drive) => drive.toUpperCase());
      roots.push({ path, isDefault: false });
    }
    return roots;
  });
}
