import { readPermissionSettings } from "../permissions/permission-settings-store.js";
import { sanitizeRuntimeAllowedDirectories } from "../permissions/allowed-directories.js";
import {
  disambiguateProjectNames,
  projectBasename,
  projectRootEquals,
  projectRootKey,
  type ProjectIdentity,
} from "../shared/project-identity.js";
import {
  getDefaultWorkspaceRoot,
  isDefaultWorkspaceRoot,
} from "./default-workspace-root.js";
import {
  getActiveWorkloadBrokerProjection,
  isActiveWorkloadBrokerCwd,
  isWorkloadBrokerActive,
} from "../workload/runtime.js";
// The light identity module, not shell-working-directory-identity: that one pulls the shell parser (top-level await) into every
// CJS consumer of this graph. The identity pass below runs only off Windows, so the POSIX capture is the whole capture here.
import {
  capturePosixDirectoryIdentity,
  sameShellWorkingDirectoryIdentity,
} from "../permissions/directory-identity.js";

export interface AuthorizedProjectResolution {
  project: ProjectIdentity | null;
  authorized: boolean;
}

// Keep the managed project label stable; only user-picked projects use their folder basename.
export const DEFAULT_PROJECT_NAME = "default";

// Broker-bound runs authorize only the exact guest cwd, without host canonicalization or default-workspace fallback.
// CLI, session, listing, and execution resolution must share this authority.
function activeBrokeredWorkloadProject(): ProjectIdentity | null {
  if (!isWorkloadBrokerActive()) return null;
  const projection = getActiveWorkloadBrokerProjection();
  if (projection === undefined) return null;
  const projectRoot = projection.workload.cwd;
  return {
    projectRoot,
    projectName: projectBasename(projectRoot) || DEFAULT_PROJECT_NAME,
  };
}

// A requested host root whose key differs from every authorized key is still that root when both name the same existing folder
// (realpath + dev + ino), as on case-folding APFS. projectRootKey stays as is because it keys stored project identity.
// Missing paths and stat failures capture nothing and so never authorize. Each probe is synchronous file I/O that an offline
// network volume (an SMB or NFS mount on macOS, a share on Windows) can stall, so only an authorized root whose NFC case-folded key
// equals the requested spelling's or its realpath's is probed. Windows keys already fold case, and the identity probe there can
// reach non-local shares, so the identity pass stays off that host. Never for a brokered guest cwd.
// Folded spellings of a root key for choosing which roots to probe. NFC first, since APFS realpaths can return an NFD name the
// settings hold in NFC; the upper-then-lower form also folds ß/SS and the dotted İ. Only selects probes, never authorizes.
function foldedRootForms(root: string): string[] {
  const key = projectRootKey(root)?.normalize("NFC");
  return key === undefined ? [] : [key.toLowerCase(), key.toUpperCase().toLowerCase()];
}

function findAuthorizedRoot<T>(candidates: readonly T[], rootOf: (candidate: T) => string, requestedRoot: string): T | undefined {
  const exact = candidates.find((candidate) => projectRootEquals(rootOf(candidate), requestedRoot));
  if (exact !== undefined || process.platform === "win32" || isWorkloadBrokerActive()) return exact;
  const requested = capturePosixDirectoryIdentity(requestedRoot);
  if (requested === undefined) return undefined;
  const plausible = new Set([...foldedRootForms(requestedRoot), ...foldedRootForms(requested.realpath)]);
  return candidates.find((candidate) => {
    if (!foldedRootForms(rootOf(candidate)).some((form) => plausible.has(form))) return false;
    const authorized = capturePosixDirectoryIdentity(rootOf(candidate));
    return authorized !== undefined && sameShellWorkingDirectoryIdentity(authorized, requested);
  });
}

export function defaultWorkspaceProject(defaultWorkspaceRoot?: string): ProjectIdentity {
  const brokered = activeBrokeredWorkloadProject();
  if (brokered !== null) return brokered;
  return {
    projectRoot: defaultWorkspaceRoot ?? getDefaultWorkspaceRoot(),
    projectName: DEFAULT_PROJECT_NAME,
    isDefault: true,
  };
}

// Whether the root a session actually bound matches the root that was requested. Byte-for-byte for a brokered guest cwd. On the host,
// resolution binds the stored spelling of an authorized root, so another spelling of the same existing folder (case, symlink) matches
// by file identity through findAuthorizedRoot; a symlink or case alias of the default workspace binds the canonical default root.
export function sessionBoundProjectRootMatches(
  boundRoot: string | null,
  requestedRoot: string,
): boolean {
  if (boundRoot === null) return false;
  if (findAuthorizedRoot([boundRoot], (root) => root, requestedRoot) !== undefined) return true;
  return !isWorkloadBrokerActive()
    && isDefaultWorkspaceRoot(requestedRoot)
    && isDefaultWorkspaceRoot(boundRoot);
}

export function listAuthorizedWorkspaceProjects(defaultWorkspaceRoot?: string): ProjectIdentity[] {
  const brokered = activeBrokeredWorkloadProject();
  if (brokered !== null) return [brokered];
  const defaultProject = defaultWorkspaceProject(defaultWorkspaceRoot);
  const additional = readPermissionSettings().permissions.additionalDirectories;
  const projects: ProjectIdentity[] = [defaultProject];
  for (const root of sanitizeRuntimeAllowedDirectories(additional)) {
    if (projects.some((project) => projectRootEquals(project.projectRoot, root))) continue;
    projects.push({
      projectRoot: root,
      projectName: projectBasename(root) || defaultProject.projectName,
    });
  }
  return disambiguateProjectNames(projects);
}

export function isAuthorizedWorkspaceProjectRoot(projectRoot: string): boolean {
  if (isWorkloadBrokerActive()) return isActiveWorkloadBrokerCwd(projectRoot);
  if (isDefaultWorkspaceRoot(projectRoot)) return true;
  return findAuthorizedRoot(listAuthorizedWorkspaceProjects(), (project) => project.projectRoot, projectRoot) !== undefined;
}

export function resolveAuthorizedWorkspaceProject(
  requestedRoot: string | undefined,
  _requestedName?: string,
): AuthorizedProjectResolution {
  const brokered = activeBrokeredWorkloadProject();
  if (brokered !== null) {
    return !requestedRoot || isActiveWorkloadBrokerCwd(requestedRoot)
      ? { project: brokered, authorized: true }
      : { project: null, authorized: false };
  }
  if (!requestedRoot) {
    return { project: defaultWorkspaceProject(), authorized: true };
  }
  // Same acceptance as isAuthorizedWorkspaceProjectRoot: a symlink or case alias of the default workspace is that workspace, not a fallback to it.
  if (isDefaultWorkspaceRoot(requestedRoot)) {
    return { project: defaultWorkspaceProject(), authorized: true };
  }
  const authorized = findAuthorizedRoot(listAuthorizedWorkspaceProjects(), (project) => project.projectRoot, requestedRoot);
  if (!authorized) {
    return { project: null, authorized: false };
  }
  return {
    project: authorized,
    authorized: true,
  };
}
