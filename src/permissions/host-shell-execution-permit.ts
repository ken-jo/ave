// Plans describe substrates, not authorization. Bind proof privately to one final action and consume it before plain-host spawn.
import { withLocalityDecision } from "../shared/local-path-io.js";
import { withSharedWindowsPathFacts } from "../shared/windows-boot-path-facts.js";
import type { ChildProcess } from "node:child_process";
import { isAbsolute, resolve as pathResolve } from "node:path";
import { canonicalizePathForMatch, caseFoldForMatch } from "./sensitive-paths.js";
import type { HeldWindowsDirectory, HeldWindowsPolicy, HeldWindowsRun } from "../shared/windows-path-facts.js";
import { captureShellWorkingDirectoryIdentity, holdShellWorkingDirectory, matchesShellWorkingDirectoryIdentity, pinShellWorkingDirectory, sameShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "./shell-working-directory-identity.js";
import {
  parseHostShellExecutionInput,
  exactRulePassesUnsandboxedShellAsk,
  requiresExplicitHostShellApproval,
  requiresUnsandboxedShellAsk,
  type HostShellExecutionPlan,
  type HostShellExecutionRequest,
} from "./host-shell-execution-plan.js";
import { consumeHostApprovedOneShotExecutionBinding } from "./approval-gate.js";
import { spendStandingAnswer, toolUseAction, type StandingAnswer } from "./pending-answer-policy.js";
import {
  consumeIssuedFloorSessionDecision,
  isIssuedFloorSessionDecision,
  consumeIssuedShellAllowRuleDecision,
  isShellAllowRuleAuthorizationCurrent,
  isShellAllowRulePolicyCurrent,
  type PermissionCheckResult,
  type PermissionManager,
  type ShellAllowRuleAuthorization,
} from "./permission-manager.js";
import { withShellPolicyHandoff } from "./shell-policy-handoff.js";
import { gitBashExecutableCurrent, type GitBashExecutableProof } from "./rules/git-bash-executable.js";
import { HEADLESS_HOST_RULE_REQUIRED_CODE, HEADLESS_HOST_RULE_REQUIRED_MESSAGE } from "./decision-pipeline.js";

export type HostShellToolName = "bash" | "powershell";

export const HOST_SHELL_DIRECTORY_HOLD_ERROR = "this host shell execution could not keep its working directory and parent folders from being renamed or deleted. Request authorization again.";

export class HostShellDirectoryHoldError extends Error {
  constructor() { super(HOST_SHELL_DIRECTORY_HOLD_ERROR); }
}

export const HOST_SHELL_AUTHORIZATION_REVOKED_ERROR = "this host shell execution requires a one-shot host approval permit. The working directory or permission policy changed, or the permit is invalid or revoked. Request authorization again.";

export class HeadlessHostRuleRequiredError extends Error {
  readonly reasonCode = HEADLESS_HOST_RULE_REQUIRED_CODE;
  constructor() { super(HEADLESS_HOST_RULE_REQUIRED_MESSAGE); }
}

// Renderer-invisible action description attached to the approval pending entry. The ApprovalGate issues a receipt only after an HMAC-verified allow-once response for exactly this binding.
export interface HostShellExecutionPermitBinding {
  readonly planIdentity: string;
  readonly plan: HostShellExecutionPlan;
  readonly toolName: HostShellToolName;
  readonly toolUseId: string;
  readonly command: string;
  readonly requestedCwd: string | undefined;
  readonly executionCwd: string;
  readonly resolvedCwd: string;
  readonly cwdIdentity?: ShellWorkingDirectoryIdentity;
  readonly timeoutSeconds: number;
  readonly executionMode: HostShellExecutionRequest;
  readonly justification: string | undefined;
  readonly runInBackground: boolean;
  readonly allowedDirectories: readonly string[];
}

declare const hostShellExecutionPermitBrand: unique symbol;

// Opaque, in-process capability. A structural lookalike is not valid.
export interface HostShellExecutionPermit {
  readonly [hostShellExecutionPermitBrand]: "host-shell-execution-permit";
}

interface PermitRecord extends HostShellExecutionPermitBinding {
  readonly plan: HostShellExecutionPlan;
  readonly allowRuleAuthorization: ShellAllowRuleAuthorization | undefined;
  readonly cwdIdentity: ShellWorkingDirectoryIdentity;
}

export interface HostShellSpawnAuthorization {
  readonly cwdIdentity: ShellWorkingDirectoryIdentity;
  readonly gitBashExecutable?: Pick<GitBashExecutableProof, "executable" | "program">;
}

export function createShellApprovalDirectory(binding: HostShellExecutionPermitBinding) {
  let release: (() => void) | undefined;
  return {
    binding,
    get held() { return release !== undefined; },
    hold(): boolean {
      const { cwdIdentity, resolvedCwd } = binding;
      if (cwdIdentity === undefined) return false;
      if (release !== undefined) return matchesShellWorkingDirectoryIdentity(resolvedCwd, cwdIdentity);
      release = holdShellWorkingDirectory(resolvedCwd, cwdIdentity);
      return release !== undefined;
    },
    dispose(): void {
      const close = release;
      release = undefined;
      close?.();
    },
  };
}

export type ShellApprovalDirectory = ReturnType<typeof createShellApprovalDirectory>;

const permits = new WeakMap<HostShellExecutionPermit, PermitRecord>();
const pendingHandoffs = new WeakMap<HostShellSpawnAuthorization, PermitRecord>();

export function hostShellPermitDirectoryIdentity(permit: HostShellExecutionPermit): ShellWorkingDirectoryIdentity | undefined {
  return permits.get(permit)?.cwdIdentity;
}

// Preserve the permit module's public API while moving the runtime parser to a neutral dependency shared with ApprovalGate.
export { parseHostShellExecutionInput } from "./host-shell-execution-plan.js";
export type { ParsedHostShellExecutionInput } from "./host-shell-execution-plan.js";

// Matches the exact cwd resolution used by BashTool and PowerShellTool.
export function resolveHostShellWorkingDirectory(
  executionCwd: string,
  requestedCwd: string | undefined,
): string {
  const resolvedExecutionCwd = pathResolve(executionCwd);
  if (!requestedCwd) return resolvedExecutionCwd;
  return isAbsolute(requestedCwd)
    ? pathResolve(requestedCwd)
    : pathResolve(resolvedExecutionCwd, requestedCwd);
}

// Stable set semantics for the same extra directory scope the tools validate.
export function canonicalizeHostShellAllowedDirectories(
  directories: readonly string[],
): readonly string[] {
  return withLocalityDecision(() => {
    const canonical = directories
      .filter((directory) => directory.length > 0)
      .map((directory) => caseFoldForMatch(canonicalizePathForMatch(directory)));
    return Object.freeze([...new Set(canonical)].sort());
  });
}

// Build the host-only action binding after all path grants and hooks have finalized the invocation. Undefined means the raw input cannot represent a native shell spawn, so the invocation must fail closed before requesting a permit.
export function buildHostShellExecutionPermitBinding(input: {
  plan: HostShellExecutionPlan;
  toolName: HostShellToolName;
  toolUseId: string;
  rawInput: unknown;
  executionCwd: string;
  extraAllowedDirectories: readonly string[];
}): HostShellExecutionPermitBinding | undefined {
  const parsed = parseHostShellExecutionInput(input.rawInput);
  if (parsed === undefined || parsed.executionMode !== input.plan.executionRequest) return undefined;
  return withLocalityDecision(() => {
    const resolvedCwd = resolveHostShellWorkingDirectory(input.executionCwd, parsed.cwd);
    const cwdIdentity = captureShellWorkingDirectoryIdentity(resolvedCwd);
    return Object.freeze({
      planIdentity: input.plan.identity,
      plan: input.plan,
      toolName: input.toolName,
      toolUseId: input.toolUseId,
      command: parsed.command,
      requestedCwd: parsed.cwd,
      executionCwd: input.executionCwd,
      resolvedCwd,
      ...(cwdIdentity === undefined ? {} : { cwdIdentity }),
      timeoutSeconds: parsed.timeoutSeconds,
      executionMode: parsed.executionMode,
      justification: parsed.justification,
      runInBackground: parsed.runInBackground,
      allowedDirectories: canonicalizeHostShellAllowedDirectories(
        input.extraAllowedDirectories,
      ),
    });
  });
}

// Only the host authorization pipeline records these after its policy/reviewer gates pass. Bind to the exact in-process action, never renderer-supplied data.
const policyAuthorizations = new WeakSet<HostShellExecutionPermitBinding>();

// Record one host-policy authorization; it does not change any sandbox plan. Under the sandbox-unavailable ask only a person's
// standing answer to this action records one, and the record spends it.
export function recordHostShellPolicyAuthorization(binding: HostShellExecutionPermitBinding, answer: StandingAnswer | undefined): void {
  if (requiresUnsandboxedShellAsk(binding.plan) &&
      spendStandingAnswer(answer, "shell-policy", toolUseAction(binding.toolUseId)) === undefined) return;
  policyAuthorizations.add(binding);
}

// Consume only action-bound host proof: a person's standing answer with its one-shot approval, a rule decision for an explicit host
// request or the no-confinement floor, a floor session decision, or a policy authorization for this action.
export function mintHostShellExecutionPermit(input: {
  plan: HostShellExecutionPlan;
  answer: StandingAnswer | undefined;
  allowRuleDecision?: PermissionCheckResult | undefined;
  requireSavedHeadlessRule?: boolean;
  // A floor session allow `checkDetailed` issued for this action: the person's own "This session" answer on the sandbox-unavailable floor card.
  floorSessionDecision?: PermissionCheckResult | undefined;
  permissionManager?: Pick<PermissionManager, "getPolicyEpoch"> | undefined;
  binding: HostShellExecutionPermitBinding;
}): HostShellExecutionPermit | undefined {
  const record = process.platform === "win32"
    ? withSharedWindowsPathFacts(() => withLocalityDecision(() => authorizeHostShellExecutionPermit(input)))
    : authorizeHostShellExecutionPermit(input);
  if (record === undefined) return undefined;
  const permit = Object.freeze({}) as HostShellExecutionPermit;
  permits.set(permit, record);
  return permit;
}

function authorizeHostShellExecutionPermit(input: Parameters<typeof mintHostShellExecutionPermit>[0]): PermitRecord | undefined {
  // The public TypeScript surface declares these fields as required, but module consumers can still arrive through untyped JavaScript or a stale compiled caller. Treat any incomplete input as an unauthorised request instead of throwing before the fail-closed decision.
  if (input.binding === undefined) return undefined;
  let allowRuleAuthorization: ShellAllowRuleAuthorization | undefined;
  // Consumed on every mint attempt, so a recorded authorization never outlives it.
  const policyApproved = policyAuthorizations.delete(input.binding);
  // The answer is spent here whatever follows, and only its own receipt is looked up.
  const approvalDecision = spendStandingAnswer(input.answer, "shell-permit", toolUseAction(input.binding.toolUseId))?.decision;
  if (input.answer !== undefined && approvalDecision === undefined) return undefined;
  let floorSessionAuthorized = false;
  let floorSessionKind: "conversation" | "in-project-read-only" | undefined;
  if (input.requireSavedHeadlessRule && (approvalDecision !== undefined || policyApproved)) return undefined;
  if (approvalDecision === undefined && policyApproved) {
    // The policy lane already decided this exact action.
  } else if (approvalDecision === undefined && isIssuedFloorSessionDecision(input.floorSessionDecision, input.permissionManager)) {
    // Burn the floor session proof before any plan check, so a mismatch cannot be probed or replayed.
    const floorSession = consumeIssuedFloorSessionDecision(input.floorSessionDecision, {
      toolName: input.binding.toolName,
      dialect: input.binding.toolName,
      command: input.binding.command,
      cwd: input.binding.resolvedCwd,
      planIdentity: input.binding.planIdentity,
    }, input.permissionManager);
    if (floorSession === undefined) return undefined;
    floorSessionAuthorized = true;
    floorSessionKind = floorSession.kind;
  } else if (approvalDecision === undefined) {
    if (input.allowRuleDecision === undefined) return undefined;
    // Burn the rule proof before any plan check, so a mismatch cannot be probed or replayed.
    allowRuleAuthorization = consumeIssuedShellAllowRuleDecision(input.allowRuleDecision, {
      toolName: input.binding.toolName,
      dialect: input.binding.toolName,
      command: input.binding.command,
      cwd: input.binding.resolvedCwd,
    }, input.permissionManager);
    if (allowRuleAuthorization === undefined) return undefined;
    if (input.plan.fallbackReason === "git-bash-host" && allowRuleAuthorization.gitBashExecutable === undefined) return undefined;
    if (input.plan.executionRequest !== "host" && allowRuleAuthorization.floorPlanIdentity === undefined && allowRuleAuthorization.headlessPlan === undefined) return undefined;
  } else if (
    !consumeHostApprovedOneShotExecutionBinding(
      approvalDecision,
      input.binding,
    )
  ) return undefined;
  // Any receipt-bearing mint attempt consumes its receipt before checking plan compatibility, so a mismatch cannot be probed or replayed.
  if (input.requireSavedHeadlessRule ? allowRuleAuthorization?.headlessPlan !== input.plan : allowRuleAuthorization?.headlessPlan !== undefined) return undefined;
  if (!requiresExplicitHostShellApproval(input.plan, input.binding.toolName) && !policyApproved && !input.requireSavedHeadlessRule) return undefined;
  // On a plan under the sandbox-unavailable floor a saved rule stands in for fresh consent only as the exact-rule pass issued on this very plan
  // (decision tree, "No-confinement floor"); policy records are made only after a human card. A pass proof answers no other plan.
  if (allowRuleAuthorization !== undefined && (requiresUnsandboxedShellAsk(input.plan)
    ? !exactRulePassesUnsandboxedShellAsk(input.plan) || allowRuleAuthorization.floorPlanIdentity !== input.plan.identity
    : allowRuleAuthorization.floorPlanIdentity !== undefined)) return undefined;
  // A floor session allow answers only the marked plan it was approved under. A conversation allow or card-free in-project read
  // answers only the Git Bash plan, and only with verified home privacy; another host fallback keeps its forced card.
  if (floorSessionAuthorized && (floorSessionKind === undefined ? input.plan.fallbackReason === "git-bash-host" : input.plan.fallbackReason !== "git-bash-host" || !exactRulePassesUnsandboxedShellAsk(input.plan))) return undefined;
  if (floorSessionAuthorized && (!requiresUnsandboxedShellAsk(input.plan) || input.plan.identity !== input.binding.planIdentity)) return undefined;
  if (
    input.binding.plan !== input.plan ||
    input.binding.planIdentity !== input.plan.identity
  ) return undefined;
  const { cwdIdentity } = input.binding;
  if (cwdIdentity === undefined ||
      (allowRuleAuthorization !== undefined && !sameShellWorkingDirectoryIdentity(cwdIdentity, allowRuleAuthorization.cwdIdentity)) ||
      !matchesShellWorkingDirectoryIdentity(input.binding.resolvedCwd, cwdIdentity)) return undefined;
  return Object.freeze({ ...input.binding, plan: input.plan, allowRuleAuthorization, cwdIdentity });
}

// Verify and irreversibly consume the permit. Delete before comparison so a mismatched/replayed attempt cannot probe or reuse an approved capability.
export function consumeHostShellExecutionPermitForSpawn(input: {
  permit: HostShellExecutionPermit | undefined;
  plan: HostShellExecutionPlan;
  toolName: HostShellToolName;
  toolUseId: string | undefined;
  command: string;
  requestedCwd: string | undefined;
  executionCwd: string;
  resolvedCwd: string;
  timeoutSeconds: number;
  executionMode: HostShellExecutionRequest;
  justification: string | undefined;
  runInBackground: boolean;
  allowedDirectories: readonly string[] | (() => readonly string[]);
  shellEnvironment?: Readonly<Record<string, string | undefined>>;
}): HostShellSpawnAuthorization | undefined {
  if (input.permit === undefined) return undefined;
  const record = permits.get(input.permit);
  if (record === undefined) return undefined;
  permits.delete(input.permit);
  const valid = withSharedWindowsPathFacts(() => withLocalityDecision(() => {
    const allowedDirectories = typeof input.allowedDirectories === "function" ? input.allowedDirectories() : input.allowedDirectories;
    const executable = record.allowRuleAuthorization?.gitBashExecutable;
    return (
      (record.allowRuleAuthorization === undefined || isShellAllowRuleAuthorizationCurrent(record.allowRuleAuthorization)) &&
      matchesShellWorkingDirectoryIdentity(record.resolvedCwd, record.cwdIdentity) &&
      record.plan === input.plan &&
      record.toolName === input.toolName &&
      record.toolUseId === input.toolUseId &&
      record.command === input.command &&
      record.requestedCwd === input.requestedCwd &&
      record.executionCwd === input.executionCwd &&
      record.resolvedCwd === input.resolvedCwd &&
      record.timeoutSeconds === input.timeoutSeconds &&
      record.executionMode === input.executionMode &&
      record.justification === input.justification &&
      record.runInBackground === input.runInBackground &&
      record.executionMode === input.plan.executionRequest &&
      record.allowedDirectories.length === allowedDirectories.length &&
      record.allowedDirectories.every(
        (directory, index) => directory === allowedDirectories[index],
      ) &&
      (executable === undefined || executable.environment === input.shellEnvironment && gitBashExecutableCurrent(executable))
    );
  }));
  if (!valid) {
    if (record.allowRuleAuthorization?.headlessPlan !== undefined) throw new HeadlessHostRuleRequiredError();
    return undefined;
  }
  const proof = record.allowRuleAuthorization?.gitBashExecutable;
  const authorization = Object.freeze({ cwdIdentity: record.cwdIdentity,
    ...(proof === undefined ? {} : { gitBashExecutable: Object.freeze({ executable: proof.executable, program: proof.program }) }),
  });
  pendingHandoffs.set(authorization, record);
  return authorization;
}

function isHostShellSpawnDirectoryCurrent(record: PermitRecord): boolean {
  // POSIX launches from the physical path after consumption has checked the requested path.
  const cwd = process.platform === "win32" ? record.resolvedCwd : record.cwdIdentity.realpath;
  return matchesShellWorkingDirectoryIdentity(cwd, record.cwdIdentity);
}

export interface HostShellSpawnDirectoryHold {
  /** Throws HostShellDirectoryHoldError once the directory is no longer held. */
  assertHeld(): void;
  /** The program and arguments that start the given executable inside the hold's job. */
  command(executable: string, args: readonly string[], heldPolicy?: boolean): { executable: string; args: string[] };
  /** Arguments that make a job launcher join the hold's job. */
  readonly launcherArgs: readonly string[];
  /** The standard handles a held launch needs; undefined without a hold. */
  readonly stdio: HeldWindowsDirectory["stdio"] | undefined;
  /** Keep the hold for this started launcher and return its run; undefined without a hold. */
  bind(child: ChildProcess, policy?: HeldWindowsPolicy): HeldWindowsRun | undefined;
  /** Wait for release unless a child owns the hold. */
  dispose(): void | Promise<void>;
}

const NO_DIRECTORY_HOLD: HostShellSpawnDirectoryHold = Object.freeze({
  assertHeld() {}, command: (executable: string, args: readonly string[]) => ({ executable, args: [...args] }),
  launcherArgs: [], stdio: undefined, bind: () => undefined, dispose() {},
});

/** Windows children open their cwd by path, so the shell launch holds the admitted directory chain
 * against rename and delete from before its final check until the run's verdict. The hold helper owns the only handle to a
 * kill-on-close job; the job launcher joins that job before it starts the command, so a helper that is gone refuses the
 * launch and a helper that exits stops the whole tree. The launcher alone decides the run (see HeldWindowsRun): its record
 * is the verdict, and every path without one is unconfirmed. Acquisition failure, an identity mismatch or an observed loss
 * refuses before spawn. Nothing is proven inside the child, and a held leaf whose contents can be removed can still become
 * a junction in place. */
export async function holdHostShellSpawnDirectory(authorization: HostShellSpawnAuthorization | undefined, identity = authorization?.cwdIdentity, signal?: AbortSignal): Promise<HostShellSpawnDirectoryHold> {
  if (identity === undefined || process.platform !== "win32") return NO_DIRECTORY_HOLD;
  if (authorization !== undefined && !sameShellWorkingDirectoryIdentity(identity, authorization.cwdIdentity)) {
    throw new HostShellDirectoryHoldError();
  }
  const held = await pinShellWorkingDirectory(identity, false, signal);
  if (held === undefined) throw new HostShellDirectoryHoldError();
  let bound = false;
  return {
    assertHeld() { if (!held.isHeld()) throw new HostShellDirectoryHoldError(); },
    command: held.command,
    launcherArgs: held.launcherArgs,
    stdio: held.stdio,
    bind(child, policy) {
      const run = held.bind(child, policy);
      bound = true;
      return run;
    },
    dispose() { if (!bound) return held.release(); },
  };
}

// Burn the spawn authority again at the final, serialized execution handoff.
export async function withHostShellExecutionHandoff<T>(
  authorization: HostShellSpawnAuthorization,
  handoff: (hold: HostShellSpawnDirectoryHold) => T & (T extends PromiseLike<unknown> ? never : unknown),
  prepare?: () => Promise<void>,
  validateInputs?: () => Promise<boolean>,
): Promise<T | undefined> {
  const record = pendingHandoffs.get(authorization);
  pendingHandoffs.delete(authorization);
  let hold: HostShellSpawnDirectoryHold | undefined;
  let inputsCurrent = true;
  try {
    return await withShellPolicyHandoff(() => {
      if (!inputsCurrent || record === undefined || hold === undefined) return undefined;
      const executable = record.allowRuleAuthorization?.gitBashExecutable;
      if ((record.allowRuleAuthorization !== undefined && !isShellAllowRulePolicyCurrent(record.allowRuleAuthorization)) ||
        !withSharedWindowsPathFacts(() => (executable === undefined || gitBashExecutableCurrent(executable)) && isHostShellSpawnDirectoryCurrent(record))) {
        if (record.allowRuleAuthorization?.headlessPlan !== undefined) throw new HeadlessHostRuleRequiredError();
        return undefined;
      }
      hold.assertHeld();
      // This host's persisted policy mutations share this queue. Uncoordinated external edits after this final validation apply from the next command. The synchronous handoff grants the waiting child (or spawns it on platforms without a child guard); it must never await between validation and grant.
      return handoff(hold);
    }, async () => {
      await prepare?.();
      if (record !== undefined) hold = await holdHostShellSpawnDirectory(authorization);
    }, record === undefined || validateInputs === undefined ? undefined : async () => {
      inputsCurrent = await validateInputs();
    });
  } catch (error) {
    if (error instanceof HostShellDirectoryHoldError && record?.allowRuleAuthorization?.headlessPlan !== undefined) {
      throw new HeadlessHostRuleRequiredError();
    }
    throw error;
  } finally {
    await hold?.dispose();
  }
}

export function assertHostShellSpawnDirectory(authorization: HostShellSpawnAuthorization | undefined): void {
  if (authorization === undefined) return;
  assertHostShellSpawnDirectoryCurrent(authorization);
  pendingHandoffs.delete(authorization);
}

/** The same check without spending the permit, for a route that spends it later at its execution handoff. */
export function assertHostShellSpawnDirectoryCurrent(authorization: HostShellSpawnAuthorization | undefined): void {
  if (authorization === undefined) return;
  const record = pendingHandoffs.get(authorization);
  if (record === undefined ||
      !isHostShellSpawnDirectoryCurrent(record)) {
    throw new Error(HOST_SHELL_AUTHORIZATION_REVOKED_ERROR);
  }
}

export function consumeHostShellExecutionPermit(
  input: Parameters<typeof consumeHostShellExecutionPermitForSpawn>[0],
): boolean {
  return consumeHostShellExecutionPermitForSpawn(input) !== undefined;
}
