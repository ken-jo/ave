// Blocking hooks fail closed on command failures; successful commands may be silent or return decisions, and exit 2 uses stderr as denial feedback. Shell admission, sandbox policy, safe env and caller-side DLP apply; hook allows never upgrade upstream denies (docs/guides/user-hooks.md).
// Generic argv never passes through an implicit shell; legacy scripts keep the resolved interpreter path.
import { windowsExtensionJobHolder, type WindowsExtensionJobHolder } from "../permissions/windows-extension-job.js";
import { startWindowsExtension } from "../permissions/windows-extension-launch.js";
import { openWindowsExtensionAttempt, windowsExtensionKey, type WindowsExtensionAttempt } from "../permissions/windows-extension-lifecycle.js";
import { admitLocalRoute, localFs, withLocalityDecision } from "../shared/local-path-io.js";
import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import { bindAveHomeAuthority, openReadOnlyFile } from "../shared/ave-home-authority.js";
import { createHash, randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { buildSafeChildEnv } from "../tools/safe-env.js";
import { findHostProgram, resolveHostProgram } from "../shared/host-program-path.js";
import { t } from "../i18n/index.js";
import { raceWithAbort } from "../shared/abortable-deadline.js";
import { turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import {
  resolveShell,
  shellEnvForChild,
  shellCommandForHookPath,
  shellQuote,
  ShellMismatchError,
} from "../lib/shell-resolver.js";
import { createLogger } from "../lib/logger.js";
import {
  abandonManagedLaunch,
  assertManagedChildProcessAdmissionOpen,
  createManagedResources,
  forceKillManagedChildProcess,
  ManagedExitUnconfirmedError,
  observeManagedProcessGroup,
  releaseManagedResources,
  spawnManaged,
  type ManagedResources,
} from "../main/managed-child-processes.js";
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  MAX_HOOK_STDOUT_BYTES,
  type HookEvent,
  type ScriptHookInvocationResult,
  type ScriptHookStdin,
  type ScriptHookStdout,
} from "./script-hook-types.js";
import { defaultHooksDir, type DiscoveredHook } from "./hook-discovery.js";
import type { PluginHookOwner } from "./hook-registry.js";
import type { HookSourceKind } from "./hook-source-policy.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { fileIdentityKey } from "../lib/file-identity.js";
import { expandLeadingTilde } from "../shared/home-tilde.js";
import { hookEventName, hookJsonInput } from "./hook-contract.js";
import { isRecord } from "../shared/is-record.js";
import { MAX_HOOK_CONTEXT_CHARS } from "./script-hook-types.js";
import { runHttpHook, type HttpHookDefinition, type HttpHookRuntime } from "./http-hook-runner.js";
import { hashHookCommandFiles } from "./hook-config-trust.js";
import type { HookCommandAuthorizer } from "./hook-command-policy.js";
import { containerHolderStopMs, MAX_TIMER_DELAY_MS } from "../shared/tool-timeout-policy.js";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import { realpathSync, statSync, type BigIntStats } from "node:fs";
import { canonicalizePathForMatch, caseFoldForMatch } from "../permissions/sensitive-paths.js";
import { isPathWithin } from "../plugins/plugin-storage-containment.js";
import { getHostShellExecutionPlan, isIssuedHostShellExecutionPlan, isPosixExtensionConfinementForcedAtBoot } from "../permissions/sandbox-capability.js";
import { getHostShellExecutionPlanAuditProjection, getHostShellExecutionPlanCacheIdentity, type HostShellExecutionPlan } from "../permissions/host-shell-execution-plan.js";
import { assertExtensionStartAllowed } from "../permissions/os-sandbox.js";
import { extensionStartIdentity, isExtensionStartConsentRequired, pluginHookStartKey, requestExtensionStartConsent, turnExtensionStartSession, type ExtensionStartPresentation } from "../permissions/extension-start-consent.js";
import type { WorkerEgressOwner } from "../permissions/egress-invocations.js";
import {
  assertMxcHolderNotBashForm,
  isMxcExtensionBackendSelected,
  MxcBashIncompatibleError,
  spawnMxcBundledHolder,
  type MxcBundledHolder,
} from "../sandbox/wrap-bundled-command.js";
import { assertConfiguredLauncherEnvironment, sandboxTargetSetupFailed } from "../permissions/launcher-environment.js";
import { hostPlatform } from "../shared/platform.js";

const log = createLogger("hook-runner");

function hookFileState(stat: BigIntStats): string {
  return [fileIdentityKey(stat), stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(":");
}

const MAX_HOOK_FILE_EVIDENCE_BYTES = 256n * 1024n * 1024n;

interface HookExecutableEvidence { target: string; file: string; digest: string }

async function readHookFileEvidence(target: string, signal?: AbortSignal, expectedFile?: string): Promise<{ file: string; digest: string } | undefined> {
  try {
    signal?.throwIfAborted();
    const handle = await openReadOnlyFile(target, { nonblocking: true });
    try {
      const initial = await handle.stat({ bigint: true });
      if (!initial.isFile() || initial.ino === 0n || initial.size > MAX_HOOK_FILE_EVIDENCE_BYTES) return undefined;
      const file = hookFileState(initial);
      if (expectedFile !== undefined && file !== expectedFile) return undefined;
      const size = Number(initial.size);
      const hash = createHash("sha256");
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let offset = 0;
      while (offset < size) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (bytesRead === 0) return undefined;
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      if (hookFileState(await handle.stat({ bigint: true })) !== file) return undefined;
      return { file, digest: hash.digest("hex") };
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function hookExecutableEvidence(executable: string | null, signal?: AbortSignal): Promise<HookExecutableEvidence | undefined> {
  if (executable === null || !isAbsolute(executable)) return undefined;
  // An extensionless Windows spawn may select an image with a suffix.
  if (process.platform === "win32" && extname(executable) === "") return undefined;
  try {
    const initialEvidence = withLocalityDecision(() => {
      const route = admitLocalRoute(executable);
      const target = localFs.realpathNative(route.verdict);
      const initial = localFs.statBigint(route.verdict);
      if (!initial.isFile() || initial.ino === 0n || initial.size > MAX_HOOK_FILE_EVIDENCE_BYTES) return undefined;
      return { target, file: hookFileState(initial) };
    });
    if (initialEvidence === undefined) return undefined;
    const { target, file } = initialEvidence;
    const evidence = await readHookFileEvidence(target, signal, file);
    return evidence && { target, ...evidence };
  } catch {
    return undefined;
  }
}
function hookExecutableStillMatches(executable: string, evidence: HookExecutableEvidence): boolean {
  try {
    return withLocalityDecision(() => {
      const route = admitLocalRoute(executable);
      return localFs.realpathNative(route.verdict) === evidence.target
        && hookFileState(localFs.statBigint(route.verdict)) === evidence.file;
    });
  } catch {
    return false;
  }
}

export interface RunOneHookOptions {
  // Defaults to DEFAULT_HOOK_TIMEOUT_MS.
  timeoutMs?: number;
  // Originating project/workspace directory; command cwd is bound by the hook definition.
  cwd?: string;
  // Host-owned admission for a trusted user command; enrollment is not permission.
  authorizeCommand?: HookCommandAuthorizer;
  abortSignal?: AbortSignal;
  httpHooks?: HttpHookRuntime;
}

// Legacy scripts and config argv share the same fail-closed runner, environment and timeout gates.
export interface RunnableHook {
  id: string;
  hookType: HookEvent;
  // A lone .sh path uses the resolved interpreter; all other argv spawn directly without a shell.
  command: string[];
  configDir?: string;
  fileDependencies?: readonly string[];
  handlerType?: "http";
  http?: HttpHookDefinition;
  validateTrust?: () => boolean;
  hookSource?: HookSourceKind | "plugin";
  env?: Record<string, string>;
  // Optional matcher — surfaced to the hook via `AVE_HOOK_MATCHER`.
  matcher?: string;
  // Path for audit/forensics — `.sh` abs path, or the resolved script arg.
  hookPath: string;
  // Clamped per-hook timeout overrides the caller option, then the default.
  timeoutMs?: number;
  // Runner results always carry origin for audit; legacy hooks default to sh.
  source?: "sh" | "config";
  // Audit identity hashes trusted script bytes or verbatim argv; absent identities fall back to argv hashing.
  commandIdentity?: string;
  pluginOwner?: PluginHookOwner;
  isPluginActivationCurrent?: () => boolean;
  confinement?: { kind: "bundled"; pluginId: string; dataDir: string; generationRoot: string };
}

function hashCommandArgv(command: string[]): string {
  return sha256Hex(command.join("\0"));
}

function isHookShellPlanCurrent(plan: HostShellExecutionPlan): boolean {
  if (!isIssuedHostShellExecutionPlan(plan)) return false;
  const current = getHostShellExecutionPlan(plan.executionRequest, "hook");
  return getHostShellExecutionPlanCacheIdentity(getHostShellExecutionPlanAuditProjection(plan))
    === getHostShellExecutionPlanCacheIdentity(getHostShellExecutionPlanAuditProjection(current));
}

export function runnableFromDiscovered(hook: DiscoveredHook): RunnableHook {
  return {
    id: hook.fileName,
    hookType: hook.hookType,
    command: [hook.path],
    configDir: dirname(resolve(hook.path)),
    fileDependencies: [hook.path],
    ...(hook.matcher !== undefined ? { matcher: hook.matcher } : {}),
    ...(hook.validateTrust ? { validateTrust: hook.validateTrust } : {}),
    hookSource: hook.hookSource ?? "user",
    hookPath: hook.path,
    source: "sh",
    commandIdentity: hook.sha256,
  };
}

// Only a lone .sh path uses interpreter resolution; generic argv, including sh ./x.sh, spawns directly.
function isLegacyShellScript(command: string[]): boolean {
  return command.length === 1 && command[0].toLowerCase().endsWith(".sh");
}

// Inject only hook metadata; buildSafeChildEnv supplies the secret-stripped environment.
function buildHookEnv(payload: ScriptHookStdin, matcher: string | undefined, projectDir: string, cwd: string): Record<string, string> {
  // `event` is the closed-set surface (lifecycle events carry it explicitly; tool-use shapes leave it undefined → fall back to `hookType`).
  const event = payload.event ?? payload.hookType;
  return {
    AVE_HOOK_TYPE: payload.hookType,
    // AVE_HOOK_EVENT carries the closed event; AVE_HOOK_MATCHER exposes the configured matcher.
    AVE_HOOK_EVENT: event,
    ...(matcher !== undefined ? { AVE_HOOK_MATCHER: matcher } : {}),
    // `toolName` is present on tool-use + PostToolUseFailure/PermissionDenied lifecycle payloads; absent on session-only lifecycle events.
    ...(payload.toolName !== undefined ? { AVE_HOOK_TOOL_NAME: payload.toolName } : {}),
    AVE_HOOK_SESSION_ID: payload.sessionId,
    AVE_HOOK_TRUST_ORIGIN: payload.trustOrigin,
    AVE_HOOK_PROJECT_DIR: projectDir,
    PWD: cwd,
    // Tool-use origin metadata lets hooks restrict a specific server or plugin via env or stdin.
    ...("mcpServerId" in payload && payload.mcpServerId !== undefined ? { AVE_HOOK_MCP_SERVER_ID: payload.mcpServerId } : {}),
    ...("pluginId" in payload && payload.pluginId !== undefined ? { AVE_HOOK_PLUGIN_ID: payload.pluginId } : {}),
  };
}

// Timeout, spawn, nonzero exit and malformed output deny; observe-only callers record the result without changing control flow.
export async function runOneHookScript(
  hook: DiscoveredHook | RunnableHook,
  payload: ScriptHookStdin,
  options: RunOneHookOptions = {},
): Promise<ScriptHookInvocationResult> {
  const normalized = normalizeRunnable(hook);
  // Seal the same expanded argv across asynchronous approval and actual spawn.
  const runnable = { ...normalized, command: normalized.command.map(expandLeadingTilde),
    timeoutMs: normalized.timeoutMs ?? options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
    ...(normalized.fileDependencies ? { fileDependencies: Object.freeze([...normalized.fileDependencies]) } : {}),
    ...(normalized.env ? { env: { ...normalized.env } } : {}) };
  Object.freeze(runnable.command);
  if (runnable.env) Object.freeze(runnable.env);
  Object.freeze(runnable);
  // Timeout precedence is per-hook budget, caller option, then default.
  const timeoutMs = runnable.timeoutMs ?? options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
  const confinement = runnable.confinement;
  const projectDir = resolve(options.cwd ?? process.cwd());
  let cwd = projectDir;
  let directoryError: string | undefined;
  if (runnable.handlerType !== "http") {
    try {
      if (!runnable.configDir) throw new Error("Hook configuration directory is missing");
      cwd = realpathSync(runnable.configDir);
      if (!statSync(cwd).isDirectory()) throw new Error("Hook configuration directory is unavailable");
    } catch { directoryError = "Hook configuration directory is missing or unavailable"; }
  }
  const start = Date.now();
  const inherited = turnExtensionPolicyContext.getStore();
  const turnSignal = options.abortSignal ?? inherited?.abortSignal;
  const local = runnable.pluginOwner?.localExecution;
  const abortSignal = local ? turnSignal ? AbortSignal.any([turnSignal, local.signal]) : local.signal : turnSignal;
  const auditLocalStart = (transport: "http" | "stdio") => {
    if (local) logPermissionEvent("local_component_started", {
      component: "hook", source: local.source, scope: local.scope,
      sourceId: permissionLogId(local.sourceId), reason: local.launchReason, transport,
    });
  };

  // Every result carries origin and the trusted script or argv hash for forensic attribution.
  const forensics = {
    hookPath: runnable.hookPath,
    hookType: runnable.hookType,
    ...(runnable.matcher === undefined ? {} : { matcher: runnable.matcher }),
    source: runnable.source ?? "sh",
    commandIdentity: normalized.commandIdentity ?? (normalized.handlerType === "http" ? sha256Hex(JSON.stringify(normalized.http)) : hashCommandArgv(normalized.command)),
    handlerType: runnable.handlerType ?? "command",
    hookSource: runnable.hookSource ?? (runnable.pluginOwner ? "plugin" : "user"),
    ...(runnable.pluginOwner ? { pluginOwner: runnable.pluginOwner } : {}),
  } as const;

  const deny = (reason: string, extra: Partial<ScriptHookInvocationResult> = {}): ScriptHookInvocationResult => ({
    ...forensics,
    decision: "deny",
    reason,
    rawStdout: "",
    timedOut: false,
    durationMs: Date.now() - start,
    ...extra,
  });
  if (abortSignal?.aborted) return deny("Hook execution cancelled");
  if (local && !local.isCurrent(options.cwd)) return deny("Local hook source is unavailable in this workspace");
  if (directoryError) return deny(directoryError);

  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_DELAY_MS) {
    return deny("hook timeout must be a positive supported timer delay");
  }
  if (runnable.hookType !== payload.hookType || (payload.event !== undefined && payload.event !== payload.hookType)) {
    return deny("hook event does not match its input");
  }
  let stdinJson: string;
  try {
    stdinJson = JSON.stringify(hookJsonInput(payload, cwd)) + "\n";
  } catch (error) {
    return deny(`failed to serialise hook payload: ${(error as Error).message}`);
  }

  if (runnable.handlerType === "http") {
    if (!runnable.http) return deny("HTTP hook definition is missing");
    if (runnable.validateTrust && !runnable.validateTrust()) return deny("Hook definition changed before execution");
    const validateTrust = runnable.validateTrust;
    const admitHook = validateTrust || runnable.confinement ? bindAveHomeAuthority() : undefined;
    try {
      const response = await runHttpHook(runnable.http, JSON.parse(stdinJson) as ScriptHookStdin, {
        hookId: runnable.id, runtime: options.httpHooks, timeoutMs, signal: abortSignal,
        validateTrust: admitHook ? () => {
          admitHook();
          return (!local || local.isCurrent(options.cwd)) && (validateTrust?.() ?? true);
        } : validateTrust,
      });
      auditLocalStart("http");
      return hookOutcome(forensics, deny, { code: 0, stdout: response.stdout, stderr: "", stdoutCapped: false,
        timedOut: false, cancelled: abortSignal?.aborted === true, timeoutMs, hookId: runnable.id,
        hookType: runnable.hookType, durationMs: Date.now() - start });
    } catch {
      return deny(abortSignal?.aborted ? "Hook execution cancelled" : "HTTP hook request failed");
    }
  }

  const hookEnv = buildHookEnv(payload, runnable.matcher, projectDir, cwd);
  let admittedPlan: HostShellExecutionPlan | undefined;
  let refreshCommandAllowed: (() => Promise<void>) | undefined;
  let assertCommandAllowed: (() => void) | undefined;
  let disposeCommandWorkingDirectory: (() => void) | undefined;
  let attempt: WindowsExtensionAttempt | undefined;
  try {
  if (!confinement && options.authorizeCommand) {
    try {
      const admission = await raceWithAbort(turnExtensionPolicyContext.run({
        ...inherited, allowExternalHooks: inherited?.allowExternalHooks !== false, abortSignal,
      }, () => options.authorizeCommand!(runnable, payload, cwd, projectDir, (physicalCwd, dispose) => {
        if (abortSignal?.aborted) { dispose(); return; }
        cwd = physicalCwd;
        disposeCommandWorkingDirectory = dispose;
      })), abortSignal);
      if (abortSignal?.aborted) return deny("Hook execution cancelled");
      if (admission.decision !== "allow") {
        return deny(`hook command denied: ${admission.reason}`, admission.commandAdmissionFailure === undefined
          ? undefined : { commandAdmissionFailure: admission.commandAdmissionFailure });
      }
      admittedPlan = admission.plan;
      assertCommandAllowed = admission.assertAllowed;
      refreshCommandAllowed = admission.refreshAllowed;
      if (admittedPlan && !isHookShellPlanCurrent(admittedPlan)) {
        return deny("hook shell execution policy changed during approval");
      }
    } catch (error) {
      if (abortSignal?.aborted) return deny("Hook execution cancelled");
      return deny(`hook command admission failed: ${(error as Error).message}`);
    }
  }

  // The host-owned variables every route gives the hook on top of the forwarded runtime keys; a container receives the same.
  const pluginEnv: Record<string, string> = confinement ? { PLUGIN_ROOT: confinement.generationRoot, PLUGIN_DATA: confinement.dataDir } : {};
  const hookHostEnv: Record<string, string> = { ...runnable.env, ...hookEnv, ...pluginEnv };
  const childEnvBase = buildSafeChildEnv(hookHostEnv);

  let spawnCmd: string;
  let spawnArgs: string[];
  let spawnEnv: NodeJS.ProcessEnv;
  let shellFlavor: string | undefined;
  if (!confinement && isLegacyShellScript(runnable.command)) {
    let shell;
    try {
      shell = resolveShell();
    } catch (err) {
      if (err instanceof ShellMismatchError) {
        return deny(`shell unavailable: ${err.message}`);
      }
      throw err;
    }
    // Preserve the script path as $0; inject hook env through inline assignments and the spawn allowlist.
    const hookCommand = `${shellEnvAssignments(hookEnv)} ${shellCommandForHookPath(shell, runnable.command[0])}`;
    spawnCmd = shell.cmd;
    shellFlavor = shell.windowsFlavor;
    spawnArgs = shell.shellArgs(hookCommand);
    spawnEnv = shellEnvForChild(shell, childEnvBase);
  } else {
    // Expand leading ~ and spawn argv directly; shell quoting/parsing would introduce injection.
    const argv = runnable.command.map(expandLeadingTilde);
    spawnCmd = argv[0];
    spawnArgs = argv.slice(1);
    spawnEnv = childEnvBase;
  }

  if (abortSignal?.aborted) return deny("Hook execution cancelled");
  assertManagedChildProcessAdmissionOpen("hook:script");
  // A plugin hook follows the extension backend. A user hook follows its admitted host-shell plan.
  // The host classifies: the hook registry sets `confinement` and `pluginOwner` on every plugin hook.
  const userHook = !confinement && runnable.pluginOwner === undefined;
  const extensionPluginId = confinement?.pluginId ?? (process.platform === "win32" ? runnable.pluginOwner?.pluginId : undefined);
  try {
    if (process.platform === "win32" && extensionPluginId !== undefined) {
      const source = runnable.pluginOwner?.localExecution?.sourceId;
      const owner = source === undefined ? extensionPluginId : JSON.stringify([source, extensionPluginId]);
      attempt = openWindowsExtensionAttempt(windowsExtensionKey("plugin-hook", owner, hookEventName(runnable.hookType)));
    }
  } catch (error) {
    return deny(`sandbox unavailable${errorCode(error)}: ${(error as Error).message}`);
  }
  // On macOS and Linux a user hook admitted under a container shell plan is a holder of its own, whatever the extension setting:
  // a user hook follows the shell setting. It never takes the wrap: if the holder route is not proven the holder start
  // refuses and the hook is denied. A plan that confines nothing was already put to the shell card's floor.
  const containerShellPlan = admittedPlan?.mode === "os-sandbox" && admittedPlan.substrate === "mxc";
  const containedRoute = confinement
    ? isMxcExtensionBackendSelected()
    : userHook && containerShellPlan
      && (process.platform === "win32" ? isMxcExtensionBackendSelected() : process.platform === "darwin" || process.platform === "linux");
  if (process.platform === "win32" && userHook && admittedPlan?.mode === "os-sandbox" && !containedRoute) {
    return deny("sandbox unavailable: Windows container route is unavailable for the admitted hook");
  }
  if (containedRoute && process.platform === "win32") {
    // Git Bash cannot start in a Windows container; refuse before admission, never switch this hook to another backend.
    try {
      assertMxcHolderNotBashForm(spawnCmd, shellFlavor);
    } catch (error) {
      if (!(error instanceof MxcBashIncompatibleError)) throw error;
      return deny(`sandbox unavailable: ${error.message}`);
    }
  }
  // The owner holds a POSIX hook's sandbox teardown; this runner sees only the handle. A Windows hook gets none, and
  // neither does a contained hook, whose holder owns its own stop.
  const hookResources = process.platform === "win32" || containedRoute ? undefined : createManagedResources();
  let contained: MxcBundledHolder | WindowsExtensionJobHolder | undefined;
  // A bundled hook is never wrapped here; a user hook uses the host-shell plan under which it was admitted, or its live plan.
  const sandboxEnabled = !confinement && (admittedPlan ?? getHostShellExecutionPlan("default", "hook")).mode === "os-sandbox";
  // Only host-recorded, reviewed file dependencies inside this hook directory can pierce its read floor.
  const userScriptReads = withLocalityDecision(() => (runnable.fileDependencies ?? [])
    .map((file) => resolve(canonicalizePathForMatch(resolve(cwd, file))))
    .filter((file) => isPathWithin(caseFoldForMatch(resolve(defaultHooksDir())), caseFoldForMatch(file))));
  // A user hook has no plugin, so its egress gets no extension allowlist.
  const hookEgressOwner: WorkerEgressOwner = confinement
    ? { kind: "worker", role: "hook", pluginId: confinement.pluginId }
    : { kind: "worker", role: "hook", pluginId: undefined, instanceId: sha256Hex(runnable.id) };
  const admitHook = runnable.validateTrust || confinement ? bindAveHomeAuthority() : undefined;
  const assertHookStillAdmitted = (): void => {
    abortSignal?.throwIfAborted();
    if (local && !local.isCurrent(options.cwd)) throw new Error("Local hook source is unavailable in this workspace");
    if (runnable.validateTrust && !runnable.validateTrust()) throw new Error("Hook definition changed before execution");
    if (admittedPlan && !isHookShellPlanCurrent(admittedPlan)) {
      throw new Error("Hook shell execution policy changed before spawn");
    }
    assertCommandAllowed?.();
    admitHook?.();
  };
  const stopHookChild = (child: ChildProcess, reason: string) => {
    const stop = () => forceKillManagedChildProcess(child, reason);
    return attempt ? attempt.stop(stop) : stop();
  };
  let ordinaryExtensionStart: ExtensionStartPresentation | undefined;
  let ordinaryExecutable: string | null = null;
  try {
    const hookInvocation = { sessionId: payload.sessionId, environmentConfiguration: buildSafeChildEnv({ ...runnable.env, ...pluginEnv }) };
    const ordinaryResult = await startWindowsExtension(extensionPluginId && attempt ? {
      kind: "plugin-hook", componentId: pluginHookStartKey(extensionPluginId, runnable.id), attempt,
      hookInvocation,
      ...(abortSignal ? { signal: abortSignal } : {}),
      ...(assertCommandAllowed ? { assertDenyRules: assertCommandAllowed } : {}),
      assertCurrent: () => {
        if (runnable.isPluginActivationCurrent?.() !== true) throw new Error("Hook activation changed before execution");
        abortSignal?.throwIfAborted();
      },
    } : undefined, {
      mxcSelected: () => containedRoute,
      ordinary: async () => {
        if (process.platform === "win32" && containerShellPlan) {
          return deny("sandbox unavailable: Windows hook requires a container holder");
        }
        if (extensionPluginId !== undefined) {
          try {
            try {
              assertExtensionStartAllowed();
            } catch (error) {
              if (!isExtensionStartConsentRequired(error)) throw error;
              // Nothing confines this hook: its own session is asked for this one run.
              const key = pluginHookStartKey(extensionPluginId, runnable.id);
              const owner = runnable.pluginOwner;
              const explicitCommand = /[\\/]/u.test(spawnCmd);
              // A legacy script is an operand of its interpreter even though it occupies argv[0].
              const explicitImage = explicitCommand && !isLegacyShellScript(runnable.command);
              const initialFiles = hashHookCommandFiles(runnable.command, cwd, explicitImage ? {} : undefined);
              ordinaryExecutable = explicitCommand ? spawnCmd : findHostProgram(spawnCmd, spawnEnv);
              const executable = await hookExecutableEvidence(ordinaryExecutable, abortSignal);
              const operandDigests = new Map<string, string>();
              if (executable !== undefined && initialFiles.errors.length === 0) {
                for (const target of initialFiles.files) {
                  const evidence = await readHookFileEvidence(target, abortSignal);
                  if (evidence === undefined) break;
                  operandDigests.set(target, evidence.digest);
                }
              }
              abortSignal?.throwIfAborted();
              const files = executable === undefined || operandDigests.size !== initialFiles.files.length ? undefined
                : hashHookCommandFiles(runnable.command, cwd, { executable: explicitImage ? executable : undefined, operandDigests });
              const operandsMatch = explicitImage
                ? files?.operandsHash !== undefined && files.operandsHash === initialFiles.operandsHash
                : files?.hash === initialFiles.hash;
              const identity = extensionStartIdentity({
                pluginId: extensionPluginId, hookId: runnable.id, command: spawnCmd, args: spawnArgs, cwd,
                spawnEnv, declaredEnv: runnable.env ?? {},
                owner: owner && { generationId: owner.generationId, pluginVersion: owner.pluginVersion, fingerprint: owner.fingerprint },
                // Only reuse a decline if the hook files stayed current throughout the image read.
                files: files?.errors.length === 0 && initialFiles.errors.length === 0 && operandsMatch
                  && executable !== undefined && ordinaryExecutable !== null && hookExecutableStillMatches(ordinaryExecutable, executable)
                  ? { commandFiles: files.hash, executable }
                  : randomUUID(),
              });
              const authority = await requestExtensionStartConsent({ key, identity, kind: "plugin-hook",
                label: `${extensionPluginId} (${runnable.id})`, cause: error.unconfinedCause }, turnExtensionStartSession(payload.sessionId));
              if (typeof authority === "string") return deny(`sandbox unavailable: ${error.message} [approval=${authority}]`);
              const start = { key, identity, authority };
              assertExtensionStartAllowed({ start: { ...start, spend: attempt === undefined } });
              ordinaryExtensionStart = start;
            }
          } catch (error) {
            return deny(`sandbox unavailable: ${(error as Error).message}`);
          }
        }
        return undefined;
      },
      managed: async start => {
        await refreshCommandAllowed?.();
        const result = await start({
          mxc: async admission => {
            attempt?.assertPrepare("mxc");
            const holder = await spawnMxcBundledHolder({
              label: `hook:${confinement?.pluginId ?? "user"}`,
              command: spawnCmd, args: spawnArgs, baseEnv: spawnEnv, holderEnv: hookHostEnv, cwd,
              allowRead: confinement ? [confinement.generationRoot] : userScriptReads,
              allowWrite: confinement ? [confinement.dataDir] : [projectDir],
              ownedReadRoots: confinement ? [confinement.generationRoot] : [],
              egressOwner: hookEgressOwner,
              replacementScope: JSON.stringify(["hook", confinement?.pluginId, runnable.id,
                process.platform === "win32" ? projectDir.toLowerCase() : projectDir]),
              ...(admission.allowProtectedNameLimitation ? { allowProtectedNameLimitation: true } : {}),
              ...(admission.allowExternalImageLimitation ? { allowExternalImageLimitation: true } : {}),
              workspaceRoots: confinement ? [] : [projectDir],
              assertStillValid: assertHookStillAdmitted,
              ...(attempt ? { windowsAttempt: attempt } : {}),
              ...(admission.assertDefinitionCurrent ? { assertDefinitionCurrent: admission.assertDefinitionCurrent } : {}),
              ...(abortSignal ? { signal: abortSignal } : {}),
            });
            return holder;
          },
          readDefinition: () => {
            assertConfiguredLauncherEnvironment(runnable.env ?? {});
            const owner = runnable.pluginOwner;
            if (!owner) throw new Error("Plugin hook owner is unavailable");
            const evidence = local?.componentLaunchEvidence("hook", owner.localId);
            return {
              source: confinement?.generationRoot ?? cwd,
              generation: extensionStartIdentity({ generationId: owner.generationId, version: owner.pluginVersion, fingerprint: owner.fingerprint,
                ...(evidence ? { localGeneration: evidence.generation } : {}) }),
              project: { id: projectDir, root: projectDir },
              command: resolveHostProgram(spawnCmd, spawnEnv), commandDefinition: evidence?.commandDefinition ?? runnable.command[0],
              ...(evidence ? { packageHash: evidence.packageHash, assertPackageCurrent: evidence.assertPackageCurrent } : {}),
              args: runnable.command.slice(1).map(expandLeadingTilde),
              scripts: runnable.fileDependencies?.map(file => resolve(cwd, file)) ?? [],
              cwd, environment: Object.fromEntries(Object.entries(spawnEnv).filter((entry): entry is [string, string] => entry[1] !== undefined)),
            };
          },
        });
        if (result.route === "mxc") contained = result.process;
        else {
          contained = windowsExtensionJobHolder(result.process);
        }
        return undefined;
      },
    });
    if (ordinaryResult) return ordinaryResult;
  } catch (error) {
    if (abortSignal?.aborted) return deny("Hook execution cancelled");
    return deny(`sandbox unavailable${errorCode(error)}: ${(error as Error).message}`);
  }
  if (!contained && sandboxEnabled) {
    if (hookResources) await abandonManagedLaunch(hookResources).catch(logReleaseFailure(runnable.id));
    return deny("sandbox unavailable: container route is unavailable for the admitted hook");
  }

  // A prepared holder already owns a process. The remaining managed resources have no child yet.
  const settlePreparedResources = (): void => {
    if (hookResources) {
      void abandonManagedLaunch(hookResources).catch((error: unknown) => log.warn("hook sandbox release failed: %s (%s)", runnable.id, (error as Error).message));
    }
  };

  // The fresh authority probe is the last await before spawn. Everything after it, through spawn, runs in one synchronous turn.
  let refreshError: unknown;
  try {
    await refreshCommandAllowed?.();
  } catch (error) {
    refreshError = error;
  }
  if (abortSignal?.aborted) {
    if (contained) await stopPreparedHolder(contained, runnable.id);
    settlePreparedResources();
    return deny("Hook execution cancelled");
  }
  if (admittedPlan && !isHookShellPlanCurrent(admittedPlan)) {
    if (contained) await stopPreparedHolder(contained, runnable.id);
    settlePreparedResources();
    return deny("hook shell execution policy changed before spawn");
  }
  try {
    if (refreshError !== undefined) throw refreshError;
    assertHookStillAdmitted();
  } catch (error) {
    if (contained) await stopPreparedHolder(contained, runnable.id);
    settlePreparedResources();
    return deny(`hook command denied before spawn: ${(error as Error).message}`);
  }

  if (contained) {
    auditLocalStart("stdio");
    return await runContainedHook({ holder: contained, stdinJson, timeoutMs, abortSignal, hookId: runnable.id, deny,
      outcome: (observed) => hookOutcome(forensics, deny, { ...observed, timeoutMs, hookId: runnable.id,
        hookType: runnable.hookType, durationMs: Date.now() - start }) });
  }

  const startHook = (onSpawn?: (child: ChildProcess) => void): ChildProcess => {
    const executable = ordinaryExecutable ?? (/[\\/]/u.test(spawnCmd) ? spawnCmd : resolveHostProgram(spawnCmd, spawnEnv));
    admitHook?.();
    const create = () => {
      if (!userHook && isPosixExtensionConfinementForcedAtBoot()) assertExtensionStartAllowed();
      if (attempt) {
        assertExtensionStartAllowed(ordinaryExtensionStart ? { start: { ...ordinaryExtensionStart, spend: true } } : undefined);
      }
      return spawnManaged(
        executable, spawnArgs,
        { cwd, env: spawnEnv, stdio: ["pipe", "pipe", "pipe"], detached: hostPlatform.spawn.detached },
        { label: "hook:script" }, onSpawn,
      );
    };
    const child = attempt ? attempt.createChild("legacy", create) : create();
    auditLocalStart("stdio");
    return child;
  };
  if (hookResources) {
    return await runPosixHook({ start: startHook, stdinJson, timeoutMs, abortSignal, hookId: runnable.id, deny,
      resources: hookResources,
      outcome: (observed) => hookOutcome(forensics, deny, { ...observed, timeoutMs, hookId: runnable.id,
        hookType: runnable.hookType, durationMs: Date.now() - start }) });
  }

  return await new Promise<ScriptHookInvocationResult>((resolve) => {
    let child: ChildProcess;
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timeoutFallback: ReturnType<typeof setTimeout> | undefined;

    const onAbort = (): void => {
      if (settled) return;
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(timeoutFallback);
      if (child !== undefined) void stopHookChild(child, "hook caller aborted");
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    try {
      child = startHook();
    } catch (error) {
      abortSignal?.removeEventListener("abort", onAbort);
      settlePreparedResources();
      resolve(deny(`hook spawn error: ${(error as Error).message}`));
      return;
    }
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutCapped = false;

    child.stdout?.on("data", (c: Buffer) => {
      stdoutBytes += c.byteLength;
      if (stdoutBytes > MAX_HOOK_STDOUT_BYTES) {
        if (!stdoutCapped) {
          stdoutCapped = true;
          stdoutChunks.push(c.subarray(0, Math.max(0, MAX_HOOK_STDOUT_BYTES - (stdoutBytes - c.byteLength))));
        }
        return;
      }
      stdoutChunks.push(c);
    });
    let stderrBytes = 0;
    child.stderr?.on("data", (c: Buffer) => {
      const remaining = MAX_HOOK_STDOUT_BYTES - stderrBytes;
      if (remaining <= 0) return;
      const captured = c.subarray(0, remaining);
      stderrChunks.push(captured);
      stderrBytes += captured.byteLength;
    });
    child.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE") return;
      log.warn("hook stdin error: %s (%s)", runnable.id, err.message);
    });

    const finish = (code: number | null, signal?: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      settlePreparedResources();
      if (timer) clearTimeout(timer);
      if (timeoutFallback) clearTimeout(timeoutFallback);
      abortSignal?.removeEventListener("abort", onAbort);
      const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
      const stderr = Buffer.concat(stderrChunks).toString("utf-8");
      resolve(hookOutcome(forensics, deny, { code, signal, stdout, stderr, stdoutCapped, timedOut, cancelled,
        timeoutMs, hookId: runnable.id, hookType: runnable.hookType, durationMs: Date.now() - start }));
    };

    timer = setTimeout(() => {
      timedOut = true;
      void stopHookChild(child, "hook timeout");
      timeoutFallback = setTimeout(() => {
        finish(child.exitCode);
      }, 1000);
    }, timeoutMs);

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      void Promise.resolve().then(() => finish(code, signal));
    });

    child.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      settlePreparedResources();
      if (timer) clearTimeout(timer);
      if (timeoutFallback) clearTimeout(timeoutFallback);
      abortSignal?.removeEventListener("abort", onAbort);
      resolve({
        ...forensics,
        decision: "deny",
        reason: `hook spawn error: ${err.message}`,
        rawStdout: "",
        timedOut: false,
        durationMs: Date.now() - start,
      });
    });

    if (cancelled || abortSignal?.aborted) {
      onAbort();
      return;
    }

    try {
      child.stdin?.write(stdinJson);
      child.stdin?.end();
    } catch (err) {
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
      void stopHookChild(child, "hook stdin write failed");
      settlePreparedResources();
      resolve({
        ...forensics,
        decision: "deny",
        reason: `failed to serialise hook payload: ${(err as Error).message}`,
        rawStdout: "",
        timedOut: false,
        durationMs: Date.now() - start,
      });
    }
  });
  } finally {
    attempt?.abandon();
    disposeCommandWorkingDirectory?.();
  }
}

async function observeHookRelease(release: Promise<void>): Promise<"released" | "pending"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([release.then(() => "released" as const), new Promise<"pending">((resolvePending) => {
      timer = setTimeout(() => resolvePending("pending"), containerHolderStopMs());
    })]);
  } finally { clearTimeout(timer); }
}

async function stopPreparedHolder(holder: MxcBundledHolder | WindowsExtensionJobHolder, hookId: string): Promise<void> {
  try {
    if (await observeHookRelease(holder.release()) === "pending") log.warn("hook holder cleanup pending: %s", hookId);
  } catch (error) {
    log.warn("hook holder termination unverified: %s (%s)", hookId, (error as Error).message);
  }
}

type HookResultForensics = Pick<ScriptHookInvocationResult, "hookPath" | "hookType" | "source" | "commandIdentity" | "pluginOwner">;
type HookDeny = (reason: string, extra?: Partial<ScriptHookInvocationResult>) => ScriptHookInvocationResult;

interface ObservedHookRun {
  readonly code: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutCapped: boolean;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
}

/** The verdict of a finished hook process, the same for every route: cancel, timeout, non-zero exit (exit 2 feeds stderr
 * back as the block reason) and malformed output deny; valid decision JSON decides. */
function hookOutcome(forensics: HookResultForensics, deny: HookDeny, run: ObservedHookRun & {
  readonly timeoutMs: number; readonly hookId: string; readonly hookType: HookEvent; readonly durationMs: number;
}): ScriptHookInvocationResult {
  const { code, signal, stdout, stderr, durationMs } = run;
  if (run.cancelled) return deny("Hook execution cancelled", { rawStdout: stdout, exitCode: code ?? undefined });
  if (run.timedOut) {
    log.warn("hook timeout: %s (%dms)", run.hookId, run.timeoutMs);
    return { ...forensics, decision: "deny", reason: `hook timed out after ${run.timeoutMs}ms`, rawStdout: stdout,
      exitCode: code ?? undefined, timedOut: true, durationMs };
  }
  if (code !== 0) {
    // Fail-safe: non-zero exit → deny. Stderr surfaces the cause.
    const tail = stderr.trim() || (signal ? `terminated by ${signal}` : `exit ${code}`);
    return { ...forensics, decision: "deny",
      reason: code === 2 ? `hook blocked (exit 2): ${tail}` : `hook exited non-zero (${code}): ${tail}`,
      rawStdout: stdout, exitCode: code ?? undefined, timedOut: false, durationMs,
      ...(code === 2 ? { blockFeedback: tail } : {}) };
  }
  const parsed = run.stdoutCapped ? null : parseHookStdout(stdout, run.hookType);
  if (!parsed) {
    return { ...forensics, decision: "deny",
      reason: run.stdoutCapped ? "hook stdout exceeded capture limit" : "hook stdout not valid decision JSON",
      rawStdout: stdout, exitCode: code, timedOut: false, durationMs };
  }
  return { ...forensics, decision: parsed.action, reason: parsed.reason, rawStdout: stdout, exitCode: code,
    timedOut: false, durationMs, ...(parsed.block ? { blockFeedback: parsed.reason } : {}),
    ...(parsed.additionalContext === undefined ? {} : { additionalContext: parsed.additionalContext }),
    ...(parsed.updatedInput === undefined ? {} : { updatedInput: parsed.updatedInput }) };
}

/** A stable reason code, when the refusal has one, so the deny names it. A localized container refusal already ends
 * with its code, so it is not repeated. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string") return "";
  return (error as Error).message?.endsWith(`(${code})`) ? "" : ` (${code})`;
}

/** Bounded capture shared by both output streams. */
function captureBounded(stream: NodeJS.ReadableStream): { text(): string; capped(): boolean } {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let capped = false;
  stream.on("data", (chunk: Buffer) => {
    const remaining = MAX_HOOK_STDOUT_BYTES - bytes;
    if (chunk.byteLength > remaining) capped = true;
    if (remaining <= 0) return;
    const kept = chunk.subarray(0, remaining);
    chunks.push(kept);
    bytes += kept.byteLength;
  });
  return { text: () => Buffer.concat(chunks).toString("utf-8"), capped: () => capped };
}

/** A failed release step is logged, as on main, and the verdict stands; the owner's refusal still throws. */
function logReleaseFailure(hookId: string): (error: unknown) => void {
  return (error) => {
    if (error instanceof ManagedExitUnconfirmedError) throw error;
    log.warn("hook sandbox release failed: %s (%s)", hookId, (error as Error).message);
  };
}

async function runPosixHook(input: {
  readonly start: (onSpawn: (child: ChildProcess) => void) => ChildProcess;
  readonly stdinJson: string;
  readonly timeoutMs: number;
  readonly abortSignal?: AbortSignal;
  readonly hookId: string;
  readonly deny: HookDeny;
  readonly resources: ManagedResources;
  readonly outcome: (observed: ObservedHookRun) => ScriptHookInvocationResult;
}): Promise<ScriptHookInvocationResult> {
  let owned: { child: ChildProcess; exit: ReturnType<typeof observeManagedProcessGroup> } | undefined;
  let stopReason: string | undefined;
  let fault: string | undefined;
  let cancelled = false;
  let timedOut = false;
  let waitingForGroup = false;
  const stopping = new AbortController();
  const requestStop = (reason: string): void => {
    if (stopReason !== undefined) return;
    stopReason = reason;
    if (waitingForGroup && owned) void forceKillManagedChildProcess(owned.child, reason);
    stopping.abort();
  };
  const onAbort = (): void => { cancelled = true; requestStop("hook caller aborted"); };
  input.abortSignal?.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stdout: ReturnType<typeof captureBounded> | undefined;
  let stderr: ReturnType<typeof captureBounded> | undefined;
  try {
    try {
      input.abortSignal?.throwIfAborted();
      input.start(child => {
        owned = { child, exit: observeManagedProcessGroup(child, input.resources) };
        child.on("error", (error: Error) => {
          fault ??= `hook process error: ${error.message}`;
          requestStop("hook process error");
        });
        if (child.stdout) stdout = captureBounded(child.stdout);
        if (child.stderr) stderr = captureBounded(child.stderr);
        child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "EPIPE") log.warn("hook stdin error: %s (%s)", input.hookId, error.message);
        });
      });
    } catch (error) {
      fault = `hook spawn error: ${(error as Error).message}`;
      requestStop("hook spawn error");
    }
    if (input.abortSignal?.aborted) onAbort();
    if (owned === undefined) {
      await abandonManagedLaunch(input.resources).catch(logReleaseFailure(input.hookId));
      return input.deny(cancelled ? "Hook execution cancelled" : fault ?? "Hook launch failed.");
    }
    const { child, exit } = owned;
    if (stopReason === undefined) {
      timer = setTimeout(() => { timedOut = true; requestStop("hook timeout"); }, input.timeoutMs);
      try {
        child.stdin?.write(input.stdinJson);
        child.stdin?.end();
      } catch (error) {
        fault = `failed to serialise hook payload: ${(error as Error).message}`;
        requestStop("hook stdin write failed");
      }
    }
    await exit.wait(stopping.signal).catch((error: unknown) => {
      if (!stopping.signal.aborted) throw error;
    });
    clearTimeout(timer);
    waitingForGroup = true;
    const proof = await exit.confirmExit(stopReason);
    if (!proof) {
      return input.deny(t("be_scriptHookRunner.terminationUnverified", { code: "hook-termination-unverified" }));
    }
    const { code, signal } = await exit.wait();
    await releaseManagedResources(input.resources, proof).catch(logReleaseFailure(input.hookId));
    if (fault) return input.deny(fault);
    if (await sandboxTargetSetupFailed(child)) return input.deny(t("be_scriptHookRunner.sandboxEnvironmentSetupFailed"));
    return input.outcome({ code, signal, cancelled, timedOut, stdout: stdout?.text() ?? "", stderr: stderr?.text() ?? "",
      stdoutCapped: stdout?.capped() ?? false });
  } finally {
    clearTimeout(timer);
    input.abortSignal?.removeEventListener("abort", onAbort);
  }
}

/** A contained hook: JSON in on native stdin, bounded stdout/stderr, status from completion. Timeout and cancellation
 * dispose the container; the verdict waits for verified termination, and an unverified one denies with the lease kept. */
async function runContainedHook(input: {
  readonly holder: MxcBundledHolder | WindowsExtensionJobHolder;
  readonly stdinJson: string;
  readonly timeoutMs: number;
  readonly abortSignal?: AbortSignal;
  readonly hookId: string;
  readonly deny: HookDeny;
  readonly outcome: (observed: ObservedHookRun) => ScriptHookInvocationResult;
}): Promise<ScriptHookInvocationResult> {
  const { holder, deny } = input;
  const owned = holder.process;
  // Attach every stream before awaiting completion.
  const stdout = captureBounded(owned.stdout);
  const stderr = captureBounded(owned.stderr);
  const stdoutEnded = new Promise<void>((resolveEnded) => {
    owned.stdout.once("end", resolveEnded);
    owned.stdout.once("close", resolveEnded);
  });
  owned.stdin.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") log.warn("hook stdin error: %s (%s)", input.hookId, err.message);
  });
  let timedOut = false;
  let cancelled = false;
  let releasing: Promise<void> | undefined;
  const releaseOnce = () => releasing ??= holder.release();
  const stop = (): void => { void releaseOnce().catch(() => {}); };
  const timer = setTimeout(() => { timedOut = true; stop(); }, input.timeoutMs);
  let settleCancelled!: (result: "cancelled") => void;
  const cancellation = new Promise<"cancelled">((resolveCancelled) => { settleCancelled = resolveCancelled; });
  const onAbort = (): void => { cancelled = true; stop(); settleCancelled("cancelled"); };
  input.abortSignal?.addEventListener("abort", onAbort, { once: true });
  if (input.abortSignal?.aborted) onAbort();
  let writeError: Error | undefined;
  try {
    if (!cancelled) {
      owned.stdin.write(input.stdinJson);
      owned.stdin.end();
    }
  } catch (error) {
    writeError = error as Error;
    stop();
  }
  let code: number | null = null;
  let fault: unknown;
  // The hook's own timeout disposes the container; disposal itself is bounded by the process-tree kill budget. Past
  // both, completion has not settled: deny instead of waiting on it, and leave the holder to its lifetime owner.
  const settleBudgetMs = input.timeoutMs + containerHolderStopMs();
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  const unsettled = new Promise<"unsettled">((resolveUnsettled) => {
    settleTimer = setTimeout(() => resolveUnsettled("unsettled"), settleBudgetMs);
  });
  try {
    const result = await Promise.race([owned.completion, unsettled, cancellation]);
    if (result === "cancelled") {
      await observeHookRelease(releaseOnce()).catch(() => {});
      return deny("Hook execution cancelled");
    }
    if (result === "unsettled") {
      stop();
      return deny(t("be_scriptHookRunner.containedSettleDeadline", { ms: settleBudgetMs, code: "hook-settle-deadline" }),
        { rawStdout: stdout.text(), timedOut: true });
    }
    code = result.exitCode;
    if (result.timedOut) timedOut = true;
  } catch (error) {
    fault = error;
  } finally {
    clearTimeout(timer);
    clearTimeout(settleTimer);
    input.abortSignal?.removeEventListener("abort", onAbort);
  }
  await Promise.race([stdoutEnded, new Promise<void>((resolveLate) => setTimeout(resolveLate, 1_000).unref())]);
  try {
    if (await observeHookRelease(releaseOnce()) === "pending") {
      return deny(t("be_scriptHookRunner.containedSettleDeadline", { ms: containerHolderStopMs(), code: "hook-settle-deadline" }),
        { rawStdout: stdout.text(), timedOut });
    }
  } catch (error) {
    return deny(t("be_scriptHookRunner.containedTerminationUnverified", { detail: (error as Error).message, code: "hook-termination-unverified" }),
      { rawStdout: stdout.text(), timedOut });
  }
  if (writeError) return deny(`failed to serialise hook payload: ${writeError.message}`);
  if (fault !== undefined && !timedOut && !cancelled) return deny(`hook process stream fault: ${(fault as Error).message}`);
  return input.outcome({ code, stdout: stdout.text(), stderr: stderr.text(), stdoutCapped: stdout.capped(), timedOut, cancelled });
}

function normalizeRunnable(hook: DiscoveredHook | RunnableHook): RunnableHook {
  if (Array.isArray((hook as RunnableHook).command)) {
    return hook as RunnableHook;
  }
  return runnableFromDiscovered(hook as DiscoveredHook);
}

function shellEnvAssignments(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${shellQuote(value)}`)
    .join(" ");
}

// Unknown controls fail closed; only tool admission events can replace input.
export function parseHookStdout(stdout: string, event?: HookEvent): ScriptHookStdout | null {
  const trimmed = stdout.trim();
  if (!trimmed) return event === undefined ? null : { action: "allow", reason: "hook completed" };
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const slice = trimmed.slice(start, end + 1);
  let parsed: unknown;
  try { parsed = JSON.parse(slice); } catch { return null; }
  if (!isRecord(parsed)) return null;
  const canMutate = event === "pre" || event === "perm";
  const influences = (value: Record<string, unknown>): Pick<ScriptHookStdout, "additionalContext" | "updatedInput"> | null => {
    if (value.additionalContext !== undefined && (event === undefined || typeof value.additionalContext !== "string")) return null;
    if (value.updatedInput !== undefined && (!canMutate || !isRecord(value.updatedInput))) return null;
    return { ...(typeof value.additionalContext === "string" ? { additionalContext: value.additionalContext.slice(0, MAX_HOOK_CONTEXT_CHARS) } : {}),
      ...(isRecord(value.updatedInput) ? { updatedInput: value.updatedInput } : {}) };
  };
  if (event === undefined || "action" in parsed) {
    if (parsed.action !== "allow" && parsed.action !== "deny" && !(canMutate && parsed.action === "modify")) return null;
    if (typeof parsed.reason !== "string") return null;
    if (["decision", "hookSpecificOutput", "continue", "stopReason", "updatedPermissions", "permissionDecision",
      "suppressOutput", "systemMessage", "async", "asyncTimeout"].some((key) => key in parsed)) return null;
    const influence = influences(parsed);
    if (!influence || parsed.action === "modify" && influence.updatedInput === undefined || parsed.action === "deny" && influence.updatedInput !== undefined) return null;
    return { action: parsed.action === "deny" ? "deny" : "allow", reason: parsed.reason.slice(0, 280), ...influence };
  }
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/u.exec(trimmed);
  if ((fenced?.[1].trim() ?? trimmed) !== slice) return null;
  if (Object.keys(parsed).some((key) => !["decision", "reason", "continue", "stopReason", "hookSpecificOutput"].includes(key))) return null;
  if (parsed.reason !== undefined && typeof parsed.reason !== "string") return null;
  if (parsed.stopReason !== undefined && typeof parsed.stopReason !== "string") return null;
  if (parsed.continue !== undefined && typeof parsed.continue !== "boolean") return null;
  let blocked = parsed.continue === false;
  let reason = parsed.stopReason ?? parsed.reason ?? "hook completed";
  if (parsed.decision !== undefined) {
    if (parsed.decision !== "block" && parsed.decision !== "allow") return null;
    if (parsed.decision === "block") { blocked = true; reason = parsed.reason ?? "hook blocked"; }
  }
  let influence: Pick<ScriptHookStdout, "additionalContext" | "updatedInput"> = {};
  if (parsed.hookSpecificOutput !== undefined) {
    const specific = parsed.hookSpecificOutput;
    if (!isRecord(specific) || specific.hookEventName !== hookEventName(event)) return null;
    const extra = influences(specific);
    if (!extra) return null;
    influence = extra;
    if (event === "pre") {
      if (Object.keys(specific).some((key) => !["hookEventName", "permissionDecision", "permissionDecisionReason", "additionalContext", "updatedInput"].includes(key))) return null;
      if (specific.permissionDecision !== undefined && specific.permissionDecision !== "allow" && specific.permissionDecision !== "deny") return null;
      if (specific.permissionDecisionReason !== undefined && typeof specific.permissionDecisionReason !== "string") return null;
      if (specific.permissionDecision === "deny") { blocked = true; reason = specific.permissionDecisionReason ?? "hook denied tool use"; }
      if (specific.updatedInput !== undefined && specific.permissionDecision !== "allow") return null;
    } else if (event === "perm") {
      if (Object.keys(specific).some((key) => !["hookEventName", "decision", "additionalContext", "updatedInput"].includes(key))) return null;
      const decision = specific.decision;
      if (decision !== undefined) {
        if (!isRecord(decision) || decision.behavior !== "allow" && decision.behavior !== "deny") return null;
        if (Object.keys(decision).some((key) => !["behavior", "message", "updatedInput"].includes(key))) return null;
        if (decision.message !== undefined && typeof decision.message !== "string") return null;
        if (decision.behavior === "deny") { blocked = true; reason = decision.message ?? "hook denied permission request"; }
        if (decision.updatedInput !== undefined) {
          if (specific.updatedInput !== undefined || decision.behavior !== "allow" || !isRecord(decision.updatedInput)) return null;
          influence.updatedInput = decision.updatedInput;
        }
      }
      if (influence.updatedInput !== undefined && (!isRecord(decision) || decision.behavior !== "allow")) return null;
    } else if (Object.keys(specific).some((key) => !["hookEventName", "additionalContext"].includes(key))) return null;
  }
  if (blocked && influence.updatedInput !== undefined) return null;
  const block = parsed.decision === "block" && parsed.continue !== false;
  return { action: blocked ? "deny" : "allow", reason: String(reason), ...(block ? { block: true as const } : {}), ...influence };
}

// Preserve caller order and stop at the first denial; later hooks must not execute or override it.
export async function runHookChain(
  hooks: Array<DiscoveredHook | RunnableHook>,
  payload: ScriptHookStdin,
  options: RunOneHookOptions = {},
): Promise<{
  decision: "allow" | "deny";
  reason: string;
  results: ScriptHookInvocationResult[];
  updatedInput?: Record<string, unknown>;
}> {
  const results: ScriptHookInvocationResult[] = [];
  let updatedInput: Record<string, unknown> | undefined;
  for (const hook of hooks) {
    const currentPayload = updatedInput && "input" in payload ? { ...payload, input: updatedInput } : payload;
    const r = await runOneHookScript(hook, currentPayload, options);
    results.push(r);
    if (r.updatedInput) updatedInput = r.updatedInput;
    if (r.decision === "deny") {
      const label = identityLabel(hook);
      return { decision: "deny", reason: `${label}: ${r.reason}`, results };
    }
  }
  return {
    decision: "allow",
    reason: hooks.length === 0 ? "no hooks" : `${hooks.length} hook(s) allowed`,
    results,
    ...(updatedInput ? { updatedInput } : {}),
  };
}

function identityLabel(hook: DiscoveredHook | RunnableHook): string {
  if (Array.isArray((hook as RunnableHook).command)) {
    return (hook as RunnableHook).id;
  }
  return (hook as DiscoveredHook).fileName;
}
