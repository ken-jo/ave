import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { win32 } from "node:path";
import { t } from "../i18n/index.js";
import { queryWindowsServicingValue } from "../main/windows-path-kind-launcher.js";
import { admitLocalRoute, localFs } from "../shared/local-path-io.js";
import { pinWindowsPaths, type WindowsPathFacts, windowsObjectKey, windowsPathKey } from "../shared/windows-path-facts.js";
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

export interface MxcStrayGitMarker {
  readonly path: string;
  readonly identity: string;
  readonly changeTime: string;
  assertCurrent(): void;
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

export function measureMxcGitMarkers({ project, cwd }: MxcGitDiscoveryScope) {
  const markers: MxcGitMarker[] = [];
  const strays: MxcStrayGitMarker[] = [];
  for (const directory of [project, cwd]) {
    if (!isLocalPhysicalSpelling(directory)) throw gitDiscoveryParentRefused(directory);
  }
  if (!isWindowsPathAtOrUnder(cwd, project)) return { markers, strays };
  const localParents = windowsPathKey(cwd) === windowsPathKey(project) ? [cwd] : [cwd, project];
  measureMarkers(localParents, markers, strays);
  if (markers.some(marker => !marker.vacant)) return { markers: [], strays };
  const ancestors: string[] = [];
  for (let current = cwd; win32.dirname(current) !== current;) {
    current = win32.dirname(current);
    if (windowsPathKey(current) !== windowsPathKey(project)) ancestors.push(current);
  }
  measureMarkers(ancestors, markers, strays);
  return { markers, strays };
}

function ordinaryRoute(path: string) {
  const route = admitLocalRoute(path, { projectMissing: true });
  if (route.followedLink || route.physical === undefined || windowsPathKey(route.physical) !== windowsPathKey(path)) {
    throw gitDiscoveryParentRefused(path);
  }
  return route.verdict;
}

function pinMarkerPaths(paths: readonly string[]): readonly WindowsPathFacts[] {
  try { return pinWindowsPaths(paths, { batch: true }); }
  catch { throw gitDiscoveryParentRefused(paths.join(", ")); }
}

function markerFactsKey(facts: readonly WindowsPathFacts[]): string {
  return JSON.stringify(facts.map(fact => [...fact.ancestors, fact].map(part => [
    part.exists, part.canonical, part.volumeSerial, part.fileId,
    part === fact || part === fact.ancestors.at(-1) ? part.changeTime : null, part.directory, part.reparseTag,
  ])));
}

function hasGitHead(path: string, fact: WindowsPathFacts): boolean {
  if (!fact.exists || fact.directory) return false;
  const descriptor = localFs.open(ordinaryRoute(path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    if (!stat.isFile() || fact.volumeSerialNumber === null || fact.fileIndex === null
      || stat.dev !== BigInt(fact.volumeSerialNumber) || stat.ino !== BigInt(fact.fileIndex)) {
      throw gitDiscoveryParentRefused(path);
    }
    // Discovery only examines the initial bytes of HEAD, including for detached object IDs.
    const buffer = Buffer.alloc(255);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    return /^(?:ref:[\t\n\v\f\r ]*refs\/|[0-9a-fA-F]{40})/u.test(buffer.toString("latin1", 0, length));
  } finally {
    closeSync(descriptor);
  }
}

function measureStray(path: string, marker: WindowsPathFacts): MxcStrayGitMarker | undefined {
  if (!marker.exists || !marker.directory) return undefined;
  const headPath = win32.join(path, "HEAD");
  const objectsPath = win32.join(path, "objects");
  const refsPath = win32.join(path, "refs");
  const children = [win32.join(path, "commondir"), win32.join(path, "gitdir"), headPath, objectsPath, refsPath];
  try {
    const facts = pinMarkerPaths(children);
    const [common, gitdir, head, objects, refs] = facts;
    if (facts.length !== children.length || common === undefined || gitdir === undefined || head === undefined
      || objects === undefined || refs === undefined || marker.changeTime === null) throw gitDiscoveryParentRefused(path);
    const identity = windowsObjectKey(marker);
    for (const [index, fact] of facts.entries()) {
      const child = children[index];
      const parent = fact.ancestors.at(-1);
      if (child === undefined || fact.exists === null || parent?.exists !== true || windowsObjectKey(parent) !== identity
        || parent.changeTime !== marker.changeTime || fact.ancestors.some(part => part.reparseTag !== 0)
        || (fact.exists && (fact.canonical === null || windowsPathKey(fact.canonical) !== windowsPathKey(child)))) {
        throw gitDiscoveryParentRefused(path);
      }
    }
    // Indirection stays on the existing-marker path. Never follow it to prove absence.
    if (common.exists || gitdir.exists || facts.some(fact => fact.reparseTag !== 0)) return undefined;
    for (const [child, fact] of [[objectsPath, objects], [refsPath, refs]] as const) {
      if (fact.exists && fact.directory) localFs.requireSearchAccess(ordinaryRoute(child));
    }
    const valid = hasGitHead(headPath, head) && objects.directory && refs.directory;
    const key = markerFactsKey(facts);
    const assertCurrent = (): void => {
      if (markerFactsKey(pinMarkerPaths(children)) !== key) throw gitDiscoveryParentRefused(path);
    };
    assertCurrent();
    return valid ? undefined : { path, identity, changeTime: marker.changeTime, assertCurrent };
  } catch {
    throw gitDiscoveryParentRefused(path);
  }
}

function measureMarkers(parents: readonly string[], markers: MxcGitMarker[], strays: MxcStrayGitMarker[]): void {
  if (parents.length === 0) return;
  const paths = parents.map(parent => win32.join(parent, ".git"));
  for (const path of paths) {
    // Prove locality before native pinning, including for an absent marker.
    try { ordinaryRoute(path); }
    catch { throw gitDiscoveryParentRefused(path); }
  }
  const facts = pinMarkerPaths(paths);
  parents.forEach((parent, index) => {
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
    const stray = measureStray(path, fact);
    if (stray === undefined) markers.push({ path, parent, parentIdentity: windowsObjectKey(anchor), vacant: !fact.exists });
    else strays.push(stray);
  });
}
