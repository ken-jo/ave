import { trimmedString } from "./trimmed-string.js";

export interface ProjectIdentity {
  projectRoot: string;
  projectName: string;
  isDefault?: boolean;
}

/** Which project the window works in: every project, or one, by its root. */
export type ProjectSelection = { kind: "all" } | { kind: "root"; root: string };

/** Where a project's window was last: a place, and the surface it showed when the place is an instance view. */
export interface ProjectLastView {
  view: string;
  surface?: string;
}

export interface WorkspaceRootIdentity {
  path: string;
  isDefault: boolean;
}

function projectParentParts(projectRoot: string): string[] {
  const normalized = projectRoot.replace(/\\/g, "/").replace(/\/+$/g, "");
  const leafSeparator = normalized.lastIndexOf("/");
  if (leafSeparator < 0) return [];
  const parent = normalized.slice(0, leafSeparator);
  if (parent.length === 0) return ["/"];
  return parent.split("/").filter(Boolean);
}

function fullRootQualifier(projectRoot: string): string {
  return projectRoot.replace(/\\/g, "/").replace(/\/+$/g, "") || "/";
}

function uniqueParentQualifiers(projects: readonly ProjectIdentity[]): string[] {
  const states = projects.map((project) => {
    const parts = projectParentParts(project.projectRoot);
    return {
      project,
      parts,
      depth: parts.length > 0 ? 1 : 0,
      useFullRoot: parts.length === 0,
    };
  });

  const qualifierFor = (state: (typeof states)[number]): string => {
    if (state.useFullRoot) return fullRootQualifier(state.project.projectRoot);
    return state.parts.slice(-state.depth).join("/");
  };

  // Only colliding qualifiers grow, preserving short labels while finding the shortest unique suffix.
  for (;;) {
    const byQualifier = new Map<string, Array<(typeof states)[number]>>();
    for (const state of states) {
      const qualifier = qualifierFor(state);
      const collisions = byQualifier.get(qualifier) ?? [];
      collisions.push(state);
      byQualifier.set(qualifier, collisions);
    }

    const collisions = Array.from(byQualifier.values()).filter((group) => group.length > 1);
    if (collisions.length === 0) break;

    let changed = false;
    for (const collision of collisions) {
      for (const state of collision) {
        if (!state.useFullRoot && state.depth < state.parts.length) {
          state.depth += 1;
          changed = true;
        } else if (!state.useFullRoot) {
          state.useFullRoot = true;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  return states.map(qualifierFor);
}

export function projectBasename(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]+/);
  return parts[parts.length - 1] || path;
}

export function projectRootKey(value: unknown): string | undefined {
  const root = trimmedString(value);
  if (!root) return undefined;
  const hadWindowsSeparator = root.includes("\\");
  let normalized = root.replace(/\\/g, "/").replace(/\/+$/g, "");
  if (normalized.length === 0) normalized = "/";
  const isWindowsRoot = /^[a-zA-Z]:(?:\/|$)/.test(normalized) || /^\/\/[^/]+\/[^/]+/.test(normalized) || hadWindowsSeparator;
  return isWindowsRoot ? normalized.toLowerCase() : normalized;
}

/** A path as the side panel compares it: forward slashes, no trailing slash and an upper-case drive letter; nothing else folds. */
export function drivePathKey(value: unknown): string | undefined {
  const path = trimmedString(value);
  if (!path) return undefined;
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/g, "") || "/";
  return /^[a-z]:/.test(normalized) ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : normalized;
}

/** The computer the roots are on: in a window the one it opened, elsewhere this process's own. */
function rootsAreOnWindows(): boolean {
  const opened = (globalThis as { avePlatform?: { platform?: string } }).avePlatform?.platform;
  if (opened !== undefined) return opened === "win32";
  return typeof process !== "undefined" && typeof process.platform === "string"
    ? process.platform === "win32"
    : /\bWindows NT\b/u.test(globalThis.navigator?.userAgent ?? "");
}

/**
 * Whether two roots name the same folder. Only Windows folds case and reads `\` as a separator; elsewhere `a\b` and `A/b` are
 * different folders. A `/x` root on Windows belongs to a Linux guest and keeps its case. Stored keys (`projectRootKey`) go by
 * the text alone, so that they do not change with the computer that reads them.
 */
export function projectRootEquals(left: unknown, right: unknown): boolean {
  const key = rootsAreOnWindows() ? projectRootKey : (value: unknown) => {
    const root = trimmedString(value);
    return root && (root.replace(/\/+$/g, "") || "/");
  };
  const leftKey = key(left);
  return leftKey !== undefined && leftKey === key(right);
}

/** Compare absolute project roots whose host platform is known. */
export function nativeProjectRootEquals(left: unknown, right: unknown, windows: boolean): boolean {
  const key = (value: unknown) => {
    if (typeof value !== "string" || value.length === 0) return undefined;
    const normalized = windows ? value.replace(/\\/g, "/").toLowerCase() : value;
    return normalized.replace(/\/+$/g, "") || "/";
  };
  const leftKey = key(left);
  const rightKey = key(right);
  return leftKey !== undefined && rightKey !== undefined && leftKey === rightKey;
}

export function disambiguateProjectNames(
  projects: readonly ProjectIdentity[],
): ProjectIdentity[] {
  const collisionsByName = new Map<string, ProjectIdentity[]>();
  for (const project of projects) {
    if (project.isDefault) continue;
    const collisions = collisionsByName.get(project.projectName) ?? [];
    collisions.push(project);
    collisionsByName.set(project.projectName, collisions);
  }

  const displayNameByRoot = new Map<string, string>();
  for (const collisions of collisionsByName.values()) {
    if (collisions.length < 2) continue;
    const qualifiers = uniqueParentQualifiers(collisions);
    collisions.forEach((project, index) => {
      const key = projectRootKey(project.projectRoot);
      if (key) displayNameByRoot.set(key, `${project.projectName} \u2014 ${qualifiers[index]}`);
    });
  }

  return projects.map((project) => {
    const key = projectRootKey(project.projectRoot);
    const projectName = key ? displayNameByRoot.get(key) : undefined;
    return projectName ? { ...project, projectName } : project;
  });
}

function projectIdentityFromRoot(
  projectRoot: string,
  fallbackName: string,
  isDefault = false,
): ProjectIdentity {
  // Default projects are not selectable; fallbackName only covers roots without a resolvable basename.
  return {
    projectRoot,
    projectName: projectBasename(projectRoot) || fallbackName,
    isDefault,
  };
}

export function projectIdentityFromPayload(
  payload: { projectRoot?: unknown; projectName?: unknown; isDefault?: unknown } | null | undefined,
  fallbackName = "default",
): ProjectIdentity | undefined {
  const projectRoot = trimmedString(payload?.projectRoot);
  const projectName = trimmedString(payload?.projectName);
  if (!projectRoot) return undefined;
  return {
    projectRoot,
    projectName: projectName ?? projectBasename(projectRoot) ?? fallbackName,
    ...(payload?.isDefault === true ? { isDefault: true } : {}),
  };
}

export function workspaceRootsToProjects(
  defaultRoot: string | undefined,
  roots: readonly WorkspaceRootIdentity[],
  fallbackName: string,
): ProjectIdentity[] {
  const byRoot = new Map<string, ProjectIdentity>();
  const add = (path: string | undefined, isDefault: boolean) => {
    const root = trimmedString(path);
    const key = projectRootKey(root);
    if (!root || !key || byRoot.has(key)) return;
    byRoot.set(key, projectIdentityFromRoot(root, fallbackName, isDefault));
  };
  add(defaultRoot, true);
  for (const root of roots) add(root.path, root.isDefault);
  return disambiguateProjectNames(Array.from(byRoot.values()));
}

export function defaultProjectFromProjects(projects: readonly ProjectIdentity[]): ProjectIdentity | undefined {
  return projects.find((project) => project.isDefault) ?? projects[0];
}

export function findWorkspaceProject(
  projects: readonly ProjectIdentity[],
  candidate: Pick<ProjectIdentity, "projectRoot"> | string | null | undefined,
): ProjectIdentity | undefined {
  const projectRoot = typeof candidate === "string" ? candidate : candidate?.projectRoot;
  return projects.find((project) => projectRootEquals(project.projectRoot, projectRoot));
}
