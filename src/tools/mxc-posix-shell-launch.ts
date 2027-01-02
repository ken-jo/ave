import { GIT_CONTROL_ENTRIES } from "../permissions/sensitive-paths.js";
import { foldersOfClosedFiles } from "../permissions/closed-file-folders.js";
import { closedSecretFiles, linuxSecretFileRows } from "../permissions/unattended-secret-files.js";
import { hostExecutable } from "../main/host-resources.js";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { t } from "../i18n/index.js";
import { isAppShutdownStarted } from "../main/app-state.js";
import {
  aveHomeReadBoundaryCovering, getDefaultSensitiveWriteDenyEntries, getProtectedReadDenyFloor,
  getUserReadDenies, protectedReadDenyMatcher, runWithSandboxWritePreflight,
} from "../permissions/os-sandbox.js";
import { discoverEnclosingRepository, enclosingRepositoryEnvironment, enclosingRepositoryFitsWrites, seatbeltSupportsEnclosingMetadata, type EnclosingRepositoryGrant } from "../permissions/enclosing-repository-discovery.js";
import { currentAveHomeBoundarySnapshot } from "../permissions/ave-home-boundary-snapshot.js";
import { unattendedShellProfileOf } from "../permissions/unattended-lane-registry.js";
import { seatbeltLocalPortsEnabled } from "../permissions/seatbelt-local-ports.js";
import { linkedWorktreeGitWrites, type LinkedWorktreeGitWrites } from "../permissions/linked-worktree-gitdir.js";
import { UnheldWriteRootError } from "../permissions/macos-sandbox-wrap.js";
import { buildSeatbeltShellRequest } from "../permissions/mxc-macos.js";
import { seatbeltHoldsFileDeny } from "../permissions/seatbelt-profile.js";
import { denyCovers, isolatedFileDenies, type SavedFileDenies } from "../permissions/rules/scoped-rule-matcher.js";
import { MAX_RULE_MOUNTS, closedPlacesRemain, heldLinuxFileDenies } from "../permissions/linux-saved-file-denies.js";
import { buildBubblewrapShellRequest, linuxContainerPolicyModel, projectLinuxSavedSessionDenies } from "../permissions/mxc-linux.js";
import { ContainerPlaceholderChangedError, holdMxcLinuxPlaceholders, takeMxcLinuxPlaceholderRecoveryNotice } from "../permissions/mxc-linux-placeholders.js";
import { atOrUnder, gitExclusions, posixPathFoldsCase, posixPolicyLookups, rankPosixContainerRows, type PosixPolicyLookups } from "../permissions/mxc-posix.js";
import { requireLinuxShellLaunchReadiness } from "../permissions/mxc-linux-launch-readiness.js";
import { mxcRuntimeRootsArea, requireMxcContainerStartRoot } from "../permissions/mxc-runtime-root.js";
import { MxcCwdChangedError, stageMxcShellRequest, startMxcShellSupervisor, writeMxcShellRequest, type MxcShellRunAuthorizer } from "../permissions/mxc-shell-supervisor-client.js";
import { captureShellWorkingDirectoryIdentity, sameShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "../permissions/shell-working-directory-identity.js";
import { policyFloorRow } from "../permissions/policy-model.js";
import { detectMxcShellCapability } from "../permissions/sandbox-capability.js";
import { prepareSandboxBareRepositoryCleanup } from "../permissions/sandbox-bare-repository-cleanup.js";
import { buildMandatorySandboxWritePolicy, buildSeatbeltSandboxWritePolicy, gitEntryIdentity, restrictSandboxGitControlSnapshot } from "../permissions/sandbox-write-policy.js";
import { startMxcLinuxShell } from "../sandbox/linux-container-shell.js";
import { errorMessage } from "../shared/error-message.js";
import type { MxcReleasedCommand } from "../permissions/mxc-extension-protocol.js";
import { createLogger } from "../lib/logger.js";
import { shellInterpreterStamp } from "../lib/shell-resolver.js";
import { holdSandboxGitWrites } from "../shared/host-git.js";
import { withLiveLookups, withSharedLookups } from "../shared/local-path-io.js";
import { getPolicyHome } from "../shared/policy-home.js";
import type { BackgroundShellHandle } from "../shared/shell-tasks.js";
import type { MxcFilesystemGrants } from "../permissions/mxc-windows.js";
import { claimPrivateRead, heldPrivateRead } from "../permissions/sandbox-home-registry.js";
import { type ContainedShellLifecycle, WaitingShellLostError } from "./contained-shell-lifecycle.js";
import { containerShellEnvironment, shellPolicyModel, type PrepareMxcShellLaunchInput } from "./mxc-shell-launch.js";
import { openShellEgressAdmission } from "./shell-egress-admission.js";
import type { WaitingProxy } from "./shell-egress-admission.js";

const waitingLog = createLogger("waiting-shell");

interface PreparePosixShellInput extends Pick<PrepareMxcShellLaunchInput, "privateRead" | "commandLine" | "cwd" | "env" | "timeoutMs"> {
  /** The limit up to the go; `timeoutMs` counts from there and may leave room for a person's answers. */
  readonly startTimeoutMs?: number;
  /** Absent only for a shell that waits for its command. */
  readonly egressToken?: string;
  /** A shell that waits inside its own rules. It runs this command if the rules worked out now are the same text. */
  readonly waiting?: WaitingPosixShell;
  /** The programs this command names, among `allowRead`. A waiting shell has no line for them; it serves only if its rules open each. */
  readonly programReads?: readonly string[];
  readonly project?: string;
  readonly enclosingRepository?: EnclosingRepositoryGrant;
  /** Control folders (`.git`) the permission check found absent, which this command may create. */
  readonly newRepositories?: readonly string[];
  readonly _onEnclosingRepositoryRefusedForTest?: (reason: string) => void;
  readonly allowRead: readonly string[];
  readonly allowWrite: readonly string[];
  readonly denyRead: readonly string[];
  readonly floorPierces: readonly string[];
  /** An identity already bound to this cwd, such as the approved directory of a permit; the staged one must equal it. */
  readonly cwdIdentity?: ShellWorkingDirectoryIdentity;
  /** The saved rules that close files for reading or changing, asked for this start. */
  /** What the person closed. Every start must say it, `undefined` for no rule. */
  readonly savedFileDenies: SavedFileDenies | undefined;
  /** The HOME Ave made for this run, its temp folder inside: no rule of the person is about it. */
  readonly ownHome?: string;
  /** The project of a command that runs with nobody there: no program reads a secret file. */
  readonly secretsClosedIn: string | undefined;
  readonly backgroundable?: boolean;
  readonly backgroundHandle?: BackgroundShellHandle;
}

function assertShellRuntimeRoot(expected: string): void {
  if (requireMxcContainerStartRoot() !== expected) throw new Error("Container runtime root changed before shell launch");
}

/** The whole folder can be read and nothing in it written: the nearest row is a read, and no other row begins below it. */
function readsOnly({ readonly, readwrite, denied }: Pick<MxcFilesystemGrants, "readonly" | "readwrite" | "denied">, folder: string, foldsCase: boolean): boolean {
  const nearest = (rows: readonly string[]) => Math.max(-1, ...rows.filter(row => atOrUnder(folder, row, foldsCase)).map(row => row.length));
  return nearest(readonly) > Math.max(nearest(readwrite), nearest(denied)) && ![...readwrite, ...denied].some(row => atOrUnder(row, folder, foldsCase));
}

/** Git detaches its own clean-up after a commit. The isolation ends it with the command, and the lock it leaves stops every later clean-up. */
function withForegroundGitCleanUp(env: Readonly<Record<string, string>>): Record<string, string> {
  const given = Number(env.GIT_CONFIG_COUNT ?? 0);
  // Git itself reports a count it cannot read.
  if (!Number.isSafeInteger(given) || given < 0) return { ...env };
  const settings = ["gc.autoDetach", "maintenance.autoDetach"].flatMap((key, index) =>
    [[`GIT_CONFIG_KEY_${given + index}`, key], [`GIT_CONFIG_VALUE_${given + index}`, "false"]]);
  return { ...env, ...Object.fromEntries(settings), GIT_CONFIG_COUNT: String(given + settings.length / 2) };
}

/** A macOS shell inside its rules, with its folder checked and no command yet. Its own lifecycle owns its address, staging and supervisor. */
export interface WaitingPosixShell {
  readonly proxy: WaitingProxy;
  /** Its request as text, without command and limit. */
  readonly rules: string;
  readonly cwdIdentity: ShellWorkingDirectoryIdentity;
  readonly lifecycle: ContainedShellLifecycle;
  /** The main repository's folders its rules open, as they were when it started. */
  readonly linked: LinkedWorktreeGitWrites | undefined;
  /** Ask its recorded processes to end again after an unverified stop. */
  retryStop(): Promise<boolean>;
  /** Hand it the command once `authorize` grants and `fits`, asked last, holds. `granted` says whether the go was sent; `lost` is a shell that failed before. */
  go(command: MxcReleasedCommand, authorize: (grant: (fits: () => boolean) => boolean) => Promise<boolean>, handle: BackgroundShellHandle | undefined): WaitingShellRun;
}
interface WaitingShellRun extends ReturnType<typeof startMxcShellSupervisor> {
  readonly granted: Promise<"sent" | "refused" | "lost">;
}

/** Where a program's path leads and which file lies there now. A link set elsewhere, or another file of the name, reads differently. */
function programStamp(path: string): { readonly target: string; readonly file: string } | undefined {
  try {
    const target = realpathSync.native(path);
    return { target, file: shellInterpreterStamp(target) };
  } catch {
    return undefined;
  }
}

/** A request without what belongs to one command: two equal texts are the same rules, folder, environment and address. */
function requestRules(request: { readonly process: object }): string {
  return JSON.stringify({ ...request, process: { ...request.process, commandLine: "", timeout: 0 } });
}

/** Start a shell through the same preparation as a command's, and return it once it waits for its go. */
export async function startWaitingPosixShell(
  input: Omit<PreparePosixShellInput, "egressToken" | "waiting" | "privateRead" | "commandLine" | "timeoutMs" | "backgroundable" | "backgroundHandle" | "newRepositories">,
  lifecycle: ContainedShellLifecycle,
): Promise<WaitingPosixShell> {
  const launch = await prepareMxcPosixShellLaunch({ ...input, commandLine: "", timeoutMs: 0, backgroundable: true }, lifecycle);
  const { waits } = launch;
  if (waits === undefined) throw new Error("This platform starts no waiting shell");
  let release!: (run: MxcShellRunAuthorizer) => void;
  const go = new Promise<MxcShellRunAuthorizer>((resolve) => { release = resolve; });
  let checked!: (waiting: boolean) => void;
  const waiting = new Promise<boolean>((resolve) => { checked = resolve; });
  const started = waits.start((grant) => {
    checked(true);
    return go.then((run) => run(grant));
  });
  const ended = started.completion.then(() => {}, () => {});
  void ended.then(() => checked(false));
  if (!await waiting || lifecycle.signal.aborted) throw new WaitingShellLostError();
  return {
    proxy: waits.proxy, rules: waits.rules, cwdIdentity: waits.cwdIdentity, linked: waits.linked, lifecycle, retryStop: launch.retryStop,
    go(command, authorize, handle) {
      const granted = new Promise<"sent" | "refused" | "lost">((resolve) => {
        void ended.then(() => resolve("lost"));
        release(async (grant) => {
          // Anything that fails before or at the go is this shell's loss; only the caller's own check refuses the command.
          let outcome: "sent" | "refused" | "lost" = "lost";
          try {
            if (handle !== undefined) await waits.recordHandle(handle);
            outcome = "refused";
            return await authorize((fits) => {
              outcome = "lost";
              if (!fits() || !grant(command)) return false;
              outcome = "sent";
              return true;
            });
          } finally {
            resolve(outcome);
          }
        });
      });
      return { ...started, granted };
    },
  };
}

export async function prepareMxcPosixShellLaunch(asked: PreparePosixShellInput, lifecycle: ContainedShellLifecycle) {
  if (asked.privateRead !== undefined) claimPrivateRead(asked.privateRead);
  const privateFolder = asked.privateRead === undefined ? undefined : heldPrivateRead(asked.privateRead).folder;
  const input = privateFolder === undefined ? asked
    : { ...asked, allowRead: [...asked.allowRead, privateFolder], floorPierces: [...asked.floorPierces, privateFolder] };
  const linux = process.platform === "linux";
  const linuxReadiness = linux ? requireLinuxShellLaunchReadiness() : undefined;
  const capability = linuxReadiness?.capability ?? detectMxcShellCapability();
  if (capability?.platform !== "darwin" && capability?.platform !== "linux") throw new Error("POSIX container shell route is unavailable");
  const runtimeRoot = linuxReadiness?.runtimeRoot ?? requireMxcContainerStartRoot();
  const programs = linuxReadiness?.programs;
  let requestHandedOff = false;
  let verifiedExit = false;
  const waits = input.egressToken === undefined;
  if (waits && linux) throw new Error("This platform starts no waiting shell");
  const egress = openShellEgressAdmission({
    token: input.egressToken, lifecycle,
    interceptReservedPorts: true,
    isRouteCurrent: () => detectMxcShellCapability() === capability,
    assertPlatform: linux ? undefined : () => { requireMxcContainerStartRoot(); },
    assertBeforeBind: linux ? () => assertShellRuntimeRoot(runtimeRoot) : undefined,
    proxyPortRetention: linux ? undefined : () => {
      if (!requestHandedOff) return undefined;
      return verifiedExit ? "quarantine" : "until-quit";
    },
  });
  const assertAdmission = (): void => {
    egress.assertAdmission();
    if (input.privateRead !== undefined) heldPrivateRead(input.privateRead);
  };
  assertAdmission();
  // The directory the grants are ranked for: staging, the supervisor and the workload each compare it again.
  // macOS only: the Linux route keeps its own launch checks.
  const cwdIdentity = linux ? undefined : input.cwdIdentity ?? captureShellWorkingDirectoryIdentity(input.cwd);
  if (!linux && cwdIdentity === undefined) throw new MxcCwdChangedError();
  const hostHome = getPolicyHome();
  // Every instance's root, not only this one's: on macOS each Ave process has its own beside the others.
  const runtimeArea = mxcRuntimeRootsArea(runtimeRoot);
  const inRuntime = protectedReadDenyMatcher([runtimeArea]);
  if (inRuntime(input.cwd) !== undefined) throw new Error("Container shell working directory is inside the sandbox runtime root");
  const admittedPath = (path: string) => inRuntime(path) === undefined && aveHomeReadBoundaryCovering(path) === undefined;
  const sensitive = withSharedLookups(getDefaultSensitiveWriteDenyEntries);
  const routingPaths = sensitive.map(entry => typeof entry === "string" ? entry : entry.path);
  const containerReadRows = (leftOut: readonly string[] = []) => ({
    allowRead: ["/", ...input.allowRead.filter(path => admittedPath(path) && !leftOut.includes(path))], denyRead: [...input.denyRead, runtimeArea], userDenyRead: getUserReadDenies(),
    lookups: posixPolicyLookups(hostHome, false),
  });
  const fileDenies = isolatedFileDenies(input.savedFileDenies);
  const own = input.ownHome === undefined ? [] : [input.ownHome];
  // A commit in a linked worktree writes in its main repository. A shell held to its folder gets nothing around it, and a saved rule that closes one of the folders keeps all closed. A rule inside them holds by itself.
  const linkedWrites = ((): LinkedWorktreeGitWrites | undefined => {
    if (unattendedShellProfileOf(currentAveHomeBoundarySnapshot()?.sessionId) !== undefined) return undefined;
    return linkedWorktreeGitWrites(input.allowWrite, path => admittedPath(path) && !fileDenies.some(deny => denyCovers(deny, path)));
  })();
  const linkedControls = [...new Set((linkedWrites?.repositories ?? []).flatMap(({ gitdir, common }) => [
    ...[...GIT_CONTROL_ENTRIES, "modules", "ave.id"].map(name => join(gitdir, name)),
    ...GIT_CONTROL_ENTRIES.filter(name => name.startsWith("objects/")).map(name => join(common, name)),
  ]))];
  const linkedRows = (paths: readonly string[]) => paths.map(path => policyFloorRow(path, "ro", "protected-name", true));
  // Only what is still absent and lies in a write root.
  const absentRepositories = (allowWrite: readonly string[], lookups: PosixPolicyLookups): string[] => {
    return (input.newRepositories ?? []).filter(path => {
      if (basename(path) !== ".git" || !allowWrite.some(root => atOrUnder(path, lookups.canonical(root), lookups.foldsCase))) return false;
      try { lstatSync(path); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
    });
  };
  // Linux rows come from the one Linux container builder, shared with extension holders; macOS keeps its own.
  const composeLinux = async (linuxPrograms: NonNullable<typeof programs>) => {
    const mandatory = await runWithSandboxWritePreflight(lifecycle.signal, () => {
      const policy = buildMandatorySandboxWritePolicy(input.allowWrite.filter(admittedPath), undefined, routingPaths,
        routingPaths.filter(path => path.startsWith("/") && !/[*?[\]]/u.test(path)));
      return {
        ...policy,
        literalRows: policy.denyWrite.map(entry => policyFloorRow(typeof entry === "string" ? entry : entry.path, "ro", "protected-name", true)),
      };
    });
    const { allowRead, denyRead, userDenyRead, lookups: spelled } = containerReadRows();
    const saved = await heldLinuxFileDenies({
      denies: fileDenies, own: [...own, linuxPrograms.launcher, linuxPrograms.helper], lookups: spelled, signal: lifecycle.signal,
      allowRead: input.allowRead.filter(admittedPath), allowWrite: [...mandatory.allowWrite, ...linkedWrites?.paths ?? []], floorPierces: input.floorPierces,
    });
    const secretWrites = saved.allowWrite.filter(path => !own.includes(path)).map(path => spelled.canonical(path));
    const secretFiles = input.secretsClosedIn === undefined ? undefined
      : await closedSecretFiles(spelled.canonical(input.secretsClosedIn), secretWrites, lifecycle.signal);
    const secrets = secretFiles && linuxSecretFileRows(secretFiles, secretWrites, MAX_RULE_MOUNTS - saved.mounts);
    const lookups = { ...spelled, savedRuleMounts: saved.mounts + (secrets?.mounts ?? 0) };
    const reads = await projectLinuxSavedSessionDenies({
      denyRead, userDenyRead, lookups, grants: [...allowRead, ...saved.allowWrite, ...saved.floorPierces], signal: lifecycle.signal,
    });
    const model = linuxContainerPolicyModel({
      allowRead: saved.allowRead, allowWrite: saved.allowWrite,
      denyRead: reads.denyRead, userDenyRead: reads.userDenyRead, floorPierces: saved.floorPierces,
      derivedRows: [...saved.rows, ...secrets?.rows ?? [], ...reads.rows, ...mandatory.literalRows, ...linkedRows(linkedControls.filter(path => gitEntryIdentity(path) !== undefined))], closedGitContainers: mandatory.closedGitContainers,
      programs: linuxPrograms, runtimeRoot,
    });
    const newRepositories = absentRepositories(saved.allowWrite, lookups);
    const listener = await egress.openProxy();
    assertAdmission();
    const env = containerShellEnvironment(input.env);
    const held = await holdMxcLinuxPlaceholders(lookups, (current) => rankPosixContainerRows(model, "bubblewrap", current));
    lifecycle.defer(() => held.release());
    return {
      lookups, listener, held, assertClosedPlaces: closedPlacesRemain([...saved.rows, ...secrets?.rows ?? []]), heldFolders: [saved.held, secretFiles?.held], newRepositories, grants: held.grants, narrowedWriteRoots: mandatory.narrowedWriteRoots,
      writeRoots: saved.allowWrite, enclosing: undefined, linked: linkedWrites, unheldRules: saved.unheld,
      // The sweep removes the closed names that were absent before the command.
      gitControlSnapshot: mandatory.gitControlSnapshot && { ...mandatory.gitControlSnapshot,
        roots: new Map([...mandatory.gitControlSnapshot.roots, ...(linkedWrites?.paths ?? []).map(path => [path, gitEntryIdentity(path)] as const)]),
        absent: new Set([...mandatory.gitControlSnapshot.absent, ...linkedControls.filter(path => gitEntryIdentity(path) === undefined)]) },
      ...buildBubblewrapShellRequest({ ...input, env: withForegroundGitCleanUp(env), grants: held.grants, lookups, helper: linuxPrograms.helper, proxyUrl: listener.url }),
    };
  };
  const composeMac = async (waiting?: WaitingPosixShell) => {
    const listener = waiting?.proxy ?? await egress.openProxy();
    assertAdmission();
    const env = containerShellEnvironment(input.env);
    const onRefused = input._onEnclosingRepositoryRefusedForTest;
    const unattended = unattendedShellProfileOf(currentAveHomeBoundarySnapshot()?.sessionId);
    if (unattended) onRefused?.("Unattended shell");
    const candidate = unattended ? undefined
      : input.enclosingRepository ?? await discoverEnclosingRepository(input.project, input.cwd, lifecycle.signal, onRefused);
    const asStored = posixPolicyLookups(hostHome, false);
    const locked = await foldersOfClosedFiles(fileDenies, [...input.allowWrite.filter(path => !own.includes(path)), ...linkedWrites?.paths ?? []]
      .map(path => asStored.canonical(path)), lifecycle.signal);
    const secrets = input.secretsClosedIn === undefined ? undefined
      : await closedSecretFiles(asStored.canonical(input.secretsClosedIn), input.allowWrite.filter(path => !own.includes(path)).map(path => asStored.canonical(path)), lifecycle.signal);
    // The write policy and the profile are one synchronous decision, so that they name the same few hundred paths from
    // one reading of each.
    return runWithSandboxWritePreflight(lifecycle.signal, () => withSharedLookups(() => {
      const mandatory = buildSeatbeltSandboxWritePolicy(input.allowWrite.filter(admittedPath), undefined, routingPaths);
      const { allowRead, denyRead, userDenyRead, lookups: spelled } = containerReadRows(waiting === undefined ? [] : programReads);
      const protectedFloor = getProtectedReadDenyFloor().filter(path => !userDenyRead.includes(path));
      let allowWrite: readonly string[] = mandatory.allowWrite;
      let narrowedWriteRoots: readonly { readonly root: string; readonly reason: string; readonly link?: string }[] = mandatory.narrowedWriteRoots;
      let linked = linkedWrites;
      const seatbeltModel = (enclosing?: EnclosingRepositoryGrant) => shellPolicyModel({
        allowRead: enclosing === undefined ? allowRead : [...allowRead, enclosing.root],
        allowWrite: [...allowWrite, ...linked?.paths ?? [], ...enclosing?.rows.writableRoots ?? []],
        denyRead, userDenyRead, protectedFloor, denyWrite: [], floorPierces: input.floorPierces,
      }, [...mandatory.literalRows, ...mandatory.patternRows, ...linkedRows(linked === undefined ? [] : linkedControls),
        ...sensitive.map(entry => policyFloorRow(typeof entry === "string" ? entry : entry.path, "ro", "protected-name", typeof entry !== "string"))], true);
      const lookups = { ...spelled, foldsCase: [hostHome, input.cwd, ...mandatory.allowWrite].every(path => posixPathFoldsCase(spelled.canonical(path))) };
      const newRepositories = absentRepositories(allowWrite, lookups);
      const heldRules = fileDenies.filter(seatbeltHoldsFileDeny);
      const seatbeltRequest = (overlay?: EnclosingRepositoryGrant) => buildSeatbeltShellRequest({
        ...input, env: withForegroundGitCleanUp(overlay === undefined ? env : enclosingRepositoryEnvironment(env, overlay)),
        model: seatbeltModel(overlay), lookups, proxyUrl: listener.url, allowLocalPorts: seatbeltLocalPortsEnabled(),
        routingPins: [...mandatory.routingPins, ...linked?.paths ?? []], closedGitContainers: mandatory.closedGitContainers, enclosingRepository: overlay, newRepositories,
        ...(heldRules.length === 0 ? {} : { fileDenies: { rules: heldRules, own, locked } }),
        ...(secrets === undefined ? {} : { closedSecrets: { files: secrets, own } }),
      });
      // A write root the profile cannot hold loses its write grant, and the command result names it. Its deny rows stay.
      const seatbeltBaseline = (): ReturnType<typeof seatbeltRequest> => {
        try { return seatbeltRequest(); }
        catch (error) {
          if (!(error instanceof UnheldWriteRootError)) throw error;
          if (linked !== undefined) { linked = undefined; return seatbeltBaseline(); }
          const withheld = allowWrite.filter(root => error.roots.some(unheld => atOrUnder(unheld, lookups.canonical(root), lookups.foldsCase)));
          if (withheld.length === 0) throw error;
          allowWrite = allowWrite.filter(root => !withheld.includes(root));
          narrowedWriteRoots = [...narrowedWriteRoots, ...withheld.map(root => ({ root, reason: error.reason }))];
          return seatbeltBaseline();
        }
      };
      let enclosing: EnclosingRepositoryGrant | undefined;
      let projected: ReturnType<typeof seatbeltRequest> | undefined;
      if (candidate !== undefined) {
        if (input.project === undefined) onRefused?.("No project directory");
        else if (!seatbeltSupportsEnclosingMetadata(candidate)) onRefused?.("macOS requires Git metadata inside the enclosing worktree");
        else if (!enclosingRepositoryFitsWrites(candidate, lookups.canonical(input.project), input.allowWrite.map(path => lookups.canonical(path)))) {
          onRefused?.("Enclosing repository overlaps the existing writes outside the project");
        } else if (!candidate.movementPins.every(admittedPath)) onRefused?.("Repository movement pin overlaps a protected path");
        else {
          try {
            withLiveLookups(() => candidate.verify());
            projected = seatbeltRequest(candidate);
            enclosing = candidate;
          } catch (error) {
            // The baseline applies if the full overlay cannot be represented.
            onRefused?.(errorMessage(error));
          }
        }
      }
      const { request, grants } = projected ?? seatbeltBaseline();
      return {
        lookups, listener, held: undefined, assertClosedPlaces: undefined, heldFolders: [locked, secrets?.held], newRepositories, grants, narrowedWriteRoots, writeRoots: mandatory.allowWrite,
        gitControlSnapshot: undefined, enclosing, linked, request, environment: undefined,
        unheldRules: fileDenies.filter(deny => !heldRules.includes(deny)).map(deny => deny.rule),
      };
    }));
  };
  // A folder carved out or withheld for want of rows can close a program that its own line would open.
  const programReads = linux || input.waiting === undefined ? [] : (input.programReads ?? []).filter(path => path !== privateFolder && input.allowRead.includes(path));
  const programStamps = programReads.map(programStamp);
  const opensPrograms = (grants: Pick<ReturnType<typeof buildSeatbeltShellRequest>["grants"], "readonly" | "readwrite" | "denied">, lookups: PosixPolicyLookups): boolean =>
    programStamps.every(stamp => {
      if (stamp === undefined) return false;
      const under = (root: string): boolean => atOrUnder(stamp.target, root, lookups.foldsCase);
      return [...grants.readonly, ...grants.readwrite].some(under) && !grants.denied.some(under);
    });
  const samePrograms = (): boolean => programReads.every((path, index) => {
    const before = programStamps[index];
    const now = programStamp(path);
    return before !== undefined && now?.target === before.target && now.file === before.file;
  });
  // The rules name the main repository's folders by path; the link and the folders themselves must be the ones the shell started with. At the
  // go its own start checks them once more.
  const sameLinked = (waiting: WaitingPosixShell): boolean => {
    try {
      withLiveLookups(() => waiting.linked?.verify());
      return true;
    } catch { return false; }
  };
  // The rules are worked out now, for this command. Only if they are the waiting shell's, to the letter, may it run it.
  let waiting = linux ? undefined : input.waiting;
  let composition = programs === undefined ? await composeMac(waiting) : await composeLinux(programs);
  if (waiting !== undefined) {
    const same = cwdIdentity !== undefined && sameShellWorkingDirectoryIdentity(cwdIdentity, waiting.cwdIdentity)
      && requestRules(composition.request) === waiting.rules && opensPrograms(composition.grants, composition.lookups) && sameLinked(waiting);
    try {
      if (!same) throw new WaitingShellLostError();
      await egress.adoptProxy(waiting.proxy);
    } catch (error) {
      // The command's own end is its own error; anything else about the waiting shell only costs the head start.
      assertAdmission();
      waitingLog.debug({ err: error, reason: same ? "lost" : "rules" }, "waiting shell not used");
      waiting.lifecycle.revoke();
      waiting = undefined;
      composition = await composeMac();
    }
  }
  const { lookups, listener, held, newRepositories, grants, narrowedWriteRoots, enclosing, linked, request, environment, assertClosedPlaces, heldFolders, ...composed } = composition;
  if (privateFolder !== undefined && !readsOnly(grants, lookups.canonical(privateFolder), lookups.foldsCase)) {
    throw new Error("Private folder cannot be granted to this command");
  }
  // A shell that only waits writes nothing: the host keeps its own Git writes until a command runs.
  if (enclosing !== undefined && !waits) lifecycle.defer(holdSandboxGitWrites([enclosing.root, ...enclosing.rows.writableRoots]));
  if (waiting !== undefined) {
    const used = waiting;
    lifecycle.onRevoke(() => used.lifecycle.revoke());
    lifecycle.defer(async () => {
      const failures = await used.lifecycle.dispose();
      if (failures.length > 0) throw new AggregateError(failures, "Waiting shell cleanup failed");
    });
    // Until the go is sent the command does not depend on this shell; from then on its end is the command's.
    const runInWaiting = (_label: string, authorize: MxcShellRunAuthorizer, _authorizeEnvironmentRelease: () => boolean) => {
      if (egress.active) throw new Error("Container shell launch already started");
      assertAdmission();
      enclosing?.verify();
      const run = used.go({ commandLine: input.commandLine, timeoutMs: input.timeoutMs }, (grant) => authorize(() => {
        assertAdmission();
        enclosing?.verify();
        return grant(() => {
          if (!samePrograms()) return false;
          // Its address refuses every connection up to this moment.
          egress.activate();
          return true;
        });
      }), input.backgroundHandle);
      lifecycle.jobStarted(run.completion);
      void run.granted.then((outcome) => { if (outcome === "sent") used.lifecycle.onRevoke(() => lifecycle.revoke()); });
      return run;
    };
    return {
      fromWaiting: true,
      carvedReadLimitedAt: grants.carvedReadLimitedAt,
      heldFolders,
      proxyPort: listener.port,
      narrowedWriteRoots,
      unheldRules: [...new Set(composed.unheldRules)],
      holdsHostGit: enclosing !== undefined,
      retryStop: used.retryStop,
      checkBackend: assertAdmission,
      spendsPermitAtGrant: true,
      waits: undefined,
      start: runInWaiting,
    };
  }
  const { finishMxcBackgroundShell, recordMxcBackgroundShell, retryMxcBackgroundShellStop } =
    await import("../permissions/mxc-background-shell-marker.js");
  assertAdmission();
  programs?.validate();
  if (linux) assertShellRuntimeRoot(runtimeRoot);
  const staging = await mkdtemp(join(runtimeRoot, "shell-"));
  let marked = false;
  lifecycle.defer(() => {
    if (!marked) return rm(staging, { recursive: true });
    if (verifiedExit) return finishMxcBackgroundShell(staging, isAppShutdownStarted());
  });
  // macOS stages the cwd identity its supervisor and workload compare again; Linux stages the request alone, as before.
  const stagedStart = cwdIdentity === undefined ? undefined : await stageMxcShellRequest(join(staging, "request.json"), request, cwdIdentity);
  const shellStart = stagedStart === undefined || !waits ? stagedStart : { ...stagedStart, awaitsCommand: true as const };
  const staged = shellStart ?? await writeMxcShellRequest(join(staging, "request.json"), request);
  // Linux only: the shell's environment, beside the request under the runtime root, handed over on a descriptor.
  const environmentPath = join(staging, "environment.sh");
  const stagedEnvironment = environment === undefined ? undefined : await (async () => {
    const bytes = Buffer.from(environment);
    await writeFile(environmentPath, bytes, { flag: "wx", mode: 0o600 });
    return { environmentPath, environmentSha256: createHash("sha256").update(bytes).digest("hex") };
  })();
  const writeRoots = composed.writeRoots.filter(path => grants.readwrite.includes(lookups.canonical(path)));
  const cleanupGit = composed.gitControlSnapshot === undefined ? undefined : await (async (snapshot) => {
    const excluded = gitExclusions(grants);
    return await prepareSandboxBareRepositoryCleanup(writeRoots, basename(staging), restrictSandboxGitControlSnapshot(snapshot, writeRoots,
      (path, includesChildren) => excluded(path, includesChildren) || newRepositories.some(control => atOrUnder(path, control, lookups.foldsCase))));
  })(composed.gitControlSnapshot);

  let supervisorPid: number | undefined;
  const startMac = (label: string, authorize: MxcShellRunAuthorizer) => {
    if (shellStart === undefined) throw new Error("macOS container shell request has no staged cwd identity");
    let recording: Promise<void> | undefined;
    // A failed admission throws out of the final check, which withholds the grant.
    const launch = startMxcShellSupervisor(shellStart, input.timeoutMs, lifecycle.signal, () => lifecycle.revoke(), label, undefined,
      async (grant) => {
        if (input.backgroundable) {
          if (recording === undefined) return false;
          await recording;
          marked = true;
        }
        return authorize((command) => {
          assertAdmission();
          enclosing?.verify();
          linked?.verify();
          return grant(command);
        });
      }, () => { requestHandedOff = true; }, input.startTimeoutMs);
    // The supervisor prepares the container while its owner marker is written; the grant waits for the marker. A stop
    // aborts the signal before staging is removed, and nothing is written after that.
    const pid = launch.child.pid;
    supervisorPid = pid;
    if (input.backgroundable && pid !== undefined) {
      recording = (async () => recordMxcBackgroundShell(staging, pid, hostExecutable(), input.backgroundHandle, lifecycle.signal))();
      recording.catch(() => {});
    }
    const completion = launch.completion.then((exit) => {
      verifiedExit = !exit.cleanupUnverified;
      return exit;
    });
    lifecycle.jobStarted(completion);
    return { ...launch, completion };
  };
  return {
    fromWaiting: false,
    /** Set for a shell that waits: what its command is compared with and handed. */
    waits: egress.waitingProxy === undefined || cwdIdentity === undefined ? undefined : {
      proxy: egress.waitingProxy, rules: requestRules(request), cwdIdentity, linked,
      start: (authorize: MxcShellRunAuthorizer) => {
        assertAdmission();
        enclosing?.verify();
        linked?.verify();
        return startMac("mxc-shell-waiting", authorize);
      },
      recordHandle: async (handle: BackgroundShellHandle) => {
        if (supervisorPid === undefined) throw new WaitingShellLostError();
        await recordMxcBackgroundShell(staging, supervisorPid, hostExecutable(), handle, lifecycle.signal);
      },
    },
    carvedReadLimitedAt: grants.carvedReadLimitedAt,
    heldFolders,
    proxyPort: listener.port,
    narrowedWriteRoots,
    /** Saved rules this start could not hold. */
    unheldRules: [...new Set(composed.unheldRules)],
    holdsHostGit: enclosing !== undefined || (cleanupGit !== undefined && writeRoots.length > 0),
    retryStop: () => marked && !verifiedExit ? retryMxcBackgroundShellStop(staging, isAppShutdownStarted()) : Promise.resolve(verifiedExit),
    checkBackend() {
      assertAdmission();
      if (linux) assertShellRuntimeRoot(runtimeRoot);
      programs?.validate();
    },
    /** macOS spends a host permit at the workload's grant (`authorize`); Linux has no grant, so its caller spends it before start. */
    spendsPermitAtGrant: !linux,
    /** macOS releases the workload by grant; Linux releases it by writing its staged environment. */
    start(label: string, authorize: MxcShellRunAuthorizer, authorizeEnvironmentRelease: () => boolean) {
      if (egress.active) throw new Error("Container shell launch already started");
      assertAdmission();
      enclosing?.verify();
      linked?.verify();
      egress.activate();
      const revoke = (): void => lifecycle.revoke();
      if (programs !== undefined && held !== undefined) {
        if (stagedEnvironment === undefined) throw new Error("Linux container shell has no staged environment");
        assertShellRuntimeRoot(runtimeRoot);
        programs.validate();
        held.validate();
        assertClosedPlaces?.();
        const releaseGit = cleanupGit === undefined ? undefined : holdSandboxGitWrites(writeRoots);
        let environmentReleaseFailure: { error: unknown } | undefined;
        const authorizeEnvironment = (pid: number): boolean => {
          try {
            if (input.backgroundable) {
              recordMxcBackgroundShell(staging, pid, programs.launcher, input.backgroundHandle);
              marked = true;
            }
            return authorizeEnvironmentRelease();
          } catch (error) {
            environmentReleaseFailure = { error };
            return false;
          }
        };
        let launch: ReturnType<typeof startMxcLinuxShell>;
        try {
          launch = startMxcLinuxShell(programs, { ...staged, ...stagedEnvironment },
            input.timeoutMs, lifecycle.signal, revoke, label, authorizeEnvironment);
        } catch (error) {
          releaseGit?.();
          throw error;
        }
        const pid = launch.child.pid;
        const launcherRecorded = pid === undefined ? Promise.resolve() : held.recordLauncher(pid).catch((error: unknown) => {
          revoke();
          return error;
        });
        const settled = launch.completion.then(exit => ({ exit }), (error: unknown) => ({ error }));
        const completion = Promise.all([settled, launcherRecorded]).then(async ([outcome, markerError]) => {
          // Quarantine runs after every launch: no exit status or stderr line can prove the command did not start.
          let cleanupNotice: string | undefined;
          // The folders this run held are proved again at exit: one the host replaced meanwhile is a named violation.
          let violation: string | undefined;
          try { held.validate(); } catch (error) {
            if (!(error instanceof ContainerPlaceholderChangedError)) throw error;
            violation = t("sandboxPolicy.linuxPlaceholderChanged", { path: error.path });
          }
          try { await held.release(); } finally {
            try { cleanupNotice = await cleanupGit?.(); } finally { releaseGit?.(); }
          }
          // A boot that set an unreadable placeholder journal aside tells the user once, with the next command.
          const recovered = takeMxcLinuxPlaceholderRecoveryNotice();
          if (recovered !== undefined || violation !== undefined) cleanupNotice = [violation, recovered, cleanupNotice].filter(Boolean).join("\n");
          if ("error" in outcome) throw outcome.error;
          verifiedExit = !outcome.exit.cleanupUnverified;
          if (environmentReleaseFailure === undefined && markerError !== undefined) throw markerError;
          // Keep the native exit receipt when the owner check refused the environment after spawn.
          const failure = environmentReleaseFailure === undefined || markerError === undefined ? environmentReleaseFailure
            : { error: new AggregateError([environmentReleaseFailure.error, markerError], "Linux shell launch failed") };
          return { ...outcome.exit, ...(cleanupNotice === undefined ? {} : { cleanupNotice }),
            ...(failure === undefined ? {} : { environmentReleaseFailure: failure }) };
        });
        lifecycle.jobStarted(completion);
        return { child: launch.child, completion, readiness: launch.readiness };
      }
      return startMac(label, authorize);
    },
  };
}
