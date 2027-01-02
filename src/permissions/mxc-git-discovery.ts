import { win32 } from "node:path";
import { t } from "../i18n/index.js";
import { queryWindowsServicingValue } from "../main/windows-paths/path-kind-launcher.js";
import { admitLocalRoute } from "../shared/local-path-io.js";
import { pinWindowsPaths, windowsObjectKey, windowsPathKey } from "../shared/windows-path-facts.js";
import { isWindowsPathAtOrUnder } from "../shared/windows-paths/containment.js";
import { isPlainWindowsPathComponent } from "../shared/windows-paths/spelling.js";
import { captureShellWorkingDirectoryIdentity } from "./shell-working-directory-identity.js";

export interface MxcGitDiscoveryScope {
  readonly project: string;
  readonly cwd: string;
  readonly vacantWriteDenies: readonly string[];
  readonly independentWriteDenies: readonly string[];
  readonly enclosingRepository?: { readonly root: string; readonly marker: string };
  readonly onCeiling?: (directory: string) => void;
}

interface MxcGitMarker {
  readonly path: string;
  readonly parent: string;
  readonly parentIdentity: string;
  readonly vacant: boolean;
}

export function gitDiscoveryParentRefused(path: string, cause?: unknown): Error {
  return new Error(t("sandboxPolicy.windowsGitDiscoveryParentRefused", { path }), { cause });
}

function requireGitDiscoveryDirectory(path: string): string {
  try {
    const identity = captureShellWorkingDirectoryIdentity(path);
    if (identity !== undefined) return identity.realpath;
  } catch (error) {
    throw gitDiscoveryParentRefused(path, error);
  }
  throw gitDiscoveryParentRefused(path);
}

export function admitMxcGitDiscoveryProject(project: string, cwd: string): string | undefined {
  const physicalProject = requireGitDiscoveryDirectory(project);
  const physicalCwd = requireGitDiscoveryDirectory(cwd);
  return isWindowsPathAtOrUnder(physicalCwd, physicalProject) ? physicalProject : undefined;
}

export function supportsVacantGitRows(version: string, build: string, ubr: number): boolean {
  return ((version === "25H2" && build === "26200") || (version === "26H2" && build === "26300"))
    && Number.isSafeInteger(ubr) && ubr >= 10075 && ubr <= 0xffff_ffff;
}

let servicingAllowsVacantRows: boolean | undefined;

export function hostSupportsVacantGitRows(): boolean {
  if (servicingAllowsVacantRows !== undefined) return servicingAllowsVacantRows;
  try {
    const query = (name: Parameters<typeof queryWindowsServicingValue>[0], type: string): string => {
      const output = queryWindowsServicingValue(name);
      return output.split(/\r?\n/u).map(line => line.trim().split(/\s+/u))
        .find(fields => fields.length === 3 && fields[0] === name && fields[1] === type)?.[2] ?? "";
    };
    const version = query("DisplayVersion", "REG_SZ");
    const build = query("CurrentBuildNumber", "REG_SZ");
    const ubr = query("UBR", "REG_DWORD");
    servicingAllowsVacantRows = /^0x[0-9a-f]+$/iu.test(ubr) && supportsVacantGitRows(version, build, Number(ubr));
  } catch {
    servicingAllowsVacantRows = false;
  }
  return servicingAllowsVacantRows;
}

function isLocalPhysicalSpelling(path: string): boolean {
  const root = win32.parse(path).root;
  return /^[a-z]:\\$/iu.test(root)
    && (path === root || path.slice(root.length).split("\\").every(isPlainWindowsPathComponent));
}

class MxcGitDiscoveryCeilingError extends Error {
  constructor(path: string) {
    super(t("sandboxPolicy.windowsGitDiscoveryCeilingRefused", { path }));
  }
}

export function assertMxcGitDiscoveryCeiling(directory: string | undefined): asserts directory is string {
  if (directory === undefined || /[;\uD800-\uDFFF]/u.test(directory) || !isLocalPhysicalSpelling(directory)) {
    throw new MxcGitDiscoveryCeilingError(directory ?? "");
  }
}

export function measureMxcGitMarkers({ project, cwd, onCeiling, enclosingRepository }: MxcGitDiscoveryScope): {
  readonly markers: readonly MxcGitMarker[];
  readonly protectedMarkers: readonly string[];
  /** The project's own markers when one exists: it ends discovery there, and no marker row is made. */
  readonly present?: readonly MxcGitMarker[];
} {
  for (const directory of [project, cwd]) {
    if (!isLocalPhysicalSpelling(directory)) throw gitDiscoveryParentRefused(directory);
  }
  if (!isWindowsPathAtOrUnder(cwd, project)) return { markers: [], protectedMarkers: [] };
  const protectedMarkers: string[] = [];
  const ceiling = win32.dirname(project);
  if (ceiling !== project) {
    onCeiling?.(enclosingRepository === undefined ? ceiling : win32.dirname(enclosingRepository.root));
    for (let current = ceiling; ; current = win32.dirname(current)) {
      const marker = win32.join(current, ".git");
      if (enclosingRepository === undefined || windowsPathKey(marker) !== windowsPathKey(enclosingRepository.marker)) protectedMarkers.push(marker);
      if (win32.dirname(current) === current) break;
    }
  }
  const localParents = windowsPathKey(cwd) === windowsPathKey(project) ? [cwd] : [cwd, project];
  const local = measureMarkers(localParents);
  if (local.some(marker => !marker.vacant)) return { markers: [], protectedMarkers, present: local };
  const interiorParents: string[] = [];
  for (let current = cwd; windowsPathKey(current) !== windowsPathKey(project);) {
    current = win32.dirname(current);
    if (windowsPathKey(current) !== windowsPathKey(project)) interiorParents.push(current);
  }
  return { markers: [...local, ...measureMarkers(interiorParents)], protectedMarkers };
}

function measureMarkers(parents: readonly string[]): MxcGitMarker[] {
  if (parents.length === 0) return [];
  const paths = parents.map(parent => win32.join(parent, ".git"));
  for (const path of paths) {
    // Prove locality before native pinning, including for an absent marker.
    let physical: string | undefined;
    try {
      const route = admitLocalRoute(path, { projectMissing: true });
      if (!route.followedLink) physical = route.physical;
    } catch {
      throw gitDiscoveryParentRefused(path);
    }
    if (physical === undefined || windowsPathKey(physical) !== windowsPathKey(path)) throw gitDiscoveryParentRefused(path);
  }
  let facts: ReturnType<typeof pinWindowsPaths>;
  try { facts = pinWindowsPaths(paths, { batch: true }); }
  catch { throw gitDiscoveryParentRefused(paths.join(", ")); }
  return parents.map((parent, index) => {
    const path = win32.join(parent, ".git");
    const fact = facts[index];
    const anchor = fact?.ancestors.at(-1);
    if (fact === undefined || typeof fact.exists !== "boolean" || fact.reparseTag !== 0
      || anchor?.exists !== true || !anchor.directory || anchor.canonical === null
      || windowsPathKey(anchor.canonical) !== windowsPathKey(parent)
      || anchor.volumeSerial === null || anchor.fileId === null
      || fact.ancestors.some(part => part.reparseTag !== 0)
      || (fact.exists && (fact.canonical === null || windowsPathKey(fact.canonical) !== windowsPathKey(path)))) {
      throw gitDiscoveryParentRefused(path);
    }
    return { path, parent, parentIdentity: windowsObjectKey(anchor), vacant: !fact.exists };
  });
}
