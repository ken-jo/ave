// Prepare invocation-scoped container launch resources. The invocation's lifecycle closes the proxy only after the launcher and its job
// have exited, so a surviving process can never reach a port reused by another invocation.
import { sealTargetObservation } from "../permissions/target-seal.js";
import { gitDiscoveryParentRefused, type MxcStrayGitMarker } from "../permissions/mxc-git-discovery.js";
import { stripExtendedPathPrefix } from "../permissions/sandbox-path-spelling.js";
import { resolvePathForPolicy } from "../permissions/sensitive-paths.js";
import { captureShellWorkingDirectoryIdentity } from "../permissions/shell-working-directory-identity.js";
import { win32 as winPath } from "node:path";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { holdWindowsOwnedDirectory, type HeldWindowsOwnedDirectory } from "../shared/verified-file-identity.js";
import { windowsSystemRoot } from "../shared/windows-system-path.js";
import { admitWindowsReparse, pinWindowsPaths, readWindowsDacls, windowsObjectKey, windowsPathKey, type HeldWindowsDirectory, type WindowsDaclFacts, type WindowsPathFacts } from "../shared/windows-path-facts.js";

import { appOwnedSandboxPrivateRoots, aveHomeReadBoundaryCovering, getProtectedReadDenyFloor, getUserReadDenies, insideOwnWindowsSandboxHome, protectedReadDenyMatcher } from "../permissions/os-sandbox.js";
import { assertWriteGrantsOutsideConfinementState, declaredConfinementStatePaths } from "../permissions/confinement-state-paths.js";
import { detectMxcShellCapability } from "../permissions/sandbox-capability.js";
import { observeWindowsBackend, reportWindowsBackendLoss, type WindowsBackendObservation } from "../permissions/windows-confinement-evidence.js";
import {
  buildMxcShellRequest,
  getHostWxcExecIdentity,
  isWindowsPathAtOrUnder,
  MxcLauncherIntegrityError,
  type MxcProtectedReadScan,
  type MxcRankedPath,
  mxcRankedGrantIdentity,
  openMxcRequestTransport,
  type MxcRequestTransport,
  rankMxcFilesystem,
  resolveHostWxcExecPath,
} from "../permissions/mxc-windows.js";
import { buildPolicyModel, policyFloorRow, policyGrantRow, requiredWriteDenyRow, type PolicyFloorRow, type PolicyModel } from "../permissions/policy-model.js";
import { requireMxcContainerStartRoot } from "../permissions/mxc-runtime-root.js";
import { assertIssuedContainerHomeInPlace, heldIssuedContainerHome, isIssuedContainerHome, issuedContainerHome } from "../permissions/sandbox-home-registry.js";
import { claimMxcWatchedRows, hasWatchedWork, sweepWatchedRows, WatchedQuarantineError } from "../permissions/windows-watched-rows.js";
import type { ContainedShellLifecycle } from "./contained-shell-lifecycle.js";
import { openShellEgressAdmission } from "./shell-egress-admission.js";
import { currentAveHomeBoundarySnapshot } from "../permissions/ave-home-boundary-snapshot.js";
import { unattendedShellProfileOf } from "../permissions/unattended-lane-registry.js";

export interface MxcShellLaunch extends Pick<MxcRequestTransport, "bindChild" | "bindHeldPolicy"> {
  /** `wxc-exec.exe` followed by its arguments; spawn with `shell: false`. */
  readonly argv: readonly string[];
  readonly proxyPort: number;
  readonly watchedNotice?: string | undefined;
  /** Admit connections after the final shell admission checks, immediately before spawn. */
  activate(assertSpawnDirectory?: () => void): WindowsBackendObservation;
}

/** Skip the executable's system config and redirect explicit system-config reads to the null device. */
export function containerShellEnvironment(env: Readonly<Record<string, string>>): Record<string, string> {
  if (!unattendedShellProfileOf(currentAveHomeBoundarySnapshot()?.sessionId)) return { ...env };
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) =>
    key.toUpperCase() !== "GIT_CONFIG_SYSTEM" && key.toUpperCase() !== "GIT_CONFIG_NOSYSTEM"));
  return { ...clean, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: process.platform === "win32" ? "NUL" : "/dev/null" };
}

/** A shell command's policy as the lists the shell composes. */
export interface MxcShellPolicyLists {
  readonly allowWrite: readonly string[];
  readonly allowRead: readonly string[];
  /** Read denies a more specific grant re-opens (the session read boundary, the Ave home, sandbox private directories). */
  readonly denyRead: readonly string[];
  /** The mandatory write floor. A spelling also on `requiredWriteDenies` is that required row. */
  readonly denyWrite: readonly string[];
  /** Write denies stated on their own (the sensitive floor, configured rows): kept at a required row's spelling, with their own outcome. */
  readonly independentWriteDenies?: readonly string[];
  readonly requiredWriteDenies?: readonly string[];
  /** The protected read floor. A grant at or beneath a row is dropped. */
  readonly protectedFloor: readonly string[];
  /** The user's read denies. A grant at or beneath a row is dropped, and no pierce covers one. */
  readonly userDenyRead?: readonly string[];
  /** Reads the shell holds inside the protected floor on purpose (the saved session history). */
  readonly floorPierces?: readonly string[];
}

/**
 * The shell's lists as policy rows. The paths are spellings as the shell composed them, and its interface does not say which
 * grant stands behind a root. A path on both deny lists is stated twice; the container adapter reads the two lists differently.
 */
export function shellPolicyModel(lists: MxcShellPolicyLists, literalAndPatternFloors: readonly PolicyFloorRow[] = [],
  literalLaunchGrants = false): PolicyModel {
  const required = new Set(lists.requiredWriteDenies);
  return buildPolicyModel({
    floors: [
      ...literalAndPatternFloors,
      ...lists.denyRead.map((path) => policyFloorRow(path, "denied", "read-boundary", false)),
      ...lists.denyWrite.filter(path => !required.has(path)).map((path) => policyFloorRow(path, "ro", "protected-name", false)),
      ...(lists.independentWriteDenies ?? []).map((path) => policyFloorRow(path, "ro", "protected-name", false)),
      ...[...required].map((path) => requiredWriteDenyRow(path)),
      ...lists.protectedFloor.map((path) => policyFloorRow(path, "denied", "secrets", false)),
      ...(lists.userDenyRead ?? []).map((path) => policyFloorRow(path, "denied", "user-deny", false)),
    ],
    userGrants: [],
    extensionManifests: [],
    launchGrants: [
      ...lists.allowWrite.map((path) => policyGrantRow(path, "rw", "launch-grant", literalLaunchGrants)),
      ...lists.allowRead.map((path) => policyGrantRow(path, "ro", "launch-grant", literalLaunchGrants)),
      ...(lists.floorPierces ?? []).map((path) => policyGrantRow(path, "ro", "floor-pierce", literalLaunchGrants)),
    ],
  });
}

// Windows environment names are case-insensitive. Preserve every existing indexed pair and its spelling.
function appendGitDirectoryTrust(env: Record<string, string>, worktree: string): boolean {
  const names = new Map(Object.keys(env).map(name => [name.toUpperCase(), name]));
  const countKey = names.get("GIT_CONFIG_COUNT") ?? "GIT_CONFIG_COUNT";
  const value = env[countKey] ?? "0";
  if (!/^\d+$/u.test(value)) return false;
  const count = Number(value);
  if (!Number.isSafeInteger(count + 1)) return false;
  const key = `GIT_CONFIG_KEY_${count}`;
  const entry = `GIT_CONFIG_VALUE_${count}`;
  if (names.has(key) || names.has(entry)) return false;
  env[countKey] = String(count + 1);
  env[key] = "safe.directory";
  env[entry] = worktree;
  return true;
}

function bindGitDirectoryTrust(marker: MxcRankedPath | undefined, env: Record<string, string>, lifecycle: ContainedShellLifecycle,
  keepJobPins: HeldWindowsDirectory["keepJobPins"]): (() => void) | undefined {
  if (marker?.obligation.directory !== true || keepJobPins === undefined) return undefined;
  let facts: WindowsDaclFacts | undefined;
  try { [facts] = readWindowsDacls([marker.path], { parent: true }); }
  catch { return undefined; }
  if (facts === undefined) return undefined;
  if (!matchesRankedPath(marker, facts)) throw gitDiscoveryParentRefused(marker.path);
  const { currentUserSid: user, dacl, parent } = facts;
  const worktree = facts.ancestors.at(-1)?.canonical;
  if (worktree == null || !user || dacl?.owner !== user || parent?.owner !== user) return undefined;

  // The worktree, the marker and the marker's objects directory stay in place for the run. Windows sets mount-point and
  // symbolic-link data only on an empty directory, so the held child keeps the marker from becoming a reparse point and
  // the held marker does the same for the worktree.
  const held: HeldWindowsOwnedDirectory[] = [];
  const release = (): void => { for (const handle of held.splice(0).reverse()) handle.release(); };
  const hold = (path: string): HeldWindowsOwnedDirectory | undefined => {
    const handle = holdWindowsOwnedDirectory(path);
    if (handle !== undefined) held.push(handle);
    return handle;
  };
  let matches: () => boolean;
  try {
    const heldTree = hold(worktree);
    const heldMarker = heldTree && hold(marker.path);
    const heldObjects = heldMarker && hold(winPath.join(marker.path, "objects"));
    const objects = heldObjects?.identity();
    matches = () => heldTree?.matches(parent.identity, user) === true && heldMarker?.matches(dacl.identity, user) === true
      && objects !== undefined && heldObjects?.matches(objects, user) === true;
    // Every descriptor must still describe the object on its retained handle.
    if (!matches() || !keepJobPins(held) || !appendGitDirectoryTrust(env, stripExtendedPathPrefix(worktree))) {
      release();
      return undefined;
    }
  } catch (error) {
    release();
    throw error;
  }
  lifecycle.defer(release);
  return () => { if (!matches()) throw gitDiscoveryParentRefused(marker.path); };
}

export type MxcShellPreparationStage = "sandbox-prep" | "egress-prep" | "inline-policy-ready" | "policy-pipe-ready";
export type MxcParserPreparationStage = MxcShellPreparationStage | "launcher-verified" | "dispatch-verified" | "seal-verified-at-activation";

export interface PrepareMxcShellLaunchInput {
  /** The invocation's egress token (`egress-invocations.ts`): the identity its listener stamps. */
  readonly egressToken: string;
  readonly commandLine: string;
  readonly cwd: string;
  /** What the shell computed for this command. The protected read floor is added here. */
  readonly filesystem: Omit<MxcShellPolicyLists, "protectedFloor" | "userDenyRead">;
  /** The HOME the host created for this invocation: the one directory under the container runtime root it is granted. */
  readonly sandboxHome?: string;
  /** The child's secret-stripped environment. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly directoryHeld?: boolean;
  readonly keepJobPins?: NonNullable<HeldWindowsDirectory["keepJobPins"]>;
  readonly exists: (path: string) => boolean;
  readonly assertWorkingDirectory?: () => void;
  readonly assertCommand?: () => void;
  readonly assertDelivery?: () => void;
  readonly markTiming?: (stage: MxcShellPreparationStage) => void;
  readonly markParserTiming?: (stage: MxcParserPreparationStage) => void;
  /** The only roots this launch needs. Grants outside them and deny rows that cannot touch them are left out. */
  readonly rowScope?: readonly string[];
  readonly gitDiscovery?: { readonly project: string; readonly vacantWriteDenies: readonly string[] };
  /** Host-side policy evidence for the contained payload. Parser children do not request this scan. */
  readonly protectedReadScan?: MxcProtectedReadScan;
  readonly preparedReadPolicy?: ReturnType<typeof observeMxcShellFilesystem>;
}

/**
 * Rows that can concern a launch confined to its roots: at, above or beneath one of them. A pattern or a relative spelling
 * is kept. A row spelled through an alias of a root is left out. Only parser launches are scoped this way and they run no
 * command code, and their roots are their working directory and HOME: a fresh empty folder before the card, the project after
 * consent. Write roots outside the project are not in that scope.
 */
export function rowsWithinLaunchScope(rows: readonly string[], roots: readonly string[]): string[] {
  const related = (path: string) => roots.some(root => isWindowsPathAtOrUnder(path, root) || isWindowsPathAtOrUnder(root, path));
  return rows.filter(path => !winPath.isAbsolute(path) || /[*?[\]{}]/u.test(path) || related(path));
}

/** Grants at or beneath one of the roots. */
function grantsWithinLaunchScope(grants: readonly string[], roots: readonly string[]): string[] {
  return grants.filter(path => roots.some(root => isWindowsPathAtOrUnder(path, root)));
}

function matchesRankedPath({ path, obligation }: MxcRankedPath, facts: WindowsPathFacts | undefined): boolean {
  if (!facts || admitWindowsReparse(facts, "grant") !== true) return false;
  if (obligation.kind === "missing" ? facts.exists !== false : facts.exists !== true
    || facts.directory !== obligation.directory || facts.canonical === null || windowsPathKey(facts.canonical) !== windowsPathKey(path)) return false;
  const existing = [...facts.ancestors, facts].filter(component => component.exists === true);
  const anchor = existing.at(-1)?.canonical;
  return anchor != null && windowsPathKey(anchor) === windowsPathKey(obligation.anchorTarget)
    && existing.length === obligation.chain.length
    && existing.every((component, index) => {
      const identity = obligation.chain[index];
      return identity !== undefined && windowsObjectKey(identity) === windowsObjectKey(component);
    });
}

type MxcShellFilesystemInput = Pick<PrepareMxcShellLaunchInput,
  "cwd" | "filesystem" | "sandboxHome" | "rowScope" | "gitDiscovery" | "protectedReadScan" | "assertWorkingDirectory">;

function bindMxcShellRuntimeRoot() {
  const runtimeRoot = requireMxcContainerStartRoot();
  return {
    runtimeRoot,
    assertRuntimeRoot() {
      if (requireMxcContainerStartRoot() !== runtimeRoot) throw new Error("Container runtime root changed before spawn");
    },
  };
}

export function observeMxcShellFilesystem(input: MxcShellFilesystemInput, assertRuntimeRoot = bindMxcShellRuntimeRoot().assertRuntimeRoot,
  issuedHome = issuedContainerHome(input.sandboxHome)) {
  // The invocation's own HOME lies in the runtime root's state; it is passed only while live and still the issuance held.
  const ownHome = (): string | undefined => {
    if (issuedHome === undefined) return undefined;
    const held = heldIssuedContainerHome(issuedHome);
    return insideOwnWindowsSandboxHome(issuedHome.home, issuedHome.home) ? held : undefined;
  };
  const gitDiscovery = input.rowScope === undefined ? input.gitDiscovery : undefined;
  let initialGitPaths: readonly MxcRankedPath[] | undefined;
  let initialStrays: readonly MxcStrayGitMarker[] | undefined;
  const assertGitPathsCurrent = (): void => {
    for (const stray of initialStrays ?? []) stray.assertCurrent();
    if (initialGitPaths !== undefined && initialGitPaths.length > 0) {
      const paths = initialGitPaths.map(proof => proof.path);
      let current: readonly WindowsPathFacts[];
      try { current = pinWindowsPaths(paths, { batch: true }); }
      catch { throw gitDiscoveryParentRefused(paths.join(", ")); }
      initialGitPaths.forEach((proof, index) => {
        if (!matchesRankedPath(proof, current[index])) throw gitDiscoveryParentRefused(proof.path);
      });
    }
  };
  const sealed = sealTargetObservation(() => {
    assertGitPathsCurrent();
    assertRuntimeRoot();
    // A grant would carve the Ave home deny open, so inside that home only a re-allowed child is granted.
    const insideBoundary = (path: string): boolean => aveHomeReadBoundaryCovering(path) !== undefined;
    // The container runtime root is closed to reads and writes alike: a grant inside it would outrank its deny. Only this invocation's own HOME is granted there, and the deny is restated so it holds beneath a granted ancestor.
    const privateRoots = appOwnedSandboxPrivateRoots();
    const privateRootCovering = protectedReadDenyMatcher(privateRoots);
    const insideClosedRoot = (path: string): boolean =>
      privateRootCovering(path) !== undefined && !insideOwnWindowsSandboxHome(path, input.sandboxHome);
    assertIssuedContainerHomeInPlace(input.sandboxHome);
    // No working directory inside the root except the invocation's own issued HOME itself, by identity.
    if (privateRootCovering(input.cwd) !== undefined && !isIssuedContainerHome(input.cwd, input.sandboxHome)) throw new Error("Container shell working directory is inside the sandbox runtime root");
    // Before ranking: the runtime root is only an ordinary read deny there, which an equal or enclosing write survives.
    const home = ownHome();
    const statePaths = declaredConfinementStatePaths();
    assertWriteGrantsOutsideConfinementState(input.filesystem.allowWrite, statePaths, undefined, home);
    const scope = input.rowScope;
    const scopedRows = (rows: readonly string[]): string[] => scope === undefined ? [...rows] : rowsWithinLaunchScope(rows, scope);
    const scopedGrants = (rows: readonly string[]): readonly string[] => scope === undefined ? rows : grantsWithinLaunchScope(rows, scope);
    const allowRead = scopedGrants(input.filesystem.allowRead).filter((path) => !insideBoundary(path) && !insideClosedRoot(path));
    const allowWrite = scopedGrants(input.filesystem.allowWrite).filter((path) => !insideBoundary(path) && !insideClosedRoot(path));
    const denyRead = scopedRows([...new Set([...input.filesystem.denyRead, ...privateRoots])]);
    const userDenyRead = scopedRows(getUserReadDenies());
    const protectedFloor = scopedRows(getProtectedReadDenyFloor().filter((path) => !userDenyRead.includes(path)));
    const { denyWrite, independentWriteDenies, requiredWriteDenies, floorPierces } = input.filesystem;
    const scopedFilesystem = scope === undefined ? input.filesystem : {
      ...input.filesystem,
      denyWrite: scopedRows(denyWrite),
      ...(independentWriteDenies === undefined ? {} : { independentWriteDenies: scopedRows(independentWriteDenies) }),
      ...(requiredWriteDenies === undefined ? {} : { requiredWriteDenies: scopedRows(requiredWriteDenies) }),
      ...(floorPierces === undefined ? {} : { floorPierces: scopedGrants(floorPierces) }),
    };
    let rankedPaths: readonly MxcRankedPath[] = [];
    const scan = input.protectedReadScan;
    const grants = rankMxcFilesystem(shellPolicyModel({ ...scopedFilesystem, allowWrite, allowRead, denyRead, protectedFloor, userDenyRead }),
      (paths, strays) => {
        for (const stray of strays) stray.assertCurrent();
        initialStrays ??= strays;
        rankedPaths = paths;
      },
      gitDiscovery === undefined ? undefined : { ...gitDiscovery, cwd: input.cwd, independentWriteDenies: independentWriteDenies ?? [] },
      scan === undefined ? undefined : {
        ...scan,
        requiredPaths: [...(scan.requiredPaths ?? []), resolvePathForPolicy(input.cwd), ...(issuedHome === undefined ? [] : [issuedHome.home])],
      });
    const gitPaths = rankedPaths.filter(proof => proof.obligation.origin.source === "git-discovery");
    initialGitPaths ??= gitPaths;
    const allowed = [...grants.readwrite, ...grants.readonly];
    const cwdPaths = allowed.some(path => isWindowsPathAtOrUnder(input.cwd, path)) ? [input.cwd] : [];
    const paths = [...new Set([...cwdPaths, ...allowed, ...grants.denied, ...gitPaths.map(proof => proof.path)]
      .map(path => {
        const normalized = winPath.normalize(path);
        return normalized === winPath.parse(normalized).root ? normalized : normalized.replace(/\\+$/u, "");
      }))];
    const facts = pinWindowsPaths(paths, { batch: true });
    const byPath = new Map(paths.map((path, index) => [windowsPathKey(path), facts[index]]));
    const witnessed = new Set(rankedPaths.map(({ path }) => windowsPathKey(path)));
    const changedGitPath = gitPaths.find(proof => !matchesRankedPath(proof, byPath.get(windowsPathKey(proof.path))));
    if (changedGitPath !== undefined) throw gitDiscoveryParentRefused(changedGitPath.path);
    if ([...allowed, ...grants.denied].some(path => !witnessed.has(windowsPathKey(path)))
      || rankedPaths.some(proof => !matchesRankedPath(proof, byPath.get(windowsPathKey(proof.path))))) {
      throw new Error("Container filesystem grant changed before spawn");
    }
    // Only the nearest existing discovery marker can name the parent repository. A gitfile does not prove its target.
    const parentMarker = gitPaths.filter(proof => proof.obligation.kind !== "missing")
      .sort((left, right) => right.path.length - left.path.length)[0];
    const grantFacts = facts.map(row => [...row.ancestors, row].map(part => [part.exists,
      part.exists === true ? windowsObjectKey(part) : null, part.canonical, part.directory, part.reparseTag, part.reparseTarget]));
    assertWriteGrantsOutsideConfinementState(grants.readwrite, statePaths, undefined, home);
    const cwd = resolvePathForPolicy(input.cwd);
    input.assertWorkingDirectory?.();
    const directory = process.platform === "win32" ? captureShellWorkingDirectoryIdentity(input.cwd) : undefined;
    return {
      cwd,
      cwdIdentity: directory === undefined ? undefined : [directory.realpath, String(directory.dev), String(directory.ino)],
      home,
      grants,
      grantIdentity: mxcRankedGrantIdentity(grants),
      grantFacts,
      gitDiscovery,
      parentMarker,
    };
  }, JSON.stringify);
  return { ...sealed, assertGitPathsCurrent };
}

/** Margin MXC's own timeout keeps behind the host's lifetime watch. */
const MXC_TIMEOUT_MARGIN_MS = 30_000;

/**
 * Every resource is registered with `lifecycle` as it is allocated, and every failure is thrown raw: the
 * lifecycle's owner disposes and formats. Ending the invocation (its release, its cancellation, a route
 * change) revokes the lifecycle, which stops all forwarding at once.
 */
export async function prepareMxcShellLaunch(input: PrepareMxcShellLaunchInput, lifecycle: ContainedShellLifecycle): Promise<MxcShellLaunch> {
  const markTiming = input.markParserTiming ?? input.markTiming;
  const issuedHome = issuedContainerHome(input.sandboxHome);
  const capability = detectMxcShellCapability();
  if (capability === undefined) throw new Error("Container shell route is unavailable");
  // Before anything is allocated: a runtime root that was not proved private refuses every container start.
  const { runtimeRoot, assertRuntimeRoot } = bindMxcShellRuntimeRoot();
  const token = input.egressToken;
  const isRouteCurrent = (): boolean => detectMxcShellCapability() === capability;
  const egress = openShellEgressAdmission({ token, lifecycle, isRouteCurrent, releaseOnRevoke: true });
  const { assertAdmission } = egress;
  assertAdmission();
  let wxcExec: string;
  let launcherIdentity: string;
  // Taken before the launcher check starts, so its failure reaches only the evidence it was measured against.
  const backendObservation = observeWindowsBackend("container", "shell");
  try {
    launcherIdentity = getHostWxcExecIdentity();
    wxcExec = await resolveHostWxcExecPath(launcherIdentity);
  } catch (error) {
    if (error instanceof MxcLauncherIntegrityError) reportWindowsBackendLoss(backendObservation);
    // The resolver's failures name the launcher's absolute path.
    throw new Error("Contained shell launcher could not be verified on this installation");
  }
  if (!input.exists(wxcExec)) {
    reportWindowsBackendLoss(backendObservation);
    throw new Error("Contained shell launcher is missing from this installation");
  }
  input.markParserTiming?.("launcher-verified");
  const { preparedReadPolicy } = input;
  if (preparedReadPolicy !== undefined) {
    if (input.protectedReadScan === undefined || preparedReadPolicy.observation.home !== input.sandboxHome
        || preparedReadPolicy.observation.cwd !== resolvePathForPolicy(input.cwd)
        || JSON.stringify(preparedReadPolicy.observation.gitDiscovery) !== JSON.stringify(input.gitDiscovery)) {
      throw new Error("Contained read policy no longer matches the launch");
    }
    preparedReadPolicy.seal.verify();
  }
  const { observation: { grants, parentMarker }, seal, assertGitPathsCurrent } =
    preparedReadPolicy ?? observeMxcShellFilesystem(input, assertRuntimeRoot, issuedHome);
  const env = containerShellEnvironment(input.env);
  const assertGitTrust = bindGitDirectoryTrust(parentMarker, env, lifecycle, input.keepJobPins);
  const assertSeal = (): void => {
    seal.verify();
    assertGitTrust?.();
  };
  // The seal is observed again only where the policy reaches the container: at activation and at each pipe write.
  // Steps before those release nothing, so they keep the cheap checks.
  const assertDispatch = (sealed: boolean): void => withLocalityDecision(() => {
    assertAdmission();
    if (sealed) assertSeal();
    input.assertCommand?.();
    if (getHostWxcExecIdentity() !== launcherIdentity) throw new Error("Contained shell launcher changed before spawn");
  });
  assertAdmission();
  markTiming?.("sandbox-prep");
  const listener = await egress.openProxy();
  markTiming?.("egress-prep");
  assertDispatch(false);
  input.markParserTiming?.("dispatch-verified");
  const systemRoot = windowsSystemRoot();
  if (!Object.keys(env).some((key) => key.toUpperCase() === "SYSTEMROOT")) env["SYSTEMROOT"] = systemRoot;
  const request = buildMxcShellRequest({
    commandLine: input.commandLine,
    cwd: winPath.normalize(input.cwd),
    grants,
    env,
    proxyUrl: listener.url,
    timeoutMs: input.timeoutMs + MXC_TIMEOUT_MARGIN_MS,
  });
  const transport = await openMxcRequestTransport(request, wxcExec, {
    root: runtimeRoot, signal: lifecycle.signal,
    held: input.directoryHeld === true,
    assertBeforeSetup: assertRuntimeRoot,
    assertStillValid: () => withLocalityDecision(() => {
      assertDispatch(false);
      if (egress.active) input.assertDelivery?.();
    }),
    assertBeforeRelease: () => withLocalityDecision(() => {
      if (input.protectedReadScan === undefined) assertSeal();
      else assertDispatch(true);
    }),
  });
  lifecycle.defer(() => transport.release());
  assertAdmission();
  markTiming?.(transport.args[0] === "--config" ? "policy-pipe-ready" : "inline-policy-ready");
  let watchedNotice: string | undefined;
  const claim = grants.watched === undefined ? undefined : claimMxcWatchedRows(grants.watched, { commandId: token });
  // Command end is a detection point: this launch's own names first, then every watched name and the receipts no result carried yet.
  lifecycle.defer(async () => {
    if (!egress.active) return;
    const notices: string[] = [];
    let failure: unknown;
    for (const check of [() => claim?.release(), () => hasWatchedWork() ? sweepWatchedRows({ commandId: token }) : undefined]) {
      try {
        const notice = await check();
        if (notice !== undefined) notices.push(notice);
      } catch (error) {
        if (error instanceof WatchedQuarantineError) notices.push(error.message);
        failure = error;
        // The wider check would only report the same failed move again.
        break;
      }
    }
    if (notices.length > 0) watchedNotice = notices.join("\n");
    if (failure !== undefined) throw failure;
  });
  const bindHeldPolicy = transport.bindHeldPolicy;
  return {
    argv: [wxcExec, ...transport.args],
    proxyPort: listener.port,
    get watchedNotice() { return watchedNotice; },
    activate: (assertSpawnDirectory) => {
      const assertStillValid = (): void => {
        assertDispatch(true);
        assertSpawnDirectory?.();
      };
      if (claim === undefined) withLocalityDecision(assertStillValid);
      else withLocalityDecision(() => {
        assertGitPathsCurrent();
        claim.start(assertStillValid);
      });
      const observation = observeWindowsBackend("container", "shell");
      egress.activate();
      input.markParserTiming?.("seal-verified-at-activation");
      return observation;
    },
    bindChild: (child) => {
      if (!egress.active) throw new Error("Container shell launch must be active before binding a child");
      transport.bindChild(child);
    },
    ...(bindHeldPolicy !== undefined && {
      bindHeldPolicy: (launcher, readerPid, onFailure) => {
        if (!egress.active) throw new Error("Container shell launch must be active before binding a child");
        return bindHeldPolicy(launcher, readerPid, onFailure);
      },
    }),
  };
}
