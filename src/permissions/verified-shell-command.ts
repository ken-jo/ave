import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { aveHome } from "../shared/ave-home.js";
import { tryNativeRealpath } from "../shared/shell-filesystem-path.js";
import { isHostGitWorkspaceAvailable } from "../shared/host-git.js";
import { resolveHostGit, supportsVerifiedHostGit, WINDOWS_VERIFIED_BASH_INSTALLATIONS, WINDOWS_VERIFIED_GIT_INSTALLATIONS } from "../shared/host-git-executable.js";
import { runWorkspaceGitProbe } from "../shared/host-git-probe.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { resolveVerifiedExecutableAsync } from "../shared/verified-executable.js";
import { resolveTrustedPowerShellExecutable } from "../shared/powershell-executable.js";
import { isPowerShellStartupPinned } from "../shared/powershell-startup-policy.js";
import { isCurrentIssuedHostShellExecutionPlan } from "./host-shell-execution-plan-issuance.js";
import type { HostShellExecutionPlan } from "./host-shell-execution-plan.js";
import { literalShellWord, parseShellFloorCommand } from "./rules/shell-exfiltration.js";
import { literalStandalonePowerShellArgv, parsePowerShellCommand, type ParsedPowerShellCommand } from "./rules/powershell-exfiltration.js";
import type { ParsedShellCommand } from "./rules/shell-prefix-policy.js";
import { bindVerifiedArgvProof } from "./rules/verified-argv-authority.js";
import { gitReadOnlyEnvironment, gitReadOnlyGlobalArguments, gitVersionSupport, readOnlyGitArguments } from "./rules/git-readonly-argv.js";
import { inspectGitRepositoryAsync } from "./rules/git-repository-inspection-client.js";
import { provenWindowsInstallation, type ProvenWindowsInstallation } from "./rules/windows-installation-proof-client.js";
import { inspectGitStatusIndex } from "./rules/git-status-inputs.js";
import { localReadArguments, localUtilityCandidates, powerShellReadArguments, powerShellReadName, type VerifiedReadTarget } from "./rules/verified-local-read-argv.js";
import { inspectVerifiedReadInputs, type VerifyReadPaths } from "./rules/verified-read-inputs.js";
import { proveVerifiedLauncherArgv } from "./rules/verified-launcher-argv.js";
import { MAX_LITERAL_COMMAND_LENGTH } from "./rules/shell-prefix-values.js";
import { encodedPowerShellExecutionReason } from "./rules/powershell-encoded-command.js";
import { isOwnStageWorkspacePath } from "./stage-workspace-binding.js";
import { captureShellWorkingDirectoryIdentity, holdShellWorkingDirectory, matchesShellWorkingDirectoryIdentity, pinShellWorkingDirectory, type ShellWorkingDirectoryIdentity } from "./shell-working-directory-identity.js";
import type { VerifiedInputHold, VerifiedNativePlan } from "./rules/verified-native-plan.js";

export interface VerifiedShellIdentity { readonly command: string; readonly dialect: "bash" | "powershell"; readonly cwd: string }
declare const verifiedShellBrand: unique symbol;
export interface VerifiedShellCommand { readonly [verifiedShellBrand]: true }
interface VerifiedState {
  readonly identity: VerifiedShellIdentity;
  readonly parsed: ParsedShellCommand | ParsedPowerShellCommand;
  readonly plan: VerifiedNativePlan;
  readonly executionPlan?: HostShellExecutionPlan;
}
interface HostReadOptions {
  readonly canRead: VerifyReadPaths;
  readonly sessionId?: string | undefined;
  readonly approvedRoots?: readonly string[];
}

const issued = new WeakMap<VerifiedShellCommand, VerifiedState>();
const repositoryProbeResults = new WeakMap<VerifiedShellCommand, boolean>();
const gitVersions = new Map<string, Promise<boolean | undefined>>();
const REPOSITORY_RESULT_REFUSAL = "Read-only Git output discarded: repository metadata changed during execution.";
const VERIFIED_READ_REFUSAL = "Verified read refused: the inspected inputs changed.";
const OWNED_READ_ENVIRONMENT = Object.freeze({ PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" });
// Git Bash passes argv to the native git image unconverted, exactly as the grammar proved it.
const WINDOWS_OWNED_READ_ENVIRONMENT = Object.freeze({ ...OWNED_READ_ENVIRONMENT, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" });
const STATIC_READ_PROOF = Object.freeze({ kind: "static-complete", changesState: false } as const);
const GIT_METADATA_TARGET = Object.freeze([{ path: ".git", access: "metadata", depth: Infinity, acceptFile: true }] as const);
const GIT_COMMON_METADATA_TARGET = Object.freeze([{ path: ".", access: "metadata", depth: Infinity }] as const);
const VERIFIED_WORKTREE_COMMANDS = new Set(["status", "log", "show", "diff"]);
const POWERSHELL_VALUE_PARAMETERS = new Set(["-LiteralPath", "-Pattern", "-PathType", "-TotalCount", "-Tail"]);

function quoteBashWord(word: string): string { return `'${word.replaceAll("'", "'\\''")}'`; }
function quotePowerShellWord(word: string): string { return `'${word.replaceAll("'", "''")}'`; }

function ownedBashArguments(args: readonly string[]): string[] {
  return ["--noprofile", "--norc", "-c", args.map(quoteBashWord).join(" ")];
}

function probeGitVersion(executable: string, env: Record<string, string>, bashExecutable?: string): Promise<boolean | undefined> {
  return new Promise<boolean | undefined>((resolveVersion) => {
    execFile(bashExecutable ?? executable,
      bashExecutable === undefined ? ["--version"] : ownedBashArguments([executable, "--version"]), {
      encoding: "utf8", cwd: dirname(executable), env,
      timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs, maxBuffer: 4096,
    }, (error, stdout) => {
      resolveVersion(error === null ? gitVersionSupport(stdout) : undefined);
    });
  }).catch(() => undefined);
}

async function statusHeadIsSupported(run: (args: readonly string[]) => ReturnType<typeof runWorkspaceGitProbe>, signal?: AbortSignal): Promise<boolean> {
  const revision = await run(["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (revision.exitCode === 1) return !signal?.aborted;
  if (revision.exitCode !== 0 || !/^[a-f0-9]{40}\n$/u.test(revision.stdout)) return false;
  const tree = await run(["ls-tree", "--full-tree", "-r", "-z", revision.stdout.trim(), "--"]);
  return tree.exitCode === 0 && (tree.stdout === "" || (tree.stdout.endsWith("\0") &&
    tree.stdout.slice(0, -1).split("\0").every(entry => /^(?:100644|100755|120000) blob [a-f0-9]{40}\t[^\0]+$/u.test(entry))));
}

/** A name inside a protected install that must stay absent, so Git reading it finds nothing. */
async function isAbsent(path: string): Promise<boolean> {
  try { await lstat(path); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/** Both Git for Windows images, proven in the worker; pending or refused proofs leave the card. */
async function provenWindowsGitRoute(): Promise<{ git: ProvenWindowsInstallation; bash: ProvenWindowsInstallation } | undefined> {
  const [git, bash] = await Promise.all([
    provenWindowsInstallation(WINDOWS_VERIFIED_GIT_INSTALLATIONS), provenWindowsInstallation(WINDOWS_VERIFIED_BASH_INSTALLATIONS),
  ]);
  return git && bash ? { git, bash } : undefined;
}

// Compare the already-inspected checkout against the live physical Ave home.
function gitHomeLocation(workTree: string): "outside" | "stage" | "home" {
  const home = aveHome();
  const realHome = tryNativeRealpath(home);
  const suffix = relative(realHome ?? home, workTree);
  const segments = suffix.split(sep);
  if (isAbsolute(suffix) || segments[0] === "..") return "outside";
  const namespace = process.platform === "win32" ? segments[0]?.toLowerCase() : segments[0];
  return realHome !== undefined && namespace === "worktrees" && segments.length >= 3 ? "stage" : "home";
}

function isStageWorktreeGitRead(argv: readonly string[]): boolean {
  return argv.length === 2 && argv[1] === "status"
    || argv.length === 4 && argv[1] === "show" && argv[2] === "--no-patch" && argv[3] === "HEAD"
    || argv.length === 4 && argv[1] === "log" && argv[2] === "-n" && argv[3] === "3"
    || argv.length === 5 && argv[1] === "diff" && argv[2] === "--name-status";
}

function sharesApprovedGitRoot(root: string, workTree: string, commonDirectory: string): boolean {
  return [workTree, commonDirectory].every(path => {
    const suffix = relative(root, path);
    return !isAbsolute(suffix) && suffix.split(sep, 1)[0] !== "..";
  });
}

/** Linked metadata can be outside the shell's held cwd chain. Hold both directories through the read. */
async function holdGitDirectories(paths: readonly string[]): Promise<VerifiedInputHold> {
  const holds: VerifiedInputHold[] = [];
  const lease = {
    isHeld: () => holds.every(hold => hold.isHeld()),
    release: async () => { await Promise.all(holds.map(hold => hold.release())); },
  };
  try {
    for (const path of paths) {
      const identity = captureShellWorkingDirectoryIdentity(path);
      if (identity?.realpath !== path) throw new Error(VERIFIED_READ_REFUSAL);
      if (process.platform === "win32") {
        const held = await pinShellWorkingDirectory(identity);
        if (held === undefined) throw new Error(VERIFIED_READ_REFUSAL);
        holds.push(held);
      } else {
        const release = holdShellWorkingDirectory(path, identity);
        if (release === undefined) throw new Error(VERIFIED_READ_REFUSAL);
        holds.push({ isHeld: () => matchesShellWorkingDirectoryIdentity(path, identity), release });
      }
    }
    if (!lease.isHeld()) throw new Error(VERIFIED_READ_REFUSAL);
    return lease;
  } catch (error) {
    await lease.release();
    throw error;
  }
}
/** A cancelled preparation issues no plan; the caller observes the same signal. */
async function proveNative(argv: readonly string[], cwd: string, signal: AbortSignal | undefined, hostRead: HostReadOptions | undefined, dialect: VerifiedShellIdentity["dialect"]): Promise<VerifiedNativePlan | undefined> {
  if (encodedPowerShellExecutionReason(argv) !== null) return undefined;
  // Windows runs a proven read only for the host decision, through the proven Git Bash.
  const windows = process.platform === "win32";
  const legacyArgs = windows ? null : readOnlyGitArguments(argv);
  const args = legacyArgs ?? (hostRead && readOnlyGitArguments(argv, true));
  if (!args) {
    const launcher = await proveVerifiedLauncherArgv(argv);
    return signal?.aborted ? undefined : launcher ?? undefined;
  }
  if (windows && argv[1] !== "log" && argv[1] !== "status" && argv[1] !== "diff" && argv[1] !== "show") return undefined;
  if (!supportsVerifiedHostGit() || windows && dialect !== "bash") return undefined;
  const windowsRoute = windows ? await provenWindowsGitRoute() : undefined;
  if (windows && !windowsRoute || signal?.aborted) return undefined;
  const metadata = hostRead && await inspectVerifiedReadInputs(cwd, GIT_METADATA_TARGET, hostRead.canRead, signal);
  if (legacyArgs === null && !metadata || signal?.aborted || !isHostGitWorkspaceAvailable(cwd)) return undefined;
  const inspectCommon = (commonDirectory: string) =>
    inspectVerifiedReadInputs(commonDirectory, GIT_COMMON_METADATA_TARGET, hostRead?.canRead, signal, false, true);
  let commonFingerprint: string | undefined;
  let posixRoot: ShellWorkingDirectoryIdentity | undefined;
  const repository = await inspectGitRepositoryAsync(cwd, async ({ commonDirectory, workTree }) => {
    if (!metadata || !hostRead || signal?.aborted || !VERIFIED_WORKTREE_COMMANDS.has(argv[1] ?? "")
      || gitHomeLocation(commonDirectory) !== "outside") return undefined;
    if (gitHomeLocation(workTree) !== "outside" && !(isStageWorktreeGitRead(argv) && isOwnStageWorkspacePath(hostRead.sessionId, workTree))) return undefined;
    if (!windows) {
      for (const root of hostRead.approvedRoots ?? []) {
        const physical = tryNativeRealpath(root);
        if (physical === undefined || !sharesApprovedGitRoot(physical, workTree, commonDirectory)) continue;
        const identity = captureShellWorkingDirectoryIdentity(physical);
        if (identity?.realpath !== physical || !hostRead.canRead([{ lexical: root, physical }])) continue;
        posixRoot = identity;
        break;
      }
      if (!posixRoot) return undefined;
    }
    const common = await inspectCommon(commonDirectory);
    commonFingerprint = common?.fingerprint;
    return common?.admittedEntries;
  });
  if (signal?.aborted || repository === null) return undefined;
  const commonDirectory = repository.commonDirectory;
  const hasWorktreeAdministration = commonDirectory !== undefined || repository.hasWorktreeAdministration === true;
  if (hasWorktreeAdministration && (!metadata || !hostRead || !VERIFIED_WORKTREE_COMMANDS.has(argv[1] ?? ""))) return undefined;
  const homeLocation = hasWorktreeAdministration ? gitHomeLocation(repository.workTree) : "outside";
  const isOwnStage = () => isOwnStageWorkspacePath(hostRead?.sessionId, repository.workTree);
  const stageWorktree = commonDirectory !== undefined && homeLocation === "stage" && isStageWorktreeGitRead(argv) && isOwnStage();
  if (homeLocation !== "outside" && !stageWorktree || commonDirectory !== undefined && gitHomeLocation(commonDirectory) !== "outside") return undefined;
  const approvedRoot = posixRoot;
  const holdInputs = commonDirectory === undefined ? undefined : () => holdGitDirectories(
    [...new Set([...(approvedRoot ? [approvedRoot.realpath] : []), commonDirectory, repository.gitDirectory])]);
  const executable = windowsRoute ? windowsRoute.git.executable : await resolveHostGit("verified");
  if (signal?.aborted || executable === null) return undefined;
  // Git appends hook names to the hooks path, and "/dev/null/<hook>" names a creatable folder on the Windows drive root.
  const hooksPath = windowsRoute && join(dirname(executable), ".ave-readonly-hooks");
  const readArgs = hooksPath ? readOnlyGitArguments(argv, true, hooksPath) : args;
  if (!readArgs || hooksPath && !await isAbsent(hooksPath)) return undefined;
  const isStatus = argv[1] === "status";
  if (isStatus && repository.statusSupported !== true || argv[1] === "remote" && repository.remoteListingSupported !== true) return undefined;
  const index = isStatus ? await inspectGitStatusIndex(repository.gitDirectory) : undefined;
  if (isStatus && !index) return undefined;
  // Revision-only plumbing also loads an index. Supply a protected absent name
  // so an index refresh cannot touch repository files.
  const indexFile = index?.path ?? join(dirname(executable), ".ave-readonly-index");
  if (!index && !await isAbsent(indexFile) || signal?.aborted) return undefined;
  const available = () => isHostGitWorkspaceAvailable(repository.workTree)
    && (commonDirectory === undefined || isHostGitWorkspaceAvailable(commonDirectory) && gitHomeLocation(commonDirectory) === "outside")
    && (approvedRoot === undefined || matchesShellWorkingDirectoryIdentity(approvedRoot.realpath, approvedRoot))
    && (!hasWorktreeAdministration || gitHomeLocation(repository.workTree) === homeLocation)
    && (!stageWorktree || isOwnStage())
    && (!windowsRoute || windowsRoute.git.stillCurrent() && windowsRoute.bash.stillCurrent());
  const revalidateLaunch = windowsRoute ? async () => {
    const [git, bash] = await Promise.all([windowsRoute.git.revalidate(), windowsRoute.bash.revalidate()]);
    return git && bash && available();
  } : undefined;
  const assertExecutableCurrent = windowsRoute ? () => {
    windowsRoute.bash.assertStillValid();
    windowsRoute.git.assertStillValid();
  } : undefined;
  const ownedEnvironment = windowsRoute ? WINDOWS_OWNED_READ_ENVIRONMENT : OWNED_READ_ENVIRONMENT;
  // The Windows verdict belongs to both the interpreter and the Git installation proof.
  const versionKey = windowsRoute ? JSON.stringify([windowsRoute.git.proof, windowsRoute.bash.proof]) : executable;
  let supported = gitVersions.get(versionKey);
  if (supported === undefined && revalidateLaunch !== undefined) {
    if (!await revalidateLaunch() || signal?.aborted || !available()) return undefined;
    // Another preparation may have launched the probe while the worker was checking the installation.
    supported = gitVersions.get(versionKey);
  }
  if (supported === undefined) {
    try { assertExecutableCurrent?.(); } catch { return undefined; }
    supported = probeGitVersion(executable,
      ownedEnvironment, windowsRoute?.bash.executable)
      .then(verdict => {
        if (verdict === undefined) gitVersions.delete(versionKey);
        return verdict;
      });
    gitVersions.set(versionKey, supported);
  }
  if (!(await supported) || signal?.aborted) return undefined;
  const repositoryArgs = [`--git-dir=${repository.gitDirectory}`, `--work-tree=${repository.workTree}`];
  const prepareEnvironment = (base: Readonly<Record<string, string>>): Record<string, string> =>
    gitReadOnlyEnvironment(legacyArgs === null ? ownedEnvironment : base, repository, indexFile);
  const statusTargets: readonly VerifiedReadTarget[] = index === undefined ? [] : [
    { path: ".", access: "content", depth: Infinity }, ...index.targets,
  ];
  const statusFiles = index && await inspectVerifiedReadInputs(cwd, statusTargets, hostRead?.canRead, signal, true);
  const deferredStatus = windowsRoute !== undefined || commonDirectory !== undefined;
  if (index && (!statusFiles || !deferredStatus && !await statusHeadIsSupported(args =>
    runWorkspaceGitProbe(executable, [...repositoryArgs, ...args], cwd, prepareEnvironment({}), signal), signal))) return undefined;
  if (signal?.aborted) return undefined;
  const resultRefusal = async () => {
    if (index && (await inspectVerifiedReadInputs(cwd, statusTargets, hostRead?.canRead, undefined, true))?.fingerprint !== statusFiles?.fingerprint) return VERIFIED_READ_REFUSAL;
    const current = commonDirectory === undefined ? await inspectGitRepositoryAsync(cwd)
      : await inspectGitRepositoryAsync(cwd, async candidate => {
        if (candidate.commonDirectory !== commonDirectory || candidate.workTree !== repository.workTree || !available()) return undefined;
        const common = await inspectCommon(candidate.commonDirectory);
        return common?.fingerprint === commonFingerprint ? common?.admittedEntries : undefined;
      });
    if (current?.stateFingerprint !== repository.stateFingerprint) return REPOSITORY_RESULT_REFUSAL;
    if (index && (await inspectGitStatusIndex(repository.gitDirectory))?.fingerprint !== index.fingerprint) return VERIFIED_READ_REFUSAL;
    return undefined;
  };
  return Object.freeze({
    executable,
    args: Object.freeze([...repositoryArgs, ...readArgs]),
    environment: Object.freeze(prepareEnvironment({})), prepareEnvironment,
    ...(metadata ? { hostRead: Object.freeze({ cwd: metadata.cwd, onlyForHostDecision: legacyArgs === null || hasWorktreeAdministration,
      ...(stageWorktree ? { stageWorktree: true as const } : {}),
      ...(windowsRoute ? { bashExecutable: windowsRoute.bash.executable } : {}) }) } : {}),
    available, revalidateLaunch, assertExecutableCurrent, resultRefusal, holdInputs,
    ...(index && deferredStatus && metadata ? {
      repositoryProbe: async (authorized: () => boolean) => {
        const physicalCwd = metadata.cwd.realpath;
        const globals = gitReadOnlyGlobalArguments(hooksPath ?? "/dev/null");
        const hold = await holdInputs?.();
        try {
          const supported = await statusHeadIsSupported(async args => {
            if (signal?.aborted || hooksPath && !await isAbsent(hooksPath)
              || revalidateLaunch && !await revalidateLaunch() || await resultRefusal() !== undefined
              || !authorized() || !available() || hold?.isHeld() === false
              || !matchesShellWorkingDirectoryIdentity(cwd, metadata.cwd)) return { stdout: "" };
            assertExecutableCurrent?.();
            const probeArgs = [...repositoryArgs, ...globals, ...args];
            return runWorkspaceGitProbe(windowsRoute?.bash.executable ?? executable,
              windowsRoute ? ownedBashArguments([executable, ...probeArgs]) : probeArgs,
              physicalCwd, prepareEnvironment({}), signal);
          }, signal);
          return supported && await resultRefusal() === undefined && available() && authorized() && hold?.isHeld() !== false;
        } finally {
          await hold?.release();
        }
      },
    } : {}),
    proof: STATIC_READ_PROOF,
  });
}

async function verifiedBashExecutable(): Promise<string | undefined> {
  if (process.platform === "win32") return (await provenWindowsInstallation(WINDOWS_VERIFIED_BASH_INSTALLATIONS))?.executable;
  const executable = process.platform === "darwin" ? "/bin/bash" : process.platform === "linux" ? "/usr/bin/bash" : undefined;
  if (!executable) return undefined;
  return (await resolveVerifiedExecutableAsync([{ executable, installationRoots: [executable] }]))?.executable;
}

async function proveLocalRead(argv: readonly string[], identity: VerifiedShellIdentity, hostRead: HostReadOptions, signal?: AbortSignal): Promise<VerifiedNativePlan | undefined> {
  const name = argv[0];
  if (name === undefined) return undefined;
  const powerShell = identity.dialect === "powershell";
  const recipe = powerShell ? powerShellReadArguments(argv) : localReadArguments(argv);
  if (!recipe) return undefined;
  const utility = basename(name);
  const candidates = powerShell ? [] : localUtilityCandidates(utility, process.platform)
    .filter(candidate => name === utility || name === candidate)
    .map(executable => ({ executable, installationRoots: [executable] }));
  const installation = powerShell ? resolveTrustedPowerShellExecutable() : await resolveVerifiedExecutableAsync(candidates);
  if (!installation || signal?.aborted) return undefined;
  const bashExecutable = powerShell ? undefined : await verifiedBashExecutable();
  if (!powerShell && !bashExecutable) return undefined;
  const inputs = await inspectVerifiedReadInputs(identity.cwd, recipe.targets, hostRead.canRead, signal);
  if (!inputs || signal?.aborted) return undefined;
  let powerShellScript: string | undefined;
  if (powerShell) {
    const [cmdlet, ...args] = recipe.args;
    if (cmdlet === undefined) return undefined;
    const words = [quotePowerShellWord(cmdlet)];
    for (let index = 0; index < args.length; index += 1) {
      const key = args[index];
      if (key === undefined) return undefined;
      words.push(key);
      if (POWERSHELL_VALUE_PARAMETERS.has(key)) {
        const value = args[++index];
        if (value === undefined) return undefined;
        words.push(quotePowerShellWord(value));
      }
    }
    powerShellScript = `& ${words.join(" ")}`;
  }
  const prepareEnvironment = (base: Readonly<Record<string, string>>) => powerShell
    ? { ...OWNED_READ_ENVIRONMENT, ...(base.XDG_CONFIG_HOME === undefined ? {} : { XDG_CONFIG_HOME: base.XDG_CONFIG_HOME }),
      ...(base.PSModulePath === undefined ? {} : { PSModulePath: base.PSModulePath }) }
    : { ...OWNED_READ_ENVIRONMENT };
  return Object.freeze({
    executable: installation.executable,
    args: Object.freeze([...recipe.args]),
    ...(powerShellScript === undefined ? {} : { powerShellScript }),
    environment: OWNED_READ_ENVIRONMENT, prepareEnvironment,
    hostRead: Object.freeze({ cwd: inputs.cwd, onlyForHostDecision: true, ...(bashExecutable ? { bashExecutable } : {}) }),
    resultRefusal: async () => (await inspectVerifiedReadInputs(identity.cwd, recipe.targets, hostRead.canRead))?.fingerprint === inputs.fingerprint
      ? undefined : VERIFIED_READ_REFUSAL,
    proof: STATIC_READ_PROOF,
  });
}

function literalArgv(argv: readonly (string | undefined)[]): argv is readonly string[] {
  return argv.length !== 0 && argv.every((word): word is string => word !== undefined);
}

/** Host tools bind one literal simple command; other callers retain default refusal. */
export async function prepareVerifiedShellCommand(identity: VerifiedShellIdentity, executionPlan?: HostShellExecutionPlan, signal?: AbortSignal, hostRead?: HostReadOptions): Promise<VerifiedShellCommand | undefined> {
  const candidate = identity.command.match(/^[\t ]*([^\s;|&<>()]+)/u)?.[1];
  if (!candidate || identity.command.length > MAX_LITERAL_COMMAND_LENGTH) return undefined;
  const legacy = candidate === "git" || candidate === "bash";
  const local = hostRead && (identity.dialect === "powershell" ? powerShellReadName(candidate) !== undefined
    : localUtilityCandidates(basename(candidate), process.platform).length > 0);
  if (!legacy && !local) return undefined;
  if (identity.dialect === "powershell" && !isPowerShellStartupPinned(executionPlan?.platform, executionPlan)) return undefined;
  let plan: VerifiedNativePlan | undefined;
  let parsed: ParsedShellCommand | ParsedPowerShellCommand;
  if (identity.dialect === "bash") {
    parsed = parseShellFloorCommand(identity.command);
    if (!parsed.analysis.ok) return undefined;
    const root = parsed.analysis.program;
    const command = root.kind === "command" ? root : root.kind === "sequence" && root.statements.length === 1 ? root.statements[0] : undefined;
    if (command?.kind !== "command" || command.assignments.length !== 0 || command.redirects.length !== 0 || command.testForm !== undefined) return undefined;
    const argv = command.words.map(literalShellWord);
    if (!literalArgv(argv)) return undefined;
    const readOptions = command.source.raw.trim() === identity.command.trim() ? hostRead : undefined;
    plan = legacy ? await proveNative(argv, identity.cwd, signal, readOptions, "bash")
      : readOptions && await proveLocalRead(argv, identity, readOptions, signal);
    if (plan === undefined) return undefined;
    if (legacy && plan.hostRead) {
      const bashExecutable = plan.hostRead.bashExecutable ?? await verifiedBashExecutable();
      if (plan.hostRead.onlyForHostDecision && !bashExecutable) return undefined;
      plan = Object.freeze({ ...plan, hostRead: bashExecutable ? Object.freeze({ ...plan.hostRead, bashExecutable }) : undefined });
    }
    if (!plan.hostRead?.onlyForHostDecision) bindVerifiedArgvProof(command, plan.proof);
  } else if (local && hostRead) {
    parsed = parsePowerShellCommand(identity.command);
    const argv = literalStandalonePowerShellArgv(parsed);
    if (!argv) return undefined;
    plan = await proveLocalRead(argv, identity, hostRead, signal);
    if (plan === undefined) return undefined;
  } else {
    // The parser asks for argv proof synchronously. Record literal argv on
    // the first pass, then feed the asynchronous proof to the binding pass.
    const requested: string[][] = [];
    const initial = parsePowerShellCommand(identity.command, (argv) => {
      if (literalArgv(argv)) requested.push([...argv]);
      return undefined;
    });
    const readOptions = literalStandalonePowerShellArgv(initial) !== undefined ? hostRead : undefined;
    const plans = new Map<string, VerifiedNativePlan | undefined>();
    for (const argv of requested) {
      const key = JSON.stringify(argv);
      if (!plans.has(key)) plans.set(key, await proveNative(argv, identity.cwd, signal, readOptions, "powershell"));
      if (signal?.aborted) return undefined;
    }
    parsed = parsePowerShellCommand(identity.command, (argv) => {
      if (!literalArgv(argv)) return undefined;
      plan = plans.get(JSON.stringify(argv));
      return plan?.hostRead?.onlyForHostDecision ? undefined : plan?.proof;
    });
    if (parsed.analysisLimited || plan === undefined) return undefined;
  }
  const handle = Object.freeze({}) as VerifiedShellCommand;
  issued.set(handle, { identity: Object.freeze({ ...identity, cwd: resolve(identity.cwd) }), parsed, plan, executionPlan });
  return handle;
}

function stateFor(handle: VerifiedShellCommand | undefined, identity: VerifiedShellIdentity): VerifiedState | undefined {
  const state = handle === undefined ? undefined : issued.get(handle);
  return state?.identity.command === identity.command && state.identity.dialect === identity.dialect
    && (state.identity.cwd === resolve(identity.cwd) || state.plan.hostRead?.cwd.realpath === resolve(identity.cwd))
    && (state.plan.available?.() ?? true) &&
    (!state.plan.hostRead || (state.executionPlan === undefined || isCurrentIssuedHostShellExecutionPlan(state.executionPlan)) &&
      matchesShellWorkingDirectoryIdentity(state.identity.cwd, state.plan.hostRead.cwd)) ? state : undefined;
}

export function hasVerifiedHostRead(handle: VerifiedShellCommand | undefined, identity: VerifiedShellIdentity, executionPlan: HostShellExecutionPlan, stageWorktreeOnly = false): boolean {
  const state = stateFor(handle, identity);
  return state?.executionPlan === executionPlan && state.plan.hostRead !== undefined
    && (!stageWorktreeOnly || state.plan.hostRead.stageWorktree === true)
    && (handle === undefined || repositoryProbeResults.get(handle) !== false);
}

/** A preliminary verified-read decision may authorize a probe, but a pending probe cannot authorize a launch. */
export async function completeVerifiedShellRepositoryProbe(handle: VerifiedShellCommand | undefined, authorized: () => boolean): Promise<boolean | undefined> {
  if (handle === undefined) return undefined;
  const probe = issued.get(handle)?.plan.repositoryProbe;
  if (probe === undefined) return undefined;
  const previous = repositoryProbeResults.get(handle);
  if (previous !== undefined) return previous;
  const passed = authorized() && await probe(authorized).catch(() => false);
  repositoryProbeResults.set(handle, passed);
  return passed;
}

export function requiresVerifiedHostReadDecision(handle: VerifiedShellCommand | undefined): boolean {
  return handle !== undefined && issued.get(handle)?.plan.hostRead?.onlyForHostDecision === true;
}

export function verifiedShellParsed(handle: VerifiedShellCommand | undefined, identity: VerifiedShellIdentity): ParsedShellCommand | ParsedPowerShellCommand | undefined {
  return stateFor(handle, identity)?.parsed;
}

export function verifiedShellExecution(handle: VerifiedShellCommand | undefined, identity: VerifiedShellIdentity): Readonly<{ command: string; executable: string; powerShellExecutable?: string; bashExecutable?: string }> | undefined {
  const state = stateFor(handle, identity);
  if (state === undefined || (state.plan.repositoryProbe !== undefined && handle !== undefined && repositoryProbeResults.get(handle) !== true)) return undefined;
  const quote = identity.dialect === "bash" ? quoteBashWord : quotePowerShellWord;
  return Object.freeze({ executable: state.plan.executable,
    ...(state.plan.powerShellScript === undefined ? {} : { powerShellExecutable: state.plan.executable }),
    ...(state.plan.hostRead?.bashExecutable === undefined ? {} : { bashExecutable: state.plan.hostRead.bashExecutable }),
    command: state.plan.powerShellScript ?? ((identity.dialect === "powershell" ? "& " : "") + [state.plan.executable, ...state.plan.args].map(quote).join(" ")) });
}

export function assertVerifiedShellExecutableCurrent(handle: VerifiedShellCommand, identity: VerifiedShellIdentity): void {
  const state = stateFor(handle, identity);
  if (state === undefined || (state.plan.repositoryProbe !== undefined && repositoryProbeResults.get(handle) !== true)) {
    throw new Error("Verified shell command is no longer available for this invocation");
  }
  state.plan.assertExecutableCurrent?.();
}

export function verifiedShellEnvironment(handle: VerifiedShellCommand | undefined, identity: VerifiedShellIdentity, base: Readonly<Record<string, string>>): Record<string, string> {
  const state = stateFor(handle, identity);
  if (state === undefined) {
    if (handle !== undefined) throw new Error("Verified shell command is no longer available for this invocation");
    return { ...base };
  }
  const filtered = state.plan.prepareEnvironment?.(base)
    ?? Object.fromEntries(Object.entries(base).filter(([key]) => !/^(?:LD_|DYLD_)/i.test(key)));
  for (const key of Object.keys(state.plan.environment)) {
    for (const inherited of Object.keys(filtered)) if (inherited.toLowerCase() === key.toLowerCase()) delete filtered[inherited];
  }
  return { ...filtered, ...state.plan.environment };
}

/** Output remains private until the issued plan validates its post-run evidence. */
export function verifiedShellRequiresResultCheck(handle: VerifiedShellCommand | undefined, identity: VerifiedShellIdentity): boolean {
  if (handle === undefined) return false;
  try {
    const state = stateFor(handle, identity);
    return state === undefined || state.plan.resultRefusal !== undefined;
  } catch { return true; }
}

export async function verifiedShellResultRefusal(handle: VerifiedShellCommand | undefined, identity: VerifiedShellIdentity): Promise<string | undefined> {
  if (handle === undefined) return undefined;
  try {
    const state = stateFor(handle, identity);
    return state === undefined ? issued.get(handle)?.plan.hostRead ? VERIFIED_READ_REFUSAL : REPOSITORY_RESULT_REFUSAL : await state.plan.resultRefusal?.();
  } catch { return issued.get(handle)?.plan.hostRead ? VERIFIED_READ_REFUSAL : REPOSITORY_RESULT_REFUSAL; }
}

export function holdVerifiedShellInputs(handle: VerifiedShellCommand | undefined, identity: VerifiedShellIdentity): Promise<VerifiedInputHold> | undefined {
  return stateFor(handle, identity)?.plan.holdInputs?.();
}
export async function verifiedShellLaunchRefusal(handle: VerifiedShellCommand | undefined, identity: VerifiedShellIdentity): Promise<string | undefined> {
  const revalidate = stateFor(handle, identity)?.plan.revalidateLaunch;
  if (revalidate !== undefined && !await revalidate()) return VERIFIED_READ_REFUSAL;
  return verifiedShellResultRefusal(handle, identity);
}
