import { hostExecutable } from "../main/host-resources.js";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { t } from "../i18n/index.js";
import { isAppShutdownStarted } from "../main/app-state.js";
import {
  aveHomeReadBoundaryCovering, getDefaultSensitiveWriteDenyEntries, getProtectedReadDenyFloor,
  getUserReadDenies, getUserWriteDenies, protectedReadDenyMatcher, runWithSandboxWritePreflight, userReadDenyCovering,
} from "../permissions/os-sandbox.js";
import { discoverEnclosingRepository, enclosingRepositoryEnvironment, enclosingRepositoryFitsWrites, seatbeltSupportsEnclosingMetadata, type EnclosingRepositoryGrant } from "../permissions/enclosing-repository-discovery.js";
import { currentAveHomeBoundarySnapshot } from "../permissions/ave-home-boundary-snapshot.js";
import { unattendedShellProfileOf } from "../permissions/unattended-lane-registry.js";
import { seatbeltLocalPortsEnabled } from "../permissions/seatbelt-local-ports.js";
import { linkedWorktreeGitWrites, type LinkedWorktreeGitWrites } from "../permissions/linked-worktree-gitdir.js";
import { UnheldWriteRootError } from "../permissions/macos-sandbox-wrap.js";
import { buildSeatbeltShellRequest } from "../permissions/mxc-macos.js";
import { buildBubblewrapShellRequest, linuxContainerPolicyModel, projectLinuxSavedSessionDenies } from "../permissions/mxc-linux.js";
import { ContainerPlaceholderChangedError, holdMxcLinuxPlaceholders, takeMxcLinuxPlaceholderRecoveryNotice } from "../permissions/mxc-linux-placeholders.js";
import { atOrUnder, gitExclusions, posixPathFoldsCase, posixPolicyLookups, rankPosixContainerRows, type PosixPolicyLookups } from "../permissions/mxc-posix.js";
import { requireLinuxShellLaunchReadiness } from "../permissions/mxc-linux-launch-readiness.js";
import { mxcRuntimeRootsArea, requireMxcContainerStartRoot } from "../permissions/mxc-runtime-root.js";
import { MxcCwdChangedError, stageMxcShellRequest, startMxcShellSupervisor, writeMxcShellRequest, type MxcShellRunAuthorizer } from "../permissions/mxc-shell-supervisor-client.js";
import { captureShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "../permissions/shell-working-directory-identity.js";
import { canonicalizePathForMatch } from "../permissions/sensitive-paths.js";
import { policyFloorRow } from "../permissions/policy-model.js";
import { detectMxcShellCapability } from "../permissions/sandbox-capability.js";
import { prepareSandboxBareRepositoryCleanup } from "../permissions/sandbox-bare-repository-cleanup.js";
import { buildMandatorySandboxWritePolicy, buildSeatbeltSandboxWritePolicy, GIT_CONTROL_ENTRIES, gitEntryIdentity, restrictSandboxGitControlSnapshot } from "../permissions/sandbox-write-policy.js";
import { startMxcLinuxShell } from "../sandbox/linux-container-shell.js";
import { errorMessage } from "../shared/error-message.js";
import { expandLeadingTilde } from "../shared/home-tilde.js";
import { holdSandboxGitWrites } from "../shared/host-git.js";
import { withLiveLookups, withSharedLookups } from "../shared/local-path-io.js";
import { getPolicyHome } from "../shared/policy-home.js";
import type { BackgroundShellHandle } from "../shared/shell-tasks.js";
import type { ContainedShellLifecycle } from "./contained-shell-lifecycle.js";
import { containerShellEnvironment, shellPolicyModel, type PrepareMxcShellLaunchInput } from "./mxc-shell-launch.js";
import { openShellEgressAdmission } from "./shell-egress-admission.js";

interface PreparePosixShellInput extends Pick<PrepareMxcShellLaunchInput, "egressToken" | "commandLine" | "cwd" | "env" | "timeoutMs"> {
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
  readonly backgroundable?: boolean;
  readonly backgroundHandle?: BackgroundShellHandle;
}

function assertShellRuntimeRoot(expected: string): void {
  if (requireMxcContainerStartRoot() !== expected) throw new Error("Container runtime root changed before shell launch");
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

export async function prepareMxcPosixShellLaunch(input: PreparePosixShellInput, lifecycle: ContainedShellLifecycle) {
  const linux = process.platform === "linux";
  const linuxReadiness = linux ? requireLinuxShellLaunchReadiness() : undefined;
  const capability = linuxReadiness?.capability ?? detectMxcShellCapability();
  if (capability?.platform !== "darwin" && capability?.platform !== "linux") throw new Error("POSIX container shell route is unavailable");
  const runtimeRoot = linuxReadiness?.runtimeRoot ?? requireMxcContainerStartRoot();
  const programs = linuxReadiness?.programs;
  let requestHandedOff = false;
  let verifiedExit = false;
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
  const { assertAdmission } = egress;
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
  const containerReadRows = () => ({
    allowRead: ["/", ...input.allowRead.filter(admittedPath)], denyRead: [...input.denyRead, runtimeArea], userDenyRead: getUserReadDenies(),
    lookups: posixPolicyLookups(hostHome, false),
  });
  // A commit in a linked worktree writes in its main repository. A shell held to its folder gets nothing around it, and a user's deny in that repository keeps it closed.
  const linkedWrites = ((): LinkedWorktreeGitWrites | undefined => {
    if (unattendedShellProfileOf(currentAveHomeBoundarySnapshot()?.sessionId) !== undefined) return undefined;
    const denies = [...getUserWriteDenies(), ...getUserReadDenies()], denied = userReadDenyCovering(denies);
    const literals = denies.map(entry => canonicalizePathForMatch(typeof entry === "string" ? expandLeadingTilde(entry) : entry.path));
    return linkedWorktreeGitWrites(input.allowWrite, path => admittedPath(path) && denied(path) === undefined && !literals.some(deny => atOrUnder(deny, path, true)));
  })();
  const linkedControls = [...new Set((linkedWrites?.repositories ?? []).flatMap(({ gitdir, common }) => [
    ...[...GIT_CONTROL_ENTRIES, "modules", "ave.id"].map(name => join(gitdir, name)),
    ...GIT_CONTROL_ENTRIES.filter(name => name.startsWith("objects/")).map(name => join(common, name)),
  ]))];
  const linkedRows = (paths: readonly string[]) => paths.map(path => policyFloorRow(path, "ro", "protected-name", true));
  // Only what is still absent, lies in a write root and is under no write deny of the user's.
  const absentRepositories = (allowWrite: readonly string[], lookups: PosixPolicyLookups): string[] => {
    const userWriteDenied = userReadDenyCovering(getUserWriteDenies());
    return (input.newRepositories ?? []).filter(path => {
      if (basename(path) !== ".git" || userWriteDenied(path) !== undefined
        || !allowWrite.some(root => atOrUnder(path, lookups.canonical(root), lookups.foldsCase))) return false;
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
    const { allowRead, denyRead, userDenyRead, lookups } = containerReadRows();
    const reads = await projectLinuxSavedSessionDenies({
      denyRead, userDenyRead, lookups, grants: [...allowRead, ...mandatory.allowWrite, ...input.floorPierces], signal: lifecycle.signal,
    });
    const model = linuxContainerPolicyModel({
      allowRead: input.allowRead.filter(admittedPath), allowWrite: [...mandatory.allowWrite, ...linkedWrites?.paths ?? []],
      denyRead: reads.denyRead, userDenyRead: reads.userDenyRead, floorPierces: input.floorPierces,
      derivedRows: [...reads.rows, ...mandatory.literalRows, ...linkedRows(linkedControls.filter(path => gitEntryIdentity(path) !== undefined))], closedGitContainers: mandatory.closedGitContainers,
      programs: linuxPrograms, runtimeRoot,
    });
    const newRepositories = absentRepositories(mandatory.allowWrite, lookups);
    const listener = await egress.openProxy();
    assertAdmission();
    const env = containerShellEnvironment(input.env);
    const held = await holdMxcLinuxPlaceholders(lookups, (current) => rankPosixContainerRows(model, "bubblewrap", current));
    lifecycle.defer(() => held.release());
    return {
      lookups, listener, held, newRepositories, grants: held.grants, narrowedWriteRoots: mandatory.narrowedWriteRoots,
      writeRoots: [...mandatory.allowWrite, ...linkedWrites?.paths ?? []], enclosing: undefined, linked: linkedWrites,
      // The sweep removes the closed names that were absent before the command.
      gitControlSnapshot: mandatory.gitControlSnapshot && { ...mandatory.gitControlSnapshot,
        roots: new Map([...mandatory.gitControlSnapshot.roots, ...(linkedWrites?.paths ?? []).map(path => [path, gitEntryIdentity(path)] as const)]),
        absent: new Set([...mandatory.gitControlSnapshot.absent, ...linkedControls.filter(path => gitEntryIdentity(path) === undefined)]) },
      ...buildBubblewrapShellRequest({ ...input, env: withForegroundGitCleanUp(env), grants: held.grants, lookups, helper: linuxPrograms.helper, proxyUrl: listener.url }),
    };
  };
  const composeMac = async () => {
    const listener = await egress.openProxy();
    assertAdmission();
    const env = containerShellEnvironment(input.env);
    const onRefused = input._onEnclosingRepositoryRefusedForTest;
    const unattended = unattendedShellProfileOf(currentAveHomeBoundarySnapshot()?.sessionId);
    if (unattended) onRefused?.("Unattended shell");
    const candidate = unattended ? undefined
      : input.enclosingRepository ?? await discoverEnclosingRepository(input.project, input.cwd, lifecycle.signal, onRefused);
    // The write policy and the profile are one synchronous decision, so that they name the same few hundred paths from
    // one reading of each.
    return runWithSandboxWritePreflight(lifecycle.signal, () => withSharedLookups(() => {
      const mandatory = buildSeatbeltSandboxWritePolicy(input.allowWrite.filter(admittedPath), undefined, routingPaths);
      const { allowRead, denyRead, userDenyRead, lookups: spelled } = containerReadRows();
      const protectedFloor = getProtectedReadDenyFloor().filter(path => !userDenyRead.includes(path));
      let allowWrite: readonly string[] = mandatory.allowWrite;
      let narrowedWriteRoots: readonly { readonly root: string; readonly reason: string; readonly link?: string }[] = mandatory.narrowedWriteRoots;
      let linked = linkedWrites;
      const seatbeltModel = (enclosing?: EnclosingRepositoryGrant) => shellPolicyModel({
        allowRead: enclosing === undefined ? allowRead : [...allowRead, enclosing.root],
        allowWrite: [...allowWrite, ...linked?.paths ?? [], ...enclosing?.rows.writableRoots ?? []],
        denyRead, userDenyRead, protectedFloor, denyWrite: [], floorPierces: input.floorPierces,
      }, [...mandatory.literalRows, ...mandatory.patternRows, ...linkedRows(linked === undefined ? [] : linkedControls),
        ...[...sensitive, ...(enclosing === undefined ? [] : getUserWriteDenies())].map(entry =>
        policyFloorRow(typeof entry === "string" ? entry : entry.path, "ro", "protected-name", typeof entry !== "string"))], true);
      const lookups = { ...spelled, foldsCase: [hostHome, input.cwd, ...mandatory.allowWrite].every(path => posixPathFoldsCase(spelled.canonical(path))) };
      const newRepositories = absentRepositories(allowWrite, lookups);
      const seatbeltRequest = (overlay?: EnclosingRepositoryGrant) => buildSeatbeltShellRequest({
        ...input, env: withForegroundGitCleanUp(overlay === undefined ? env : enclosingRepositoryEnvironment(env, overlay)),
        model: seatbeltModel(overlay), lookups, proxyUrl: listener.url, allowLocalPorts: seatbeltLocalPortsEnabled(),
        routingPins: [...mandatory.routingPins, ...linked?.paths ?? []], closedGitContainers: mandatory.closedGitContainers, enclosingRepository: overlay, newRepositories,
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
        lookups, listener, held: undefined, newRepositories, grants, narrowedWriteRoots, writeRoots: mandatory.allowWrite,
        gitControlSnapshot: undefined, enclosing, linked, request, environment: undefined,
      };
    }));
  };
  const { lookups, listener, held, newRepositories, grants, narrowedWriteRoots, enclosing, linked, request, environment, ...composed } =
    programs === undefined ? await composeMac() : await composeLinux(programs);
  if (enclosing !== undefined) lifecycle.defer(holdSandboxGitWrites([enclosing.root, ...enclosing.rows.writableRoots]));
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
  const shellStart = cwdIdentity === undefined ? undefined : await stageMxcShellRequest(join(staging, "request.json"), request, cwdIdentity);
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

  return {
    carvedReadLimitedAt: grants.carvedReadLimitedAt,
    proxyPort: listener.port,
    narrowedWriteRoots,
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
      if (shellStart === undefined) throw new Error("macOS container shell request has no staged cwd identity");
      let recording: Promise<void> | undefined;
      // A failed admission throws out of the final check, which withholds the grant.
      const launch = startMxcShellSupervisor(shellStart, input.timeoutMs, lifecycle.signal, revoke, label, undefined,
        async (grant) => {
          if (input.backgroundable) {
            if (recording === undefined) return false;
            await recording;
            marked = true;
          }
          return authorize(() => {
            assertAdmission();
            enclosing?.verify();
            linked?.verify();
            return grant();
          });
        }, () => { requestHandedOff = true; });
      // The supervisor prepares the container while its owner marker is written; the grant waits for the marker. A stop
      // aborts the signal before staging is removed, and nothing is written after that.
      const pid = launch.child.pid;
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
    },
  };
}
