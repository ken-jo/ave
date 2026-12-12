import { execFileSync } from "node:child_process";
import { win32 } from "node:path";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { win32SystemBinary } from "../shared/windows-system-path.js";
import { buildSafeChildEnv } from "../tools/safe-env.js";
import { t } from "../i18n/index.js";
import { queryWindowsServicingValue } from "../main/windows-path-kind-launcher.js";
import { admitLocalRoute } from "../shared/local-path-io.js";
import { pinWindowsPaths, windowsObjectKey, windowsPathKey } from "../shared/windows-path-facts.js";
import { isWindowsPathAtOrUnder } from "../shared/windows-path-containment.js";
import { isPlainWindowsPathComponent } from "../shared/windows-path-spelling.js";

export interface MxcGitDiscoveryScope {
  readonly project: string;
  readonly cwd: string;
  readonly vacantWriteDenies: readonly string[];
  readonly independentWriteDenies: readonly string[];
}

export interface MxcGitMarker {
  readonly path: string;
  readonly parent: string;
  readonly parentIdentity: string;
  readonly vacant: boolean;
}

export function gitDiscoveryParentRefused(path: string): Error {
  return new Error(t("sandboxPolicy.windowsGitDiscoveryParentRefused", { path }));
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

export function measureMxcGitMarkers({ project, cwd }: MxcGitDiscoveryScope): MxcGitMarker[] {
  for (const directory of [project, cwd]) {
    if (!isLocalPhysicalSpelling(directory)) throw gitDiscoveryParentRefused(directory);
  }
  if (!isWindowsPathAtOrUnder(cwd, project)) return [];
  const localParents = windowsPathKey(cwd) === windowsPathKey(project) ? [cwd] : [cwd, project];
  const local = measureMarkers(localParents);
  if (local.some(marker => !marker.vacant)) return [];
  const ancestors: string[] = [];
  for (let current = cwd; win32.dirname(current) !== current;) {
    current = win32.dirname(current);
    if (windowsPathKey(current) !== windowsPathKey(project)) ancestors.push(current);
  }
  return [...local, ...measureMarkers(ancestors)];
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

/** Read both owners with READ_CONTROL from the host, using the launch user's token. */
export function observeMxcGitOwner(worktree: string, marker: string): { user: string; worktree: string; marker: string } | undefined {
  try {
    const executable = win32SystemBinary("WindowsPowerShell/v1.0/powershell.exe");
    const output = execFileSync(executable, ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; " +
      "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; " +
      "$owner = [System.Security.AccessControl.AccessControlSections]::Owner; " +
      "$worktree = [System.IO.Directory]::GetAccessControl($env:AVE_GIT_WORKTREE, $owner).GetOwner($sid.GetType()); " +
      "$marker = [System.IO.Directory]::GetAccessControl($env:AVE_GIT_MARKER, $owner).GetOwner($sid.GetType()); " +
      "$sid.Value; $worktree.Value; $marker.Value"], {
      cwd: win32.dirname(executable),
      env: buildSafeChildEnv({ AVE_GIT_WORKTREE: worktree, AVE_GIT_MARKER: marker }),
      encoding: "utf8",
      windowsHide: true,
      timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const [user, worktreeOwner, markerOwner, extra] = output.split(/\r?\n/u);
    const isSid = (value: string | undefined): value is string => value !== undefined && /^S-1-(?:[0-9]+-)+[0-9]+$/u.test(value);
    if (extra === undefined && isSid(user) && isSid(worktreeOwner) && isSid(markerOwner)) {
      return { user, worktree: worktreeOwner, marker: markerOwner };
    }
    return undefined;
  } catch {
    return undefined;
  }
}
