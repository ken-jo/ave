import { assertWindowsNativeInvocationCurrent, holdWindowsNativeInvocation, prepareWindowsNativeInvocation, proveWindowsNativeBashInterpreter } from "../permissions/windows-native-invocation.js";
import { sameShellExecutable, type ShellExecutableIdentity } from "../permissions/rules/windows-shell-executable.js";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { getPolicyHome } from "../shared/policy-home.js";
import { getBashCapabilities, getBootBashCapabilities, resolveShell, shellEnvForChild, shellInterpreterStamp, shellPathForHostPath, shellQuote, type ResolvedShellCommand } from "../lib/shell-resolver.js";
import { createSandboxProcessHome, type SandboxProcessHome } from "../permissions/sandbox-process-home.js";
import type { HostShellExecutionPlan } from "../permissions/host-shell-execution-plan.js";
import { isGitBashHostPlan } from "../shared/unsandboxed-shell-ask.js";
import { assertVerifiedShellExecutableCurrent, verifiedShellEnvironment, verifiedShellExecution, type VerifiedShellCommand } from "../permissions/verified-shell-command.js";
import { ShellExecutionError, withHostCdFaults, type ShellExecutionFacts } from "../shared/shell-execution.js";
import { isShellExecutionAnalysisLimit } from "../permissions/rules/shell-floor-policy.js";
import { buildHostShellChildEnv, buildSafeChildEnv, isolatedShellNpmEnv, captureSandboxEnvironmentBaseline, FORWARD_ENV_KEYS, overlaySandboxChildEnv } from "./safe-env.js";
import { collectShellExecutableReadPaths } from "./shell-executable-read-paths.js";
import { createShellCwdProbe, type ShellCwdProbe } from "./shell-cwd-probe.js";
import type { WaitingPosixShell } from "./mxc-posix-shell-launch.js";

export interface ShellInvocationIdentity {
  readonly command: string;
  readonly requestedCwd?: string;
  readonly executionCwd: string;
  readonly resolvedCwd: string;
  readonly toolUseId?: string;
  readonly plan: HostShellExecutionPlan;
  readonly verifiedShellCommand?: VerifiedShellCommand;
}

/** A home made before its command, and the shell that waits with it. */
export interface ReservedShell {
  readonly home: SandboxProcessHome;
  readonly temporary: string;
  /** Undefined if it could not start. */
  readonly ready: Promise<WaitingPosixShell | undefined>;
  /** End the shell if the command does not run in it. */
  release(): void;
}

declare const preparedShellBrand: unique symbol;
/** An in-process host handle; input JSON and model-supplied analysis cannot issue it. */
export interface PreparedShellInvocation { readonly [preparedShellBrand]: true }
interface PreparedState {
  readonly identity: Readonly<ShellInvocationIdentity>;
  readonly shell: Readonly<ResolvedShellCommand>;
  readonly interpreterStamp?: string;
  readonly nativeBashImage?: ShellExecutableIdentity;
  readonly argv: readonly string[];
  readonly executionCommand: string;
  readonly verifiedExecutable?: string;
  /** Foreground argv: the same command behind the host's fixed cwd probe. */
  readonly probedArgv: readonly string[];
  readonly cwdProbe?: ShellCwdProbe;
  readonly environment: Readonly<Record<string, string>>;
  readonly wrapperBaseline: Readonly<NodeJS.ProcessEnv>;
  readonly facts: Readonly<ShellExecutionFacts>;
  readonly home?: SandboxProcessHome;
  readonly temporary?: string;
  readonly waiting?: ReservedShell;
  readonly hostHome?: string;
  executableReadPaths?: readonly string[];
  phase: "prepared" | "claimed" | "spawned" | "disposed";
}
const issued = new WeakMap<PreparedShellInvocation, PreparedState>();

export function prepareShellInvocation(identity: ShellInvocationIdentity, signal?: AbortSignal, waiting?: ReservedShell): PreparedShellInvocation {
  try { return prepare(identity, signal, waiting); }
  catch (error) {
    waiting?.release();
    waiting?.home.cleanup();
    throw error;
  }
}

function prepare(identity: ShellInvocationIdentity, signal: AbortSignal | undefined, waiting: ReservedShell | undefined): PreparedShellInvocation {
  signal?.throwIfAborted();
  const verifiedIdentity = { command: identity.command, dialect: "bash" as const, cwd: identity.resolvedCwd };
  const verified = verifiedShellExecution(identity.verifiedShellCommand, verifiedIdentity);
  if (identity.verifiedShellCommand !== undefined && verified === undefined) throw new Error("Verified shell command does not match this invocation");
  const executionCommand = verified?.command ?? identity.command;
  const selected = verified?.bashExecutable === undefined ? identity.plan.bashInterpreter ?? resolveShell("bash")
    : { cmd: verified.bashExecutable, shellArgs: (command: string) => ["--noprofile", "--norc", "-c", command], fileStamp: undefined };
  const selectedStamp = identity.plan.bashInterpreter === undefined ? undefined : shellInterpreterStamp(selected.cmd);
  if (selected.fileStamp !== undefined && selectedStamp !== selected.fileStamp) {
    throw new Error("The selected Bash interpreter changed after startup");
  }
  const writeRoots = [identity.executionCwd, identity.resolvedCwd];
  const nativeCandidate = verified === undefined && identity.plan.mode === "plain" && isGitBashHostPlan(identity.plan)
    && selected.windowsFlavor === "msys" && selected.fileStamp !== undefined
    ? prepareWindowsNativeInvocation(identity.command, identity.resolvedCwd, "bash", writeRoots) : undefined;
  const nativeBashImage = nativeCandidate === undefined ? undefined : proveWindowsNativeBashInterpreter(selected.cmd, writeRoots);
  const windowsNativeInvocation = nativeBashImage === undefined ? undefined : nativeCandidate;
  const shell = Object.freeze(nativeBashImage === undefined ? { ...selected }
    : { ...selected, cmd: nativeBashImage.path, shellArgs: (command: string) => ["--noprofile", "--norc", "-c", command] });
  const interpreterStamp = nativeBashImage === undefined ? selectedStamp : shellInterpreterStamp(shell.cmd);
  const wrapperBaseline = captureSandboxEnvironmentBaseline();
  const safe = shellEnvForChild(shell, identity.plan.mode === "plain" ? buildHostShellChildEnv() : buildSafeChildEnv());
  const hostHome = getPolicyHome(safe);
  let home: SandboxProcessHome | undefined;
  let temporary: string | undefined;
  try {
    if (identity.plan.mode === "os-sandbox") {
      home = waiting?.home ?? createSandboxProcessHome();
      // The profile may already own a temp root. Atomically create our own directory rather than trusting any existing entry at a fixed name.
      temporary = waiting?.temporary ?? mkdtempSync(join(home.path, "shell-tmp-"));
      Object.assign(safe, home.env, isolatedShellNpmEnv(), { TMPDIR: temporary, TMP: temporary, TEMP: temporary });
    }
    // Bash initializes PWD from its actual cwd. Pin the same initial value for analysis and the final inner shell, independently of the parent's alias.
    safe.PWD = shellPathForHostPath(shell, identity.resolvedCwd);
    if (windowsNativeInvocation !== undefined) {
      Object.assign(safe, { MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" });
    }
    const environment = Object.freeze(identity.verifiedShellCommand === undefined ? safe
      : verifiedShellEnvironment(identity.verifiedShellCommand, verifiedIdentity, safe));
    const capabilities = isGitBashHostPlan(identity.plan)
      ? getBootBashCapabilities(shell.cmd, interpreterStamp, environment)
      : getBashCapabilities(selected, environment, identity.resolvedCwd);
    const argv = Object.freeze([...shell.shellArgs(executionCommand)]);
    const cwdProbe = createShellCwdProbe(executionCommand);
    const probedArgv = cwdProbe === undefined ? argv : Object.freeze([...shell.shellArgs(cwdProbe.script)]);
    signal?.throwIfAborted();
    const handle = Object.freeze({}) as PreparedShellInvocation;
    issued.set(handle, {
      identity: Object.freeze({ ...identity }), shell, interpreterStamp, nativeBashImage, argv, executionCommand, verifiedExecutable: verified?.executable, probedArgv, cwdProbe, environment, wrapperBaseline,
      facts: Object.freeze({ dialect: "bash", environment, ...capabilities, windowsNativeInvocation }),
      home, temporary, waiting, hostHome, phase: "prepared",
    });
    return handle;
  } catch (error) {
    if (waiting === undefined) home?.cleanup();
    throw error;
  }
}

/** Hand over the home of a preparation that ran no command; the caller owns its removal from now on. */
export function releaseShellHome(handle: PreparedShellInvocation): Pick<ReservedShell, "home" | "temporary"> {
  const state = stateOf(handle);
  if (state.phase !== "prepared" || state.home === undefined || state.temporary === undefined) throw new Error("Shell preparation has no home to hand over");
  state.phase = "disposed";
  return { home: state.home, temporary: state.temporary };
}

/** The shell that waits with this invocation's home, if one does. */
export function preparedWaitingShell(handle: PreparedShellInvocation): ReservedShell | undefined { return stateOf(handle).waiting; }

function removeHome(state: PreparedState): void | Promise<void> {
  state.waiting?.release();
  return state.home?.cleanup();
}

function stateOf(handle: PreparedShellInvocation): PreparedState {
  const state = issued.get(handle);
  if (!state || state.phase === "disposed") throw new Error("Shell preparation was not issued or is no longer live");
  return state;
}

export function matchesPreparedShellInvocation(handle: PreparedShellInvocation, identity: ShellInvocationIdentity): boolean {
  const state = issued.get(handle);
  if (!state || state.phase !== "prepared") return false;
  const original = state.identity;
  return original.plan === identity.plan && original.command === identity.command
    && original.requestedCwd === identity.requestedCwd && original.executionCwd === identity.executionCwd
    && original.resolvedCwd === identity.resolvedCwd && original.toolUseId === identity.toolUseId
    && original.verifiedShellCommand === identity.verifiedShellCommand;
}

/** The provider tool-use id the invocation was prepared for, when it had one. */
export function preparedShellToolUseId(handle: PreparedShellInvocation): string | undefined { return stateOf(handle).identity.toolUseId; }
export function preparedShellFacts(handle: PreparedShellInvocation): Readonly<ShellExecutionFacts> { return stateOf(handle).facts; }
type AnalysisPlan = Pick<HostShellExecutionPlan, "substrate" | "executionRequest" | "fallbackReason">;
/**
 * Shell analysis facts for a host plan: only the unsandboxed host substrate models a cd that fails at execution. With the shell
 * sandbox off nothing asks before an ordinary command runs, so there a fault path also continues past its starting directory.
 */
export function hostShellAnalysisFacts(handle: PreparedShellInvocation, plan: AnalysisPlan | undefined): ShellExecutionFacts;
export function hostShellAnalysisFacts(handle: PreparedShellInvocation | undefined, plan: AnalysisPlan | undefined): ShellExecutionFacts | undefined;
export function hostShellAnalysisFacts(handle: PreparedShellInvocation | undefined, plan: AnalysisPlan | undefined): ShellExecutionFacts | undefined {
  const facts = handle ? stateOf(handle).facts : undefined;
  if (plan?.substrate !== "none") return facts;
  const sandboxOff = plan.executionRequest === "default" && (plan.fallbackReason === "disabled-by-setting" || plan.fallbackReason === "disabled-for-conversation" || plan.fallbackReason === "platform-unsupported");
  return withHostCdFaults(facts, sandboxOff ? "host-unasked" : "host");
}

/** Bind only after command policy accepts the final source, before approval. */
export function bindPreparedShellExecutableReadPaths(handle: PreparedShellInvocation): void {
  const state = stateOf(handle);
  if (state.phase !== "prepared") throw new Error("Shell executable reads must be bound before claim");
  // A command over the analysis limit gets its card from the permission check; it opens no program folder on its own.
  const collected = (): readonly string[] => {
    try { return collectShellExecutableReadPaths(state.executionCommand, state.identity.resolvedCwd, state.facts); }
    catch (error) {
      if (error instanceof ShellExecutionError && isShellExecutionAnalysisLimit(error.message)) return [];
      throw error;
    }
  };
  state.executableReadPaths ??= Object.freeze([...new Set([
    ...collected(),
    ...(state.verifiedExecutable === undefined ? [] : [state.verifiedExecutable]),
  ])]);
}

export function preparedShellExecutableReadPaths(handle: PreparedShellInvocation): readonly string[] {
  const paths = stateOf(handle).executableReadPaths;
  if (!paths) throw new Error("Shell executable reads were not bound before execution");
  return paths;
}
export function preparedShellCommand(handle: PreparedShellInvocation, prelude?: string): Readonly<{
  shell: Readonly<ResolvedShellCommand>; argv: readonly string[]; environment: Readonly<Record<string, string>>; homePath?: string; hostHome?: string;
}> {
  const state = stateOf(handle);
  const argv = prelude === undefined ? state.argv : Object.freeze(state.shell.shellArgs(prelude + state.executionCommand));
  return Object.freeze({ shell: state.shell, argv, environment: state.environment, homePath: state.home?.path, hostHome: state.hostHome });
}

/** Foreground argv carrying the host's cwd probe, with the delimiters the caller strips from stderr; the plain
 * argv and no probe when the command cannot change directory. Background shells use {@link preparedShellCommand}. */
export function preparedShellCwdProbe(handle: PreparedShellInvocation, prelude?: string): Readonly<{
  argv: readonly string[]; probe?: ShellCwdProbe;
}> {
  const state = stateOf(handle);
  const argv = prelude === undefined ? state.probedArgv
    : Object.freeze(state.shell.shellArgs(prelude + (state.cwdProbe?.script ?? state.executionCommand)));
  return Object.freeze({ argv, probe: state.cwdProbe });
}

/** The wrapper runs only this launcher; the command is one exact inner -c argument, behind the fixed cwd probe when `cwdProbe` is set. */
export function preparedSandboxBootstrap(handle: PreparedShellInvocation, options: { cwdProbe?: boolean } = {}): string {
  const state = stateOf(handle);
  if (!state.home) throw new Error("Sandbox shell preparation has no owned HOME");
  const unset = FORWARD_ENV_KEYS.filter((key) => state.environment[key] === undefined);
  const exported = Object.entries(state.environment).map(([key, value]) => `${key}=${shellQuote(value)}`);
  return [
    ...(unset.length ? [`unset ${unset.join(" ")}`] : []),
    `export ${exported.join(" ")}`,
    `exec ${[shellPathForHostPath(state.shell, state.shell.cmd), ...(options.cwdProbe === true ? state.probedArgv : state.argv)].map(shellQuote).join(" ")}`,
  ].join("; ");
}

export function preparedSandboxEnvironment(handle: PreparedShellInvocation, wrappedEnv: NodeJS.ProcessEnv): Record<string, string> {
  const state = stateOf(handle);
  const environment = overlaySandboxChildEnv(wrappedEnv, state.environment, state.wrapperBaseline);
  return state.identity.verifiedShellCommand === undefined ? environment
    : verifiedShellEnvironment(state.identity.verifiedShellCommand, { command: state.identity.command, dialect: "bash", cwd: state.identity.resolvedCwd }, environment);
}

/** Release only preparation-owned resources; a spawned child has a separate owner. */
export function disposePreparedShellInvocation(handle: PreparedShellInvocation | undefined): void {
  if (!handle) return;
  const state = issued.get(handle);
  if (!state || state.phase !== "prepared") return;
  state.phase = "disposed";
  void removeHome(state);
}

/** Claim once, synchronously before wrapper/native effects. The helper retaining this cleanup owns pending preparation even if its caller settles or cancels. */
export function claimPreparedShellInvocation(handle: PreparedShellInvocation): () => void | Promise<void> {
  const state = stateOf(handle);
  if (state.phase !== "prepared") throw new Error("Shell preparation has already been claimed");
  assertPreparedShellAvailable(handle);
  state.phase = "claimed";
  return () => {
    if (state.phase !== "claimed") return;
    state.phase = "disposed";
    return removeHome(state);
  };
}

export function assertPreparedShellAvailable(handle: PreparedShellInvocation): void {
  const { identity, shell, interpreterStamp, facts, nativeBashImage } = stateOf(handle);
  if (interpreterStamp !== undefined && shellInterpreterStamp(shell.cmd) !== interpreterStamp) {
    throw new Error("The selected Bash interpreter changed before launch");
  }
  const { command, resolvedCwd, verifiedShellCommand } = identity;
  if (facts.windowsNativeInvocation !== undefined) {
    if (nativeBashImage === undefined || !sameShellExecutable(
      proveWindowsNativeBashInterpreter(shell.cmd, [identity.executionCwd, resolvedCwd]), nativeBashImage,
    )) throw new Error("The selected Bash image changed before launch");
    assertWindowsNativeInvocationCurrent(facts.windowsNativeInvocation, command, resolvedCwd, "bash");
  }
  if (verifiedShellCommand !== undefined) assertVerifiedShellExecutableCurrent(verifiedShellCommand, { command, dialect: "bash", cwd: resolvedCwd });
}

export function holdPreparedWindowsNativeImages(handle: PreparedShellInvocation): (() => void) | undefined {
  const { identity, facts, nativeBashImage } = stateOf(handle);
  return holdWindowsNativeInvocation(facts.windowsNativeInvocation, identity.command, identity.resolvedCwd, "bash", nativeBashImage);
}

/** Call immediately after successful spawn; invoke the returned cleanup only after termination. */
export function transferPreparedShellInvocation(handle: PreparedShellInvocation): () => void | Promise<void> {
  const state = stateOf(handle);
  if (state.phase !== "claimed") throw new Error("Shell preparation was not claimed by this execution");
  state.phase = "spawned";
  return () => {
    if (state.phase !== "spawned") return;
    state.phase = "disposed";
    return removeHome(state);
  };
}
