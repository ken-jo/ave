// Prepare invocation-scoped container launch resources. The invocation's lifecycle closes the proxy only after the launcher and its job
// have exited, so a surviving process can never reach a port reused by another invocation.
import { createLogger } from "../lib/logger.js";
import { TargetIdentityChangedError, type TargetSeal } from "../permissions/target-seal.js";
import { discoverEnclosingRepository, enclosingRepositoryEnvironment, enclosingRepositoryFitsWrites, type EnclosingRepositoryGrant } from "../permissions/enclosing-repository-discovery.js";
import { gitDiscoveryParentRefused, hostSupportsVacantGitRows } from "../permissions/mxc-git-discovery.js";
import { resolvePathForPolicy } from "../permissions/sensitive-paths.js";
import { captureShellWorkingDirectoryIdentity } from "../permissions/shell-working-directory-identity.js";
import { win32 as winPath } from "node:path";
import { admitLocalPath, localFs, withLocalityDecision } from "../shared/local-path-io.js";
import { withWindowsRuntimePathFacts } from "../shared/windows-boot-path-facts.js";
import { holdSandboxGitWrites } from "../shared/host-git.js";
import { windowsSystemRoot } from "../shared/windows-system-path.js";
import { holdWindowsDirectory, pinWindowsPaths, windowsPathKey, type WindowsPathFacts } from "../shared/windows-path-facts.js";

import { appOwnedSandboxPrivateRoots, aveHomeReadBoundaryCovering, getProtectedReadDenyFloor, getUserReadDenies, getUserWriteDenies, insideOwnWindowsSandboxHome, protectedReadDenyMatcher } from "../permissions/os-sandbox.js";
import { assertWriteGrantsOutsideConfinementState, declaredConfinementStatePaths } from "../permissions/confinement-state-paths.js";
import { detectMxcShellCapability } from "../permissions/sandbox-capability.js";
import { observeWindowsBackend, parserStartsWithoutProxy, reportWindowsBackendLoss, type WindowsBackendObservation } from "../permissions/windows-confinement-evidence.js";
import {
  admitMxcFilesystem,
  buildMxcShellRequest,
  getHostWxcExecIdentity,
  isWindowsPathAtOrUnder,
  MxcLauncherIntegrityError,
  type MxcProtectedReadScan,
  type MxcRankedPath,
  mxcPolicyQuestion,
  mxcRankedGrantIdentity,
  openMxcRequestTransport,
  type MxcMatchedFolder,
  type MxcRequestTransport,
  rankMxcFilesystem,
  resolveHostWxcExecPath,
  selectMxcEnclosingRequest,
} from "../permissions/mxc-windows.js";
import { requireEnforceable } from "../permissions/admitted-obligation.js";
import { matchesAdmittedPath, MxcPolicyRecord, policyPathFacts } from "../permissions/mxc-policy-record.js";
import { buildPolicyModel, isPolicyFloorRow, isPolicyGrantRow, policyFloorRow, policyGrantRow, requiredWriteDenyRow, type PolicyFloorRow, type PolicyModel } from "../permissions/policy-model.js";
import { SANDBOX_BARE_REPOSITORY_ENTRIES } from "../permissions/sensitive-paths.js";
import { requireMxcContainerStartRoot } from "../permissions/mxc-runtime-root.js";
import { assertIssuedContainerHomeInPlace, claimPrivateRead, heldIssuedContainerHome, heldPrivateRead, isIssuedContainerHome, issuedContainerHome,
  type PrivateReadGrant } from "../permissions/sandbox-home-registry.js";
import { holdGitFolders } from "../permissions/windows-directory-hold.js";
import { claimMxcWatchedRows, hasWatchedWork, sweepWatchedRows, WatchedQuarantineError } from "../permissions/windows-watched-rows.js";
import type { ContainedShellLifecycle } from "./contained-shell-lifecycle.js";
import { openShellEgressAdmission } from "./shell-egress-admission.js";
import { isolatedFileDenies, type SavedFileDenies } from "../permissions/rules/scoped-rule-matcher.js";
import { MAX_WINDOWS_CLOSED_FILES } from "../shared/windows-closed-files-limit.js";
import { newLookUpRound, type LookUpRound } from "../permissions/kept-pattern-look-up.js";
import { closeWindowsFiles, WindowsClosedFilesRefusal, type ClosedPlace, type WindowsClosedFiles } from "../permissions/windows-closed-files.js";
import { currentAveHomeBoundarySnapshot } from "../permissions/ave-home-boundary-snapshot.js";
import { unattendedShellProfileOf } from "../permissions/unattended-lane-registry.js";

const log = createLogger("mxc-shell-launch");

export interface MxcShellLaunch extends Pick<MxcRequestTransport, "bindChild" | "bindHeldPolicy"> {
  /** `wxc-exec.exe` followed by its arguments; spawn with `shell: false`. */
  readonly argv: readonly string[];
  /** The files and folders closed for this command, to say so in its result. */
  readonly closedFiles: readonly ClosedPlace[];
  /** 0 for a parser whose container starts without a proxy entry. */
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
  /** Spellings of write denies on the launch's own `config.worktree` names. They mark rows of the lists above and add none. */
  readonly ownWorktreeConfigs?: readonly string[];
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
  const own = new Set(lists.ownWorktreeConfigs);
  const marked = (row: PolicyFloorRow): PolicyFloorRow => own.has(row.path) ? { ...row, ownWorktreeConfig: true } : row;
  return buildPolicyModel({
    floors: [
      ...literalAndPatternFloors,
      ...lists.denyRead.map((path) => policyFloorRow(path, "denied", "read-boundary", false)),
      ...lists.denyWrite.filter(path => !required.has(path)).map((path) => marked(policyFloorRow(path, "ro", "protected-name", false))),
      ...(lists.independentWriteDenies ?? []).map((path) => marked(policyFloorRow(path, "ro", "protected-name", false))),
      ...[...required].map((path) => marked(requiredWriteDenyRow(path))),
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

export type MxcShellPreparationStage = "sandbox-prep" | "egress-prep" | "inline-policy-ready" | "policy-pipe-ready";
export type MxcParserPreparationStage = MxcShellPreparationStage | "launcher-verified" | "dispatch-verified" | "seal-verified-at-activation";

export interface PrepareMxcShellLaunchInput {
  /** The invocation's egress token (`egress-invocations.ts`): the identity its listener stamps. */
  readonly egressToken: string;
  readonly commandLine: string;
  readonly cwd: string;
  /** What the shell computed for this command. The protected read floor is added here. */
  readonly filesystem: Omit<MxcShellPolicyLists, "protectedFloor" | "userDenyRead">;
  /** What the person closed. Every start must say it, `undefined` for no rule, and for a parser, which runs no command code. */
  readonly savedFileDenies: SavedFileDenies | undefined;
  /** The project of a command that runs with nobody there: no program reads a secret file. */
  readonly secretsClosedIn: string | undefined;
  /** The HOME the host created for this invocation: the one directory under the container runtime root it is granted. */
  readonly sandboxHome?: string;
  /** The one private folder of Ave this one command may read, never write. A launch that cannot grant it is refused. */
  readonly privateRead?: PrivateReadGrant;
  /** The child's secret-stripped environment. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly directoryHeld?: boolean;
  readonly onEnclosingHoldLoss?: () => void;
  readonly enclosingRepository?: EnclosingRepositoryGrant;
  readonly exists: (path: string) => boolean;
  readonly assertWorkingDirectory?: () => void;
  readonly assertCommand?: () => void;
  readonly assertDelivery?: () => void;
  readonly markTiming?: (stage: MxcShellPreparationStage) => void;
  readonly markParserTiming?: (stage: MxcParserPreparationStage) => void;
  /** The only roots this launch needs. Grants outside them and deny rows that cannot touch them are left out. */
  readonly rowScope?: readonly string[];
  readonly gitDiscovery?: { readonly project: string; readonly vacantWriteDenies: readonly string[] };
  readonly matchedFolders?: readonly MxcMatchedFolder[];
  /** Host-side policy evidence for the contained payload. Parser children do not request this scan. */
  readonly protectedReadScan?: MxcProtectedReadScan;
  readonly preparedReadPolicy?: ReturnType<typeof observeMxcShellFilesystem>;
}

/**
 * Rows that can concern a launch confined to its roots: at, above or beneath one of them. A pattern or a relative spelling
 * is kept. A row spelled through an alias of a root is left out. Only parser launches are scoped this way and they run no
 * command code, and their roots are their working directory and HOME. Those are one fresh folder, or the project and HOME for a text that
 * may load from its folder while it is parsed. Write roots outside the project are not in that scope.
 */
export function rowsWithinLaunchScope(rows: readonly string[], roots: readonly string[]): string[] {
  const related = (path: string) => roots.some(root => isWindowsPathAtOrUnder(path, root) || isWindowsPathAtOrUnder(root, path));
  return rows.filter(path => !winPath.isAbsolute(path) || /[*?[\]{}]/u.test(path) || related(path));
}

/** Grants at or beneath one of the roots. */
function grantsWithinLaunchScope(grants: readonly string[], roots: readonly string[]): string[] {
  return grants.filter(path => roots.some(root => isWindowsPathAtOrUnder(path, root)));
}

type MxcShellFilesystemInput = Pick<PrepareMxcShellLaunchInput,
  "cwd" | "filesystem" | "sandboxHome" | "rowScope" | "gitDiscovery" | "matchedFolders" | "protectedReadScan" | "assertWorkingDirectory" | "privateRead"> & {
  readonly enclosingRepository?: EnclosingRepositoryGrant;
  /** What is closed for this launch, looked up once: the check before the release ranks the same rows. */
  readonly closedFiles: WindowsClosedFiles | undefined;
  /** The named targets of a scanned read in the enclosing repository. Only these are granted, not its root. */
  readonly enclosingReads?: readonly string[];
};

/** The scan of a named target sees nothing above it, so a target inside a bare store is found by the store's layout. */
function assertOutsideBareRepository(path: string, root: string): void {
  withLocalityDecision(() => {
    for (let parent = winPath.dirname(path); isWindowsPathAtOrUnder(parent, root); parent = winPath.dirname(parent)) {
      if (SANDBOX_BARE_REPOSITORY_ENTRIES.every(entry => localFs.lstat(admitLocalPath(winPath.join(parent, entry))) !== undefined)) {
        throw new Error("The named target is inside a bare repository");
      }
    }
  });
}

/** How often the check before a release held, built the policy again, or refused, since start. */
const releaseChecks = { held: 0, rebuilt: 0, refused: 0 };

function bindMxcShellRuntimeRoot() {
  const runtimeRoot = requireMxcContainerStartRoot();
  return {
    runtimeRoot,
    assertRuntimeRoot() {
      if (requireMxcContainerStartRoot() !== runtimeRoot) throw new Error("Container runtime root changed before spawn");
    },
  };
}

/**
 * The container policy of one launch, built once. `seal.verify` proves the live state again and compares everything the build was read from
 * with its record. Only when something differs, or the record cannot tell, is the policy built again: the same rows pass, others refuse.
 */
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
  const assertGitPathsCurrent = (): void => {
    if (initialGitPaths !== undefined && initialGitPaths.length > 0) {
      const paths = initialGitPaths.map(proof => proof.path);
      let current: readonly WindowsPathFacts[];
      try { current = pinWindowsPaths(paths, { batch: true }); }
      catch { throw gitDiscoveryParentRefused(paths.join(", ")); }
      initialGitPaths.forEach((proof, index) => {
        if (!matchesAdmittedPath(proof.path, proof.obligation, current[index])) throw gitDiscoveryParentRefused(proof.path);
      });
    }
  };
  // The live state and the rows it asks for.
  const ask = () => {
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
    const scan = input.protectedReadScan;
    const enclosing = input.enclosingRepository;
    enclosing?.verify();
    // Git commands never take the scanned route. It grants the named targets alone, and its scan denies any Git metadata below them.
    const metadata = scan === undefined ? enclosing : undefined;
    const namedReads = scan === undefined || enclosing === undefined ? [] : input.enclosingReads ?? [];
    if (enclosing !== undefined) for (const path of namedReads) assertOutsideBareRepository(path, enclosing.root);
    const extraRead = [...namedReads, ...(metadata === undefined ? [] : [metadata.root]),
      ...(metadata?.markerFile ? [metadata.marker] : []),
      ...(metadata?.rows.readonlyCarrier === undefined ? [] : [metadata.rows.readonlyCarrier])];
    const extraWrite = metadata?.rows.writableRoots ?? [];
    if ([...extraRead, ...extraWrite].some(path => insideBoundary(path) || insideClosedRoot(path))) {
      throw new Error("Enclosing repository overlaps protected state");
    }
    const privateFolder = input.privateRead === undefined ? undefined : heldPrivateRead(input.privateRead);
    if (privateFolder !== undefined && (scan !== undefined || scope !== undefined || insideBoundary(privateFolder.folder)
      || !insideOwnWindowsSandboxHome(privateFolder.folder, privateFolder.home) || protectedReadDenyMatcher(userDenyRead)(privateFolder.folder) !== undefined)) {
      throw new Error("Private folder cannot be granted to this command");
    }
    const privateRows = privateFolder === undefined ? [] : [privateFolder.folder];
    const writeDenies = enclosing === undefined ? [] : getUserWriteDenies();
    if (writeDenies.some(entry => typeof entry === "string" && (!winPath.isAbsolute(entry) || /[*?[\]{}]/u.test(entry)))) {
      throw new Error("Enclosing repository cannot represent the configured write deny");
    }
    const ownConfigs = enclosing === undefined ? [] : [enclosing.gitdir, enclosing.common].map(store => winPath.join(store, "config.worktree"));
    const enclosingControls: readonly PolicyFloorRow[] = enclosing === undefined ? [] : [
      ...enclosing.rows.controls.map(({ path }): PolicyFloorRow => ({ ...policyFloorRow(path, "ro", "protected-name", true),
        ...(ownConfigs.includes(path) ? { ownWorktreeConfig: true as const } : {}) })),
      ...writeDenies.map(entry => policyFloorRow(typeof entry === "string" ? entry : entry.path, "ro", "protected-name", true)),
    ];
    const model = shellPolicyModel({ ...scopedFilesystem, allowWrite, allowRead, denyRead, protectedFloor, userDenyRead },
      [...enclosingControls, ...input.closedFiles?.rows ?? []]);
    const overlayModel = enclosing === undefined && privateFolder === undefined ? model : buildPolicyModel({
      floors: model.rows.filter(isPolicyFloorRow), userGrants: [], extensionManifests: [],
      launchGrants: [...model.rows.filter(isPolicyGrantRow), ...[...extraRead, ...privateRows].map(path => policyGrantRow(path, "ro", "launch-grant", true)),
        ...extraWrite.map(path => policyGrantRow(path, "rw", "launch-grant", true))],
    });
    return { home, statePaths, scan, enclosing, metadata, namedReads, extraRead, extraWrite, independentWriteDenies, privateRows, model: overlayModel };
  };
  const workingDirectory = () => {
    const cwd = resolvePathForPolicy(input.cwd);
    input.assertWorkingDirectory?.();
    const directory = process.platform === "win32" ? captureShellWorkingDirectoryIdentity(input.cwd) : undefined;
    return { cwd, cwdIdentity: directory === undefined ? undefined : [directory.realpath, String(directory.dev), String(directory.ino)] };
  };
  const build = ({ home, statePaths, scan, enclosing, metadata, namedReads, extraRead, extraWrite, independentWriteDenies, privateRows, model }: ReturnType<typeof ask>) => {
    assertGitPathsCurrent();
    const record = new MxcPolicyRecord();
    let rankedPaths: readonly MxcRankedPath[] = [];
    let gitCeiling: string | undefined;
    const grants = rankMxcFilesystem(model,
      paths => { rankedPaths = paths; },
      gitDiscovery === undefined ? undefined : {
        ...gitDiscovery, cwd: input.cwd, independentWriteDenies: independentWriteDenies ?? [],
        ...(metadata === undefined ? {} : { enclosingRepository: metadata }),
        onCeiling: directory => { gitCeiling = directory; },
      },
      scan === undefined ? undefined : {
        ...scan,
        ...(enclosing === undefined ? {} : { gitLayouts: [...(scan.gitLayouts ?? []), enclosing], namedReads }),
        requiredPaths: [...(scan.requiredPaths ?? []), resolvePathForPolicy(input.cwd), ...(issuedHome === undefined ? [] : [issuedHome.home])],
      }, input.matchedFolders, record);
    for (const folder of privateRows) {
      if (!grants.readonly.some(row => windowsPathKey(row) === windowsPathKey(folder)) || grants.denied.some(row => isWindowsPathAtOrUnder(row, folder))
        || grants.readwrite.some(row => isWindowsPathAtOrUnder(row, folder) || isWindowsPathAtOrUnder(folder, row))) {
        throw new Error("Private folder cannot be granted to this command");
      }
    }
    if (enclosing !== undefined) {
      const has = (rows: readonly string[], path: string) => rows.some(row => windowsPathKey(row) === windowsPathKey(path));
      const protects = (path: string) => {
        const writable = grants.readwrite.filter(row => isWindowsPathAtOrUnder(path, row));
        return writable.length === 0 || [...grants.readonly, ...grants.denied].some(row => isWindowsPathAtOrUnder(path, row)
          && writable.every(root => windowsPathKey(row) !== windowsPathKey(root) && isWindowsPathAtOrUnder(row, root)));
      };
      const baselineWrites = grants.readwrite.filter(path => !has(extraWrite, path));
      if (gitDiscovery === undefined || !enclosingRepositoryFitsWrites(enclosing, gitDiscovery.project, baselineWrites)
        || extraRead.some(path => !has(grants.readonly, path))
        || extraWrite.some(path => !has(grants.readwrite, path) || grants.denied.some(row => isWindowsPathAtOrUnder(path, row)))
        || enclosing.rows.controls.some(({ path }) => !protects(path))) throw new Error("Enclosing repository rows were not preserved");
    }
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
    const changedGitPath = gitPaths.find(proof => !matchesAdmittedPath(proof.path, proof.obligation, byPath.get(windowsPathKey(proof.path))));
    if (changedGitPath !== undefined) throw gitDiscoveryParentRefused(changedGitPath.path);
    if ([...allowed, ...grants.denied].some(path => !witnessed.has(windowsPathKey(path)))
      || rankedPaths.some(proof => !matchesAdmittedPath(proof.path, proof.obligation, byPath.get(windowsPathKey(proof.path))))) {
      throw new Error("Container filesystem grant changed before spawn");
    }
    record.complete(paths, facts);
    assertWriteGrantsOutsideConfinementState(grants.readwrite, statePaths, undefined, home);
    const { cwd, cwdIdentity } = workingDirectory();
    return { record, observation: {
      cwd,
      cwdIdentity,
      home,
      grants,
      grantIdentity: mxcRankedGrantIdentity(grants),
      grantFacts: policyPathFacts(facts),
      gitDiscovery,
      gitCeiling,
    } };
  };
  const first = withLocalityDecision(() => build(ask()));
  const { observation } = first;
  const expected = JSON.stringify(observation);
  let { record } = first;
  const difference = (asked: ReturnType<typeof ask>): string | undefined => {
    if (asked.home !== observation.home) return "home";
    const differs = record.difference(mxcPolicyQuestion(asked.model));
    if (differs !== undefined) return differs;
    assertWriteGrantsOutsideConfinementState(observation.grants.readwrite, asked.statePaths, undefined, asked.home);
    const { cwd, cwdIdentity } = workingDirectory();
    return cwd === observation.cwd && JSON.stringify(cwdIdentity) === JSON.stringify(observation.cwdIdentity) ? undefined : "working directory";
  };
  const seal: TargetSeal = {
    verify: () => withLocalityDecision(() => {
      let reason: string | undefined;
      try {
        const asked = ask();
        reason = difference(asked);
        if (reason !== undefined) {
          const again = build(asked);
          if (JSON.stringify(again.observation) !== expected) throw new TargetIdentityChangedError();
          record = again.record;
        }
      } catch (error) {
        releaseChecks.refused += 1;
        log.warn({ check: "refused", reason, ...releaseChecks }, "container policy check");
        throw error;
      }
      const check = reason === undefined ? "held" : "rebuilt";
      releaseChecks[check] += 1;
      log.info({ check, reason, ...releaseChecks }, "container policy check");
    }),
  };
  return { observation, seal, assertGitPathsCurrent, closedFiles: input.closedFiles };
}

/**
 * As `observeMxcShellFilesystem`, but a failure names the saved rules whose files cannot be closed, if it is theirs.
 * One that lies in none of the command's folders needs no row and is left out.
 */
function observeWithClosedFiles(...[input, ...rest]: Parameters<typeof observeMxcShellFilesystem>): ReturnType<typeof observeMxcShellFilesystem> {
  const { closedFiles } = input;
  return withWindowsRuntimePathFacts(() => {
    try { return observeMxcShellFilesystem(input, ...rest); }
    catch (error) {
      if (closedFiles === undefined) throw error;
      const unheld = new Set(closedFiles.rows.flatMap((row, index) => {
        if (closedFiles.closed[index]?.rule === undefined) return [];
        try {
          requireEnforceable(admitMxcFilesystem(buildPolicyModel({ floors: [row], userGrants: [], extensionManifests: [], launchGrants: [] })));
          return [];
        } catch { return [index]; }
      }));
      if (unheld.size === 0) throw error;
      const stopping = closedFiles.closed.flatMap(({ rule, outside }, index) => rule !== undefined && outside !== true && unheld.has(index) ? [rule] : []);
      if (stopping.length > 0) throw WindowsClosedFilesRefusal.ofRules(stopping, error);
      const taken = (_: unknown, index: number): boolean => !unheld.has(index);
      return observeMxcShellFilesystem({ ...input, closedFiles: { ...closedFiles, rows: closedFiles.rows.filter(taken), closed: closedFiles.closed.filter(taken) } }, ...rest);
    }
  });
}

/**
 * What the person closed, and the secret files of a project with nobody there, looked up for one launch and taken out of its folders.
 * A parser launch runs no command code and gets nothing.
 */
export async function withClosedFiles<T extends Omit<MxcShellFilesystemInput, "closedFiles">>(
  asked: T, { savedFileDenies, secretsClosedIn }: Pick<PrepareMxcShellLaunchInput, "savedFileDenies" | "secretsClosedIn">, signal: AbortSignal, round?: LookUpRound,
): Promise<T & Pick<MxcShellFilesystemInput, "closedFiles">> {
  const denies = isolatedFileDenies(savedFileDenies), { filesystem, sandboxHome, enclosingRepository } = asked;
  if (asked.rowScope !== undefined || denies.length === 0 && secretsClosedIn === undefined) return { ...asked, closedFiles: undefined };
  const closedFiles = await closeWindowsFiles({
    denies, secretsClosedIn, own: sandboxHome === undefined ? [] : [sandboxHome],
    allowRead: filesystem.allowRead, allowWrite: filesystem.allowWrite, floorPierces: filesystem.floorPierces ?? [],
    // The repository around the project is granted apart from the lists.
    ...(enclosingRepository === undefined ? {} : { around: { reads: [enclosingRepository.root], writes: enclosingRepository.rows.writableRoots } }), signal,
    ...(round === undefined ? {} : { round }),
  });
  const { allowRead, allowWrite, floorPierces, foundBeyondLimit } = closedFiles;
  if (foundBeyondLimit !== undefined) log.warn({ found: foundBeyondLimit, limit: MAX_WINDOWS_CLOSED_FILES }, "saved patterns are held in part");
  return { ...asked, closedFiles, filesystem: { ...filesystem, allowRead, allowWrite, floorPierces } };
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
  if (input.privateRead !== undefined) {
    claimPrivateRead(input.privateRead);
    if (input.preparedReadPolicy !== undefined) throw new Error("Private folder cannot be granted to this command");
  }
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
  const held = unattendedShellProfileOf(currentAveHomeBoundarySnapshot()?.sessionId) !== undefined;
  // The first policy below already holds a repository that was handed over, so it is refused here and not only left out later.
  if (held && input.enclosingRepository !== undefined) throw new Error("A shell held to its folder cannot take the repository around it");
  if (preparedReadPolicy !== undefined) {
    if (input.protectedReadScan === undefined || preparedReadPolicy.observation.home !== input.sandboxHome
        || preparedReadPolicy.observation.cwd !== resolvePathForPolicy(input.cwd)
        || JSON.stringify(preparedReadPolicy.observation.gitDiscovery) !== JSON.stringify(input.gitDiscovery)) {
      throw new Error("Contained read policy no longer matches the launch");
    }
    withWindowsRuntimePathFacts(() => preparedReadPolicy.seal.verify());
  }
  // A parser launch runs no command code.
  if (input.rowScope === undefined) lifecycle.defer(holdGitFolders(input.filesystem.allowWrite));
  // An added folder that overlaps the repository keeps what it opens by itself; the repository is left out, also when the caller found it.
  const { enclosingRepository: handedOver, ...withoutRepository } = input;
  const overlapped = handedOver !== undefined && input.gitDiscovery !== undefined && input.protectedReadScan === undefined
    && !enclosingRepositoryFitsWrites(handedOver, input.gitDiscovery.project, input.filesystem.allowWrite);
  // One look at each folder for this start, with the repository around the project or without.
  const looked = newLookUpRound();
  const baseline = preparedReadPolicy
    ?? observeWithClosedFiles(await withClosedFiles(overlapped ? withoutRepository : input, input, lifecycle.signal, looked), assertRuntimeRoot, issuedHome);
  // The scan of a protected read covers exactly its prepared policy, so nothing may widen that policy here.
  const accepted = input.gitDiscovery === undefined || input.rowScope !== undefined || input.protectedReadScan !== undefined || held ? undefined
    : input.enclosingRepository ?? await discoverEnclosingRepository(input.gitDiscovery.project, input.cwd, lifecycle.signal);
  assertAdmission();
  markTiming?.("sandbox-prep");
  // A parser connects to nothing. Where its container is known to start without a proxy entry, it gets none.
  const listener = input.rowScope !== undefined && parserStartsWithoutProxy(launcherIdentity) ? undefined : await egress.openProxy();
  markTiming?.("egress-prep");
  const systemRoot = windowsSystemRoot();
  const requestFor = (policy: typeof baseline, enclosing?: EnclosingRepositoryGrant) => {
    const { grants, gitDiscovery, gitCeiling } = policy.observation;
    const baseEnv = containerShellEnvironment(input.env);
    const env = enclosing === undefined ? baseEnv : enclosingRepositoryEnvironment(baseEnv, enclosing);
    if (!Object.keys(env).some((key) => key.toUpperCase() === "SYSTEMROOT")) env["SYSTEMROOT"] = systemRoot;
    return buildMxcShellRequest({
      commandLine: input.commandLine,
      cwd: winPath.normalize(input.cwd),
      grants, env,
      ...(gitDiscovery === undefined || winPath.dirname(gitDiscovery.project) === gitDiscovery.project
        ? {} : { gitDiscovery: { ceiling: gitCeiling } }),
      proxyUrl: listener?.url,
      timeoutMs: input.timeoutMs + MXC_TIMEOUT_MARGIN_MS,
    });
  };
  let selected = baseline;
  let enclosed = false;
  let request = requestFor(baseline);
  const holds: NonNullable<Awaited<ReturnType<typeof holdWindowsDirectory>>>[] = [];
  if (accepted !== undefined && input.gitDiscovery !== undefined && hostSupportsVacantGitRows()
    && enclosingRepositoryFitsWrites(accepted, input.gitDiscovery.project, input.filesystem.allowWrite)) {
    try {
      // A repository that was handed over is in the first policy already: that policy is checked below, not built again.
      const candidate = handedOver !== undefined && !overlapped ? baseline
        : observeWithClosedFiles(await withClosedFiles({ ...input, enclosingRepository: accepted }, input, lifecycle.signal, looked), assertRuntimeRoot, issuedHome);
      const candidateRequest = requestFor(candidate, accepted);
      if (selectMxcEnclosingRequest(request, candidateRequest) === candidateRequest) {
        // Each hold pins every named ancestor, including the linked carrier and common directory.
        const directories = new Set([accepted.gitdir, accepted.common]);
        for (const directory of directories) {
          const hold = await holdWindowsDirectory(directory, false, lifecycle.signal);
          if (hold === undefined) throw new Error("Enclosing repository directory hold failed");
          holds.push(hold);
        }
        withWindowsRuntimePathFacts(() => {
          accepted.verify();
          candidate.seal.verify();
        });
        if (holds.some(hold => !hold.isHeld())) throw new Error("Enclosing repository directory hold was lost");
        selected = candidate;
        enclosed = true;
        request = candidateRequest;
      }
    } catch {
      await Promise.all(holds.splice(0).map(hold => hold.release()));
    }
  }
  if (enclosed && accepted !== undefined) {
    lifecycle.defer(holdSandboxGitWrites([accepted.root, ...accepted.rows.writableRoots]));
    for (const hold of holds) {
      const stop = hold.onLoss(() => {
        input.onEnclosingHoldLoss?.();
        lifecycle.revoke();
      });
      lifecycle.defer(async () => { stop(); await hold.release(); });
    }
  }
  const { observation: { grants }, seal, assertGitPathsCurrent } = selected;
  const assertDispatch = (sealed: boolean): void => withWindowsRuntimePathFacts(() => withLocalityDecision(() => {
    assertAdmission();
    if (sealed) seal.verify();
    if (holds.some(hold => !hold.isHeld())) throw new Error("Enclosing repository directory hold was lost");
    input.assertCommand?.();
    if (getHostWxcExecIdentity() !== launcherIdentity) throw new Error("Contained shell launcher changed before spawn");
  }));
  assertDispatch(false);
  input.markParserTiming?.("dispatch-verified");
  const transport = await openMxcRequestTransport(request, wxcExec, {
    root: runtimeRoot, signal: lifecycle.signal,
    held: input.directoryHeld === true,
    assertBeforeSetup: assertRuntimeRoot,
    assertStillValid: () => withLocalityDecision(() => {
      assertDispatch(false);
      if (egress.active) input.assertDelivery?.();
    }),
    assertBeforeRelease: () => withLocalityDecision(() => {
      if (input.protectedReadScan === undefined) withWindowsRuntimePathFacts(() => seal.verify());
      else assertDispatch(true);
    }),
  });
  lifecycle.defer(() => transport.release());
  assertAdmission();
  // The pipe checks the seal before each policy write. An inline policy leaves with the spawn, so activation is its last check.
  const piped = transport.args[0] === "--config";
  markTiming?.(piped ? "policy-pipe-ready" : "inline-policy-ready");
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
    closedFiles: selected.closedFiles?.closed ?? [],
    proxyPort: listener?.port ?? 0,
    get watchedNotice() { return watchedNotice; },
    activate: (assertSpawnDirectory) => {
      const assertStillValid = (): void => {
        assertDispatch(!piped);
        assertSpawnDirectory?.();
      };
      withWindowsRuntimePathFacts(() => withLocalityDecision(() => {
        if (claim === undefined) { assertStillValid(); return; }
        assertGitPathsCurrent();
        claim.start(assertStillValid);
      }));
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
