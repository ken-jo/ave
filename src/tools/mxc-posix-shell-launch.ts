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
import { UnheldWriteRootError } from "../permissions/macos-sandbox-wrap.js";
import { buildSeatbeltShellRequest } from "../permissions/mxc-macos.js";
import { buildBubblewrapShellRequest, linuxContainerPolicyModel, projectLinuxSavedSessionDenies } from "../permissions/mxc-linux.js";
import { ContainerPlaceholderChangedError, holdMxcLinuxPlaceholders, takeMxcLinuxPlaceholderRecoveryNotice } from "../permissions/mxc-linux-placeholders.js";
import { atOrUnder, gitExclusions, posixPathFoldsCase, posixPolicyLookups, rankPosixContainerRows } from "../permissions/mxc-posix.js";
import { requireLinuxShellLaunchReadiness } from "../permissions/mxc-linux-launch-readiness.js";
import { mxcRuntimeRootsArea, requireMxcContainerStartRoot } from "../permissions/mxc-runtime-root.js";
import { MxcCwdChangedError, stageMxcShellRequest, startMxcShellSupervisor, writeMxcShellRequest, type MxcShellRunAuthorizer } from "../permissions/mxc-shell-supervisor-client.js";
import { captureShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "../permissions/shell-working-directory-identity.js";
import { policyFloorRow } from "../permissions/policy-model.js";
import { detectMxcShellCapability } from "../permissions/sandbox-capability.js";
import { prepareSandboxBareRepositoryCleanup } from "../permissions/sandbox-bare-repository-cleanup.js";
import { buildMandatorySandboxWritePolicy, buildSeatbeltSandboxWritePolicy, restrictSandboxGitControlSnapshot } from "../permissions/sandbox-write-policy.js";
import { startMxcLinuxShell } from "../sandbox/linux-container-shell.js";
import { errorMessage } from "../shared/error-message.js";
import { holdSandboxGitWrites } from "../shared/host-git.js";
import { withSharedLookups } from "../shared/local-path-io.js";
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
  const mandatory = await runWithSandboxWritePreflight(lifecycle.signal, () => {
    const allowWrite = input.allowWrite.filter(admittedPath);
    if (!linux) return { ...withSharedLookups(() => buildSeatbeltSandboxWritePolicy(allowWrite, undefined, routingPaths)), gitControlSnapshot: undefined };
    const policy = buildMandatorySandboxWritePolicy(allowWrite, undefined, routingPaths,
      routingPaths.filter(path => path.startsWith("/") && !/[*?[\]]/u.test(path)));
    return {
      ...policy,
      literalRows: policy.denyWrite.map(entry => policyFloorRow(typeof entry === "string" ? entry : entry.path, "ro", "protected-name", true)),
      patternRows: [],
    };
  });
  const userDenyRead = getUserReadDenies();
  const protectedFloor = getProtectedReadDenyFloor().filter(path => !userDenyRead.includes(path));
  const lookups = posixPolicyLookups(hostHome, false);
  const allowRead = ["/", ...input.allowRead.filter(admittedPath)];
  const denyRead = [...input.denyRead, runtimeArea];
  const reads = linux ? await projectLinuxSavedSessionDenies({
    denyRead, userDenyRead, lookups, grants: [...allowRead, ...mandatory.allowWrite, ...input.floorPierces], signal: lifecycle.signal,
  }) : { denyRead, userDenyRead, rows: [] };
  // Linux rows come from the one Linux container builder, shared with extension holders; macOS keeps its own.
  let allowWrite: readonly string[] = mandatory.allowWrite;
  let narrowedWriteRoots: readonly { readonly root: string; readonly reason: string; readonly link?: string }[] = mandatory.narrowedWriteRoots;
  const seatbeltModel = (enclosing?: EnclosingRepositoryGrant) => shellPolicyModel({
    allowRead: enclosing === undefined ? allowRead : [...allowRead, enclosing.root],
    allowWrite: enclosing === undefined ? allowWrite : [...allowWrite, ...enclosing.rows.writableRoots],
    denyRead: reads.denyRead, userDenyRead: reads.userDenyRead, protectedFloor, denyWrite: [],
    floorPierces: input.floorPierces,
  }, [...reads.rows, ...mandatory.literalRows, ...mandatory.patternRows,
    ...[...sensitive, ...(enclosing === undefined ? [] : getUserWriteDenies())].map(entry =>
    policyFloorRow(typeof entry === "string" ? entry : entry.path, "ro", "protected-name", typeof entry !== "string"))], true);
  const linuxModel = programs === undefined ? undefined : linuxContainerPolicyModel({
    allowRead: input.allowRead.filter(admittedPath), allowWrite: mandatory.allowWrite,
    denyRead: reads.denyRead, userDenyRead: reads.userDenyRead, floorPierces: input.floorPierces,
    derivedRows: [...reads.rows, ...mandatory.literalRows, ...mandatory.patternRows], closedGitContainers: mandatory.closedGitContainers,
    programs, runtimeRoot,
  });
  const roots = [hostHome, input.cwd, ...mandatory.allowWrite];
  const foldsCase = !linux && roots.every(path => posixPathFoldsCase(lookups.canonical(path)));

  // Only what is still absent, lies in a write root and is under no write deny of the user's.
  const userWriteDenied = userReadDenyCovering(getUserWriteDenies());
  const newRepositories = (input.newRepositories ?? []).filter(path => {
    if (basename(path) !== ".git" || userWriteDenied(path) !== undefined
      || !allowWrite.some(root => atOrUnder(path, lookups.canonical(root), foldsCase))) return false;
    try { lstatSync(path); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  });
  const listener = await egress.openProxy();

  assertAdmission();
  const env = containerShellEnvironment(input.env);
  const held = linuxModel === undefined ? undefined : await holdMxcLinuxPlaceholders(lookups,
    (current) => rankPosixContainerRows(linuxModel, "bubblewrap", current));
  if (held !== undefined) lifecycle.defer(() => held.release());
  let enclosing: EnclosingRepositoryGrant | undefined;
  const onRefused = input._onEnclosingRepositoryRefusedForTest;
  const unattended = !linux && unattendedShellProfileOf(currentAveHomeBoundarySnapshot()?.sessionId);
  if (unattended) onRefused?.("Unattended shell");
  const candidate = linux || unattended ? undefined
    : input.enclosingRepository ?? await discoverEnclosingRepository(input.project, input.cwd, lifecycle.signal, onRefused);
  const seatbeltRequest = (overlay?: EnclosingRepositoryGrant) => ({
    ...buildSeatbeltShellRequest({ ...input, env: overlay === undefined ? env : enclosingRepositoryEnvironment(env, overlay),
      model: seatbeltModel(overlay), lookups: { ...lookups, foldsCase }, proxyUrl: listener.url,
      allowLocalPorts: seatbeltLocalPortsEnabled(), routingPins: mandatory.routingPins, closedGitContainers: mandatory.closedGitContainers, enclosingRepository: overlay, newRepositories }),
    environment: undefined,
  });
  // A write root the profile cannot hold loses its write grant, and the command result names it. Its deny rows stay.
  const seatbeltBaseline = (): ReturnType<typeof seatbeltRequest> => {
    try { return seatbeltRequest(); }
    catch (error) {
      if (!(error instanceof UnheldWriteRootError)) throw error;
      const withheld = allowWrite.filter(root => error.roots.some(unheld => atOrUnder(unheld, lookups.canonical(root), foldsCase)));
      if (withheld.length === 0) throw error;
      allowWrite = allowWrite.filter(root => !withheld.includes(root));
      narrowedWriteRoots = [...narrowedWriteRoots, ...withheld.map(root => ({ root, reason: error.reason }))];
      return seatbeltBaseline();
    }
  };
  let projected: ReturnType<typeof seatbeltRequest> | undefined;
  if (candidate !== undefined) {
    if (input.project === undefined) onRefused?.("No project directory");
    else if (!seatbeltSupportsEnclosingMetadata(candidate)) onRefused?.("macOS requires Git metadata inside the enclosing worktree");
    else if (!enclosingRepositoryFitsWrites(candidate, lookups.canonical(input.project), input.allowWrite.map(path => lookups.canonical(path)))) {
      onRefused?.("Enclosing repository overlaps the existing writes outside the project");
    } else if (!candidate.movementPins.every(admittedPath)) onRefused?.("Repository movement pin overlaps a protected path");
    else {
      try {
        candidate.verify();
        projected = seatbeltRequest(candidate);
        enclosing = candidate;
      } catch (error) {
        // The baseline applies if the full overlay cannot be represented.
        onRefused?.(errorMessage(error));
      }
    }
  }
  const { request, grants, environment } = programs !== undefined && held !== undefined
    ? { grants: held.grants, ...buildBubblewrapShellRequest({
      ...input, env, grants: held.grants, lookups, helper: programs.helper, proxyUrl: listener.url,
    }) }
    : projected ?? seatbeltBaseline();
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
  const writeRoots = mandatory.allowWrite.filter(path => grants.readwrite.includes(lookups.canonical(path)));
  const cleanupGit = mandatory.gitControlSnapshot === undefined ? undefined : await (async (snapshot) => {
    const excluded = gitExclusions(grants);
    return await prepareSandboxBareRepositoryCleanup(writeRoots, basename(staging), restrictSandboxGitControlSnapshot(snapshot, writeRoots,
      (path, includesChildren) => excluded(path, includesChildren) || newRepositories.some(control => atOrUnder(path, control, foldsCase))));
  })(mandatory.gitControlSnapshot);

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
      // A failed admission throws out of the final check, which withholds the grant.
      const launch = startMxcShellSupervisor(shellStart, input.timeoutMs, lifecycle.signal, revoke, label, undefined,
        async (grant) => {
          if (input.backgroundable) {
            const pid = launch.child.pid;
            if (pid === undefined) return false;
            await recordMxcBackgroundShell(staging, pid, hostExecutable(), input.backgroundHandle, lifecycle.signal);
            marked = true;
          }
          return authorize(() => {
            assertAdmission();
            enclosing?.verify();
            return grant();
          });
        }, () => { requestHandedOff = true; });
      const completion = launch.completion.then((exit) => {
        verifiedExit = !exit.cleanupUnverified;
        return exit;
      });
      lifecycle.jobStarted(completion);
      return { ...launch, completion };
    },
  };
}
