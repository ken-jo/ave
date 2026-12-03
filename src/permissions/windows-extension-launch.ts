import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { readFileSync } from "node:fs";
import { logPermissionEvent, permissionLogDigestId, permissionLogId } from "../lib/permission-log.js";
import type { SecretStore } from "../lib/protected-secret-store.js";
import { resolveWindowsJobLauncher } from "../main/windows-job-launcher.js";
import { assertManagedChildProcessAdmissionOpen } from "../main/managed-child-processes.js";
import { explicitMcpScriptArgument } from "../mcp/portable-launcher.js";
import { getAveHomePrivacyFailure } from "../shared/ave-home.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { isCredentialKey, maskSensitiveData, scrubDiagnosticSecrets } from "../shared/dlp.js";
import { sessionAuthorityWithheld, turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { readWindowsDacls } from "../shared/windows-path-facts.js";
import { stripExtendedPathPrefix } from "./sandbox-path-spelling.js";
import { admitWindowsLookupPaths } from "./admitted-obligation.js";
import { authorizeTrustedWindowsStart, getTrustedWindowsRetry, trustedWindowsDesktopOwner, TrustedWindowsDesktopRequiredError, type ExtensionStartUnconfinedCause } from "./extension-start-consent.js";
import { MxcProcessCleanupError, MxcProcessContractError, MxcProtectedNameLimitationError, type ProtectedNameScope } from "./mxc-extension-errors.js";
import { resolveMxcExtensionSupervisor } from "./mxc-extension-process.js";
import { protectedNameScopeIsCurrent } from "./mxc-ranked-holder-filesystem.js";
import { getUserReadDenies, getUserWriteDenies, isWindowsExtensionAccountConfinementActive, userReadDenyCovering } from "./asrt-sandbox.js";
import { canonicalizePathForMatch } from "./sensitive-paths.js";
import type { WindowsPlatformIncompatibilityCode } from "./mxc-windows.js";
import { getExtensionBackendPlan, getSandboxGeneration, getSandboxGenerationForMcpHandoff, getWindowsSandboxSubstrate } from "./sandbox-capability.js";
import { getWindowsContainerBackendLossEpoch, WINDOWS_BACKEND_EVIDENCE } from "./windows-confinement-evidence.js";
import { getMxcExtensionReleaseGateState } from "./windows-extension-release-gate.js";
import { INTERPRETERS, PACKAGE_RUNNERS, programName, SHELLS, WRAPPERS } from "./rules/shell-prefix-values.js";
import type { WindowsExtensionAttempt } from "./windows-extension-lifecycle.js";
import { startWindowsExtensionJob, type WindowsExtensionJob } from "./windows-extension-job.js";
import { fingerprintWindowsExtensionEnvironment, prepareWindowsExtensionTrustStorage, sealWindowsExtensionDefinition, windowsExtensionFingerprintKey, WindowsExtensionTrust, type ExactLaunchDefinition, type WindowsLaunchPathIdentity } from "./windows-extension-trust.js";

export type TrustedHostCause =
  | { readonly kind: "verified-mxc-limitation"; readonly code: "writable-deny-ancestor"; readonly scope: ProtectedNameScope }
  | { readonly kind: "unsupported-isolation-backend"; readonly code: WindowsPlatformIncompatibilityCode };

type WindowsExtensionRefusal = "live-deny" | "isolation-required" | "ineligible-host-start" | "backend-unverified";

export type WindowsExtensionAdmission<PreparedMxcStart, PreparedAccountStart, ExactLaunchDefinition> =
  | { readonly route: "mxc"; readonly plan: PreparedMxcStart }
  | { readonly route: "srt-win"; readonly plan: PreparedAccountStart }
  | { readonly route: "ordinary-windows"; readonly cause: TrustedHostCause; readonly definition: ExactLaunchDefinition }
  | { readonly route: "legacy-u2"; readonly cause: ExtensionStartUnconfinedCause }
  | { readonly route: "deny"; readonly cause: WindowsExtensionRefusal };

type BackendAdmission<PreparedMxcStart, PreparedAccountStart> =
  | { readonly kind: "mxc"; readonly plan: PreparedMxcStart }
  | { readonly kind: "srt-win"; readonly plan: PreparedAccountStart }
  | { readonly kind: "unsupported"; readonly cause: Extract<TrustedHostCause, { kind: "unsupported-isolation-backend" }>; readonly current: boolean; readonly helperHealthy: boolean }
  | { readonly kind: "mxc-limitation"; readonly cause: Extract<TrustedHostCause, { kind: "verified-mxc-limitation" }>; readonly current: boolean; readonly helperHealthy: boolean }
  | { readonly kind: "legacy-u2"; readonly cause: ExtensionStartUnconfinedCause }
  | { readonly kind: "refused" };

export interface WindowsExtensionAdmissionInput<PreparedMxcStart, PreparedAccountStart, ExactLaunchDefinition> {
  readonly definition: ExactLaunchDefinition;
  readonly ownerPresent: boolean;
  readonly origin: "local-desktop" | "headless" | "scheduled" | "remote" | "unattended";
  readonly isolation: "required" | "optional";
  readonly component: "plugin-child" | "mcp-stdio" | "plugin-hook" | "worker" | "process-kind";
  readonly confinedAncestor: boolean;
  readonly liveDeny: boolean;
  readonly backend: BackendAdmission<PreparedMxcStart, PreparedAccountStart>;
}

/** H → F in docs/architecture/permission-decision-tree.md. A typed F limitation has no legacy U2 exit. */
export function admitWindowsExtensionStart<PreparedMxcStart, PreparedAccountStart, ExactLaunchDefinition>(
  input: WindowsExtensionAdmissionInput<PreparedMxcStart, PreparedAccountStart, ExactLaunchDefinition>,
): WindowsExtensionAdmission<PreparedMxcStart, PreparedAccountStart, ExactLaunchDefinition> {
  const { backend } = input;
  if (input.liveDeny) return { route: "deny", cause: "live-deny" };
  if (backend.kind === "mxc") return { route: "mxc", plan: backend.plan };
  if (backend.kind === "srt-win") return { route: "srt-win", plan: backend.plan };
  if (input.isolation === "required" || input.confinedAncestor) return { route: "deny", cause: "isolation-required" };
  if (backend.kind === "legacy-u2") return { route: "legacy-u2", cause: backend.cause };
  if (backend.kind === "refused" || !backend.current || !backend.helperHealthy) return { route: "deny", cause: "backend-unverified" };
  // Eligibility and the reason code are part of the exact trust decision.
  // See docs/design/windows-extension-policy-contract.md#trusted-windows-host-launch and docs/design/windows-extensions-mxc.md.
  if (!input.ownerPresent || input.origin !== "local-desktop" || input.component === "worker" || input.component === "process-kind") {
    return { route: "deny", cause: "ineligible-host-start" };
  }
  return { route: "ordinary-windows", cause: backend.cause, definition: input.definition };
}

interface WindowsExtensionDesktop {
  readonly secrets: () => Promise<SecretStore>;
  readonly surface: (sessionId: string) => object | undefined;
  readonly policyEpoch: () => string;
}

let desktop: WindowsExtensionDesktop | undefined;
const trust = new WindowsExtensionTrust();
const pendingStarts = new Set<string>();
const ownedStarts = new Set<string>();
const quarantinedStarts = new Set<string>();

export function windowsExtensionJobKey(kind: ExactLaunchDefinition["kind"], owner: string | null, component: string): string {
  return JSON.stringify([kind, owner, component]);
}

/** Every Windows extension route crosses this barrier before choosing a backend. */
export function assertWindowsExtensionStartAvailable(jobKey: string, retiringIncumbent = false): void {
  if (process.platform === "win32" && (pendingStarts.has(jobKey) || quarantinedStarts.has(jobKey)
    || (ownedStarts.has(jobKey) && !retiringIncumbent))) throw refusal();
}

export function revokeWindowsExtensionTrust(): void {
  trust.revokeAll();
}

export function configureWindowsExtensionDesktop(value: WindowsExtensionDesktop): void {
  desktop = value;
}

/** Only a host-verified local desktop gesture can supply this context. */
export function runWithWindowsExtensionDesktopOwner<T>(sessionId: string, signal: AbortSignal | undefined, start: () => T): T {
  if (process.platform !== "win32") return start();
  return trustedWindowsDesktopOwner.run({ sessionId, ...(signal === undefined ? {} : { signal }) }, start);
}

class WindowsExtensionPlatformRefusedError extends MxcProcessContractError {
  constructor(readonly code: WindowsPlatformIncompatibilityCode) {
    super(`Windows extension start was refused (${code})`);
    this.name = "WindowsExtensionPlatformRefusedError";
  }
}

export function windowsExtensionPlatformCandidate(options?: { readonly refuseIneligible?: true }): boolean {
  const support = process.platform === "win32" ? getWindowsSandboxSubstrate()?.mxc : undefined;
  // Boot publishes this marker only after the probe confirms both backend and base API absence.
  if (support?.state !== "unavailable" || support.containerBackendAbsent !== true) return false;
  if (windowsExtensionBackendAllowsHost(false)) return true;
  if (options?.refuseIneligible && !isWindowsExtensionAccountConfinementActive()) {
    throw new WindowsExtensionPlatformRefusedError("mxc-base-container-unavailable");
  }
  return false;
}

function windowsExtensionBackendAllowsHost(hasLimitation: boolean): boolean {
  const plan = getExtensionBackendPlan();
  const releaseState = getMxcExtensionReleaseGateState()?.state;
  if (!plan || releaseState === "unavailable"
    || plan.readiness === "checking" || plan.readiness === "rejected" || plan.reason === "ancestor-already-admitted") return false;
  return hasLimitation
    ? plan.selectedBackend === "mxc" && plan.readiness === "ready"
    : releaseState === "available" && plan.selectedBackend === "none" && (plan.readiness === "unavailable" || plan.readiness === "off");
}

function windowsExtensionContainerReady(): boolean {
  const plan = getExtensionBackendPlan();
  return plan?.selectedBackend === "mxc" && plan.readiness === "ready"
    && getMxcExtensionReleaseGateState()?.state !== "unavailable";
}

function refusal(): MxcProcessContractError {
  return new MxcProcessContractError("Trusted Windows extension start was refused");
}

function displayArguments(args: readonly string[], display: (value: string) => string): string[] {
  let redactNext = false;
  return args.map(argument => {
    if (redactNext) {
      redactNext = false;
      return "[redacted]";
    }
    const option = /^((?:--?|\/)[\w.-]+)([=:])?/u.exec(argument);
    if (!option || (!option[2] && option[0] !== argument)) return display(argument);
    const key = option[1]!;
    if (!isCredentialKey(key) && !/authorization|passphrase/iu.test(key)) return display(argument);
    redactNext = option[2] === undefined;
    return redactNext ? display(key) : `${key}=[redacted]`;
  });
}

export interface WindowsExtensionProject {
  readonly id: string;
  readonly root: string;
}

interface WindowsExtensionStart {
  readonly kind: ExactLaunchDefinition["kind"];
  readonly componentId: string;
  readonly jobKey?: string;
  readonly attempt?: WindowsExtensionAttempt;
  readonly waitingKey?: string;
  readonly source: string;
  readonly generation: string;
  readonly project?: WindowsExtensionProject;
  readonly command: string;
  readonly args: readonly string[];
  readonly scripts?: readonly string[];
  readonly bootstrapArchive?: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly hookInvocation?: { readonly sessionId: string; readonly environmentConfiguration: Readonly<Record<string, string>> };
  readonly isolation?: "optional" | "required";
  readonly confinedAncestor?: boolean;
  readonly signal?: AbortSignal;
  readonly assertDenyRules?: () => void;
  readonly assertCurrent: () => void;
  readonly assertPackageCurrent?: () => void;
  readonly retireIncumbent?: () => Promise<void>;
  readonly assertCredentialCurrent?: () => Promise<void>;
  readonly limitation?: MxcProtectedNameLimitationError;
}

function currentWindowsOwner(path: string): string {
  const [facts] = readWindowsDacls([path]);
  if (!facts?.exists || !facts.currentUserSid || facts.elevated) throw refusal();
  return facts.currentUserSid;
}

export function captureWindowsLaunchPath(path: string, kind: "file" | "dir"): WindowsLaunchPathIdentity {
  if (process.platform !== "win32" || !win32.isAbsolute(path)) throw refusal();
  const entry = admitWindowsLookupPaths([path], "mxc-launch").get(path);
  if (entry?.kind !== kind || entry.identity === null) throw refusal();
  const target = win32.normalize(stripExtendedPathPrefix(entry.target));
  if (!/^[A-Za-z]:\\/u.test(target)) throw refusal();
  return { path: target === win32.parse(target).root ? target : target.replace(/\\+$/u, ""), ...entry.identity };
}

function fileDefinition(path: string, requirePhysicalSpelling = false): ExactLaunchDefinition["image"] {
  const identity = captureWindowsLaunchPath(path, "file");
  if (requirePhysicalSpelling && win32.normalize(stripExtendedPathPrefix(path)).toUpperCase() !== identity.path.toUpperCase()) throw refusal();
  const digest = createHash("sha256").update(readFileSync(identity.path)).digest("hex");
  if (canonicalStringify(captureWindowsLaunchPath(path, "file")) !== canonicalStringify(identity)) throw refusal();
  return { ...identity, digest };
}

const WINDOWS_MCP_CODE_RUNNERS = new Set([
  ...SHELLS, ...INTERPRETERS, ...WRAPPERS, ...PACKAGE_RUNNERS,
  "py", "pyw", "uv", "java", "javaw", "dotnet", "cscript", "wscript", "mshta", "rundll32", "regsvr32",
].map(name => name.toLowerCase()));

// Skip only startup flags that take no operand and preserve direct script execution.
const NODE_MCP_STARTUP_FLAGS = new Set(["--no-warnings", "--no-deprecation", "--trace-warnings", "--trace-deprecation", "--enable-source-maps"]);
const PYTHON_MCP_STARTUP_FLAGS = new Set(["-B", "-E", "-I", "-O", "-OO", "-P", "-q", "-s", "-S", "-u", "-v"]);
const RUBY_MCP_STARTUP_FLAGS = new Set(["-w", "-W0", "-W1", "-W2", "--disable-gems"]);

class McpEntryScriptUnidentifiedError extends MxcProcessContractError {
  readonly code = "mcp-entry-script-unidentified";

  constructor() {
    super("Cannot identify the MCP entry script");
    this.name = "McpEntryScriptUnidentifiedError";
  }
}

/** A direct image has no script operands to seal. A code runner requires a resolved script. */
function reviewedWindowsMcpScripts(command: string, args: readonly string[], cwd: string, assertPathsAllowed: (paths: readonly string[]) => void): ExactLaunchDefinition["scripts"] {
  const executable = win32.basename(command).toLowerCase();
  const image = programName(executable);
  let script: string | undefined;
  if (/^(?:node|nodejs|python(?:3(?:\.\d+)?)?|ruby)$/u.test(image)) {
    const flags = image.startsWith("python") ? PYTHON_MCP_STARTUP_FLAGS
      : image === "ruby" ? RUBY_MCP_STARTUP_FLAGS : NODE_MCP_STARTUP_FLAGS;
    const index = args.findIndex(arg => !flags.has(arg));
    if (index >= 0) script = args[index] === "--" ? args[index + 1] : args[index];
  } else if (image === "bun") {
    script = explicitMcpScriptArgument(args, "windows-runtime");
  } else if (image === "powershell" || image === "pwsh") {
    const index = args.findIndex(arg => !/^-(?:noprofile|nologo|noninteractive)$/iu.test(arg));
    const option = index < 0 ? undefined : /^-file(?::(.+))?$/iu.exec(args[index] ?? "");
    if (option) script = option[1] ?? args[index + 1];
  } else if (executable.endsWith(".exe") && !WINDOWS_MCP_CODE_RUNNERS.has(image) && !/^pythonw?(?:\d+(?:\.\d+)*)?$/u.test(image)) {
    return [];
  }
  if (!script || script.startsWith("-")) throw new McpEntryScriptUnidentifiedError();
  const path = win32.resolve(cwd, script);
  assertPathsAllowed([path]);
  const entry = admitWindowsLookupPaths([path], "mxc-launch").get(path);
  if (entry?.kind !== "file") throw new McpEntryScriptUnidentifiedError();
  return [fileDefinition(path, true)];
}

function packagedBootstrapDefinition(archivePath: string, entry: string): NonNullable<ExactLaunchDefinition["packagedBootstrap"]> {
  const member = win32.relative(archivePath, entry);
  if (win32.basename(archivePath).toLowerCase() !== "app.asar" || !member || win32.isAbsolute(member)
    || member === ".." || member.startsWith("..\\")) throw refusal();
  const archive = captureWindowsLaunchPath(archivePath, "file");
  if (win32.normalize(archivePath).toUpperCase() !== archive.path.toUpperCase()) throw refusal();
  const digest = createHash("sha256").update(readFileSync(win32.join(archive.path, member))).digest("hex");
  if (canonicalStringify(captureWindowsLaunchPath(archivePath, "file")) !== canonicalStringify(archive)) throw refusal();
  return { archive, member, digest };
}

export type TrustedWindowsExtensionProcess<T> =
  | { readonly route: "mxc"; readonly process: T }
  | { readonly route: "ordinary-windows"; readonly process: WindowsExtensionJob };

/** Ordinary Windows launch at F and WLIVE in docs/architecture/permission-decision-tree.md.
 * See docs/design/windows-extension-policy-contract.md#trusted-windows-host-launch and docs/design/windows-extensions-mxc.md. */
export async function startTrustedWindowsExtension<T>(
  input: WindowsExtensionStart,
  startMxc: () => Promise<T>,
): Promise<TrustedWindowsExtensionProcess<T>> {
  const { attempt, jobKey } = input;
  if (attempt === undefined && jobKey !== undefined) assertWindowsExtensionStartAvailable(jobKey, input.retireIncumbent !== undefined);
  const session = trustedWindowsDesktopOwner.getStore();
  const hookInvocation = input.kind === "plugin-hook" ? input.hookInvocation : undefined;
  if (input.kind === "plugin-hook" && (!hookInvocation || hookInvocation.sessionId !== session?.sessionId)) throw refusal();
  const services = desktop;
  const policy = turnExtensionPolicyContext.getStore();
  const startKey = `${input.kind}:${input.componentId}`;
  const limitation = input.limitation;
  const hasLimitation = limitation !== undefined;
  const limitationCurrent = () => limitation === undefined || limitation.backendLossEpoch === getWindowsContainerBackendLossEpoch();
  const isolationAllowsHost = () => input.isolation !== "required" && process.env.AVE_PLUGIN_WORKER_CONFINEMENT !== "1" && !input.confinedAncestor;
  if (process.platform !== "win32" || !services || !isolationAllowsHost() || !windowsExtensionBackendAllowsHost(hasLimitation)
    || policy?.headless || policy?.ownerUnattended || policy?.remoteControllerAuthority
    || policy?.unattendedStage || policy?.floor || (session !== undefined && sessionAuthorityWithheld(session.sessionId))) throw refusal();
  const signal = AbortSignal.any([input.signal, session?.signal, policy?.abortSignal].filter((value): value is AbortSignal => value !== undefined));
  signal.throwIfAborted();
  const scripts = input.scripts ?? [];
  const bootstrap = input.bootstrapArchive;
  const [bootstrapEntry, ...otherScripts] = scripts;
  if (bootstrap !== undefined && (input.kind !== "plugin-child" || bootstrapEntry === undefined || bootstrapEntry !== input.args[0])) throw refusal();
  const assertPathsAllowed = (paths: readonly string[]) => {
    const denies = userReadDenyCovering([...getUserReadDenies(), ...getUserWriteDenies()]);
    if (paths.some(path => denies(canonicalizePathForMatch(path)) !== undefined)) throw refusal();
  };
  const configuredDenies = () => {
    input.assertDenyRules?.();
    assertPathsAllowed([input.command, input.cwd, ...scripts, ...(bootstrap === undefined ? [] : [bootstrap]),
      ...(input.limitation?.scope.flatMap(entry => entry.kind === "required-protected-name" ? [entry.denied] : []) ?? [])]);
  };
  configuredDenies();
  input.assertCurrent();
  const auditComponent = input.kind === "plugin-hook" ? permissionLogDigestId(input.componentId) : permissionLogId(input.componentId);
  if (attempt === undefined && jobKey !== undefined) pendingStarts.add(jobKey);
  try {
    resolveWindowsJobLauncher();
    const expectedGeneration = getSandboxGeneration();
    const expectedHandoffGeneration = input.kind === "mcp-stdio" && input.retireIncumbent
      ? getSandboxGenerationForMcpHandoff() : undefined;
    let retiringMcpIncumbent = false;
    const expectedPlan = getExtensionBackendPlan();
    let cause: TrustedHostCause;
    let probeCurrent: (retiring: boolean) => boolean;
    attempt?.enterHost({
      policyEpoch: services.policyEpoch,
      backendPlan: getExtensionBackendPlan,
      sandboxGeneration: getSandboxGeneration,
      capabilityGeneration: getSandboxGenerationForMcpHandoff,
      backendLossEpoch: getWindowsContainerBackendLossEpoch,
      ...(limitation === undefined ? {} : { limitationBackendLossEpoch: limitation.backendLossEpoch }),
      probeCurrent: retiring => probeCurrent(retiring),
    });
    attempt?.assertPrepare("host", input.kind === "mcp-stdio");
    const proveUnsupported = async () => {
      const { account, container } = WINDOWS_BACKEND_EVIDENCE;
      const accountDisabled = expectedPlan?.selectedBackend === "none" && expectedPlan.readiness === "off";
      const backendLossEpoch = getWindowsContainerBackendLossEpoch();
      const [mxc, accountEvidence] = await Promise.all([
        container.refresh(), accountDisabled ? undefined : account.refresh(),
      ]);
      if (mxc?.state !== "absent" || mxc.platformIncompatibility === undefined
        || (!accountDisabled && accountEvidence?.state !== "absent")) throw refusal();
      return { code: mxc.platformIncompatibility, isCurrent: (retiring: boolean) => (attempt !== undefined || backendLossEpoch === getWindowsContainerBackendLossEpoch())
        && container.isCurrent(mxc, retiring)
        && (accountDisabled || (accountEvidence !== undefined && account.isCurrent(accountEvidence, retiring))) };
    };
    if (input.limitation !== undefined) {
      cause = { kind: "verified-mxc-limitation", code: input.limitation.code, scope: input.limitation.scope };
      probeCurrent = () => {
        if (!limitationCurrent() || getExtensionBackendPlan() !== expectedPlan) return false;
        resolveMxcExtensionSupervisor();
        return true;
      };
    } else {
      const proof = await proveUnsupported();
      cause = { kind: "unsupported-isolation-backend", code: proof.code };
      probeCurrent = proof.isCurrent;
    }
    const retry = getTrustedWindowsRetry(input.waitingKey);
    if (retry && (retry.generation !== input.generation || canonicalStringify(retry.cause) !== canonicalStringify(cause))) throw refusal();
    const ordinaryCurrent = () => isolationAllowsHost() && windowsExtensionBackendAllowsHost(hasLimitation)
      && (attempt?.isHostCurrent() ?? (probeCurrent(retiringMcpIncumbent) && (retiringMcpIncumbent
        ? getSandboxGenerationForMcpHandoff() === expectedHandoffGeneration
        : getSandboxGeneration() === expectedGeneration)));
    if (!ordinaryCurrent() || getAveHomePrivacyFailure() !== undefined || signal.aborted) throw refusal();
    if (!session) {
      if (policy !== undefined || input.waitingKey === undefined) throw refusal();
      throw new TrustedWindowsDesktopRequiredError(
        { key: input.waitingKey, identity: startKey }, { cause, generation: input.generation },
        () => {
          if (windowsExtensionContainerReady() || isWindowsExtensionAccountConfinementActive()) return "confined";
          return cause.kind === "unsupported-isolation-backend" && windowsExtensionPlatformCandidate()
            && isolationAllowsHost() && getAveHomePrivacyFailure() === undefined ? "no-backend" : "refused";
        },
      );
    }
    const surface = services.surface(session.sessionId);
    if (!surface) throw refusal();
    const owner = currentWindowsOwner(input.cwd);
    const key = windowsExtensionFingerprintKey(await services.secrets());
    const launchEnvironment = Object.freeze({ ...input.environment });
    const environmentFingerprint = fingerprintWindowsExtensionEnvironment(hookInvocation?.environmentConfiguration ?? launchEnvironment, key);
    const argv = Object.freeze([...input.args]);
    const expectedEpoch = services.policyEpoch();
    const definition = (): ExactLaunchDefinition => {
      const image = fileDefinition(input.command);
      const cwd = captureWindowsLaunchPath(input.cwd, "dir");
      const reviewedScripts = input.kind === "mcp-stdio"
        ? reviewedWindowsMcpScripts(image.path, argv, cwd.path, assertPathsAllowed)
        : (bootstrap === undefined ? scripts : otherScripts).map(path => fileDefinition(path, true));
      return {
        kind: input.kind, componentId: input.componentId, source: input.source, generation: input.generation, owner,
        project: input.project === undefined ? { kind: "user" }
          : { kind: "project", id: input.project.id, root: captureWindowsLaunchPath(input.project.root, "dir") },
        image, scripts: reviewedScripts, argv,
        ...(bootstrap === undefined || bootstrapEntry === undefined ? {} : { packagedBootstrap: packagedBootstrapDefinition(bootstrap, bootstrapEntry) }),
        cwd, route: "ordinary-windows", cause,
        environmentFingerprint,
      };
    };
    const exact = definition();
    const identity = sealWindowsExtensionDefinition(exact, key);
    const liveDefinition = () => {
      configuredDenies();
      if (services.policyEpoch() !== expectedEpoch || desktop !== services || services.surface(session.sessionId) !== surface
        || currentWindowsOwner(exact.cwd.path) !== owner || sessionAuthorityWithheld(session.sessionId)
        || (hookInvocation !== undefined && trustedWindowsDesktopOwner.getStore() !== session)
        || getMxcExtensionReleaseGateState()?.state === "unavailable") return false;
      input.assertCurrent();
      input.assertPackageCurrent?.();
      assertManagedChildProcessAdmissionOpen(startKey);
      if (getAveHomePrivacyFailure() !== undefined
        || (cause.kind === "verified-mxc-limitation" && !protectedNameScopeIsCurrent(cause.scope))) return false;
      return sealWindowsExtensionDefinition(definition(), key) === identity && !signal.aborted;
    };
    const containerReady = windowsExtensionContainerReady;
    const live = () => limitationCurrent() && liveDefinition() && (ordinaryCurrent() || containerReady());
    const admission = admitWindowsExtensionStart({
      definition: exact, ownerPresent: true, origin: "local-desktop",
      isolation: isolationAllowsHost() ? "optional" : "required", component: input.kind,
      confinedAncestor: input.confinedAncestor === true || getExtensionBackendPlan()?.reason === "ancestor-already-admitted",
      liveDeny: false, backend: cause.kind === "verified-mxc-limitation"
        ? { kind: "mxc-limitation", cause, current: ordinaryCurrent(), helperHealthy: getAveHomePrivacyFailure() === undefined }
        : { kind: "unsupported", cause, current: ordinaryCurrent(), helperHealthy: getAveHomePrivacyFailure() === undefined },
    });
    if (admission.route !== "ordinary-windows") throw refusal();
    const display = (value: string) => maskSensitiveData(value).masked.slice(0, 500);
    await prepareWindowsExtensionTrustStorage();
    const permit = await authorizeTrustedWindowsStart({
      start: { key: startKey, identity, kind: input.kind, label: display(input.componentId), cause: "no-backend",
        trustedWindows: { source: display(input.source), command: display(exact.image.path), cwd: display(exact.cwd.path),
          argv: displayArguments(argv, value => maskSensitiveData(scrubDiagnosticSecrets(value)).masked), reason: cause.code } },
      session: { sessionId: session.sessionId, attended: true, abortSignal: signal }, trust, isCurrent: live, isTrustCurrent: ordinaryCurrent,
    });
    if (!permit) throw refusal();
    try {
      if (cause.kind === "unsupported-isolation-backend" && !containerReady()) {
        const proof = await proveUnsupported();
        if (proof.code !== cause.code) throw refusal();
        probeCurrent = proof.isCurrent;
      }
      if (input.limitation !== undefined || containerReady()) {
        if (!permit.isCurrent()) throw refusal();
        try {
          const confined = await startMxc();
          return { route: "mxc", process: confined };
        } catch (error) {
          if (!(error instanceof MxcProtectedNameLimitationError)
            || limitation === undefined || error.backendLossEpoch !== limitation.backendLossEpoch
            || canonicalStringify(error.scope) !== canonicalStringify(limitation.scope)) throw error;
        }
      }
      const retireIncumbent = input.retireIncumbent;
      const launched = await startWindowsExtensionJob({
        signal,
        ...(input.signal ? { lifetimeSignal: input.signal } : {}),
        image: exact.image.path, cwd: exact.cwd.path, args: exact.argv, environment: launchEnvironment,
        ...(attempt ? { beforeCreate: async () => {
          if (!ordinaryCurrent() || !permit.isCurrent()) throw refusal();
          if (attempt.needsHandoff("host")) await attempt.handoff("host");
        } } : retireIncumbent || input.assertCredentialCurrent ? { beforeCreate: async () => {
          if (!ordinaryCurrent() || !permit.isCurrent()) throw refusal();
          if (retireIncumbent) {
            retiringMcpIncumbent = expectedHandoffGeneration !== undefined;
            await retireIncumbent();
          }
          if (input.assertCredentialCurrent) await input.assertCredentialCurrent();
        } } : {}),
        assertCreate: () => {
          attempt?.assertCreate("host");
          if ((attempt === undefined && jobKey !== undefined && (ownedStarts.has(jobKey) || quarantinedStarts.has(jobKey)))
            || !ordinaryCurrent() || !permit.spend()) throw refusal();
        },
      });
      if (attempt === undefined && jobKey !== undefined) {
        ownedStarts.add(jobKey);
        void launched.exit.then(outcome => {
          if (outcome.kind === "unconfirmed") quarantinedStarts.add(jobKey);
          ownedStarts.delete(jobKey);
        });
      }
      logPermissionEvent("windows_extension_launch", {
        componentKind: input.kind, component: auditComponent,
        reasonCode: cause.code, isolation: "unconfined", disposition: "started",
      });
      return { route: "ordinary-windows", process: launched };
    } finally {
      permit.discard();
    }
  } catch (error) {
    attempt?.settle(error instanceof MxcProcessCleanupError ? "unconfirmed" : "not-created");
    if (attempt === undefined && jobKey !== undefined && error instanceof MxcProcessCleanupError) quarantinedStarts.add(jobKey);
    logPermissionEvent("windows_extension_launch", {
      componentKind: input.kind, component: auditComponent, isolation: "unconfined",
      disposition: signal.aborted ? "cancelled" : "refused",
    });
    throw error;
  } finally {
    attempt?.abandon();
    if (attempt === undefined && jobKey !== undefined) pendingStarts.delete(jobKey);
  }
}
