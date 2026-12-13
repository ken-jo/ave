import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { readFileSync } from "node:fs";
import { logPermissionEvent, permissionLogDigestId, permissionLogId } from "../lib/permission-log.js";
import type { SecretStore } from "../lib/protected-secret-store.js";
import { resolveWindowsJobLauncher } from "../main/windows-job-launcher.js";
import { assertManagedChildProcessAdmissionOpen } from "../main/managed-child-processes.js";
import { getAveHomePrivacyFailure } from "../shared/ave-home.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { isCredentialKey, maskSensitiveData, scrubDiagnosticSecrets } from "../shared/dlp.js";
import { sessionAuthorityWithheld, turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { readWindowsDacls } from "../shared/windows-path-facts.js";
import { admitWindowsLookupPaths } from "./admitted-obligation.js";
import { authorizeTrustedWindowsStart, getTrustedWindowsRetry, trustedWindowsDesktopOwner, TrustedWindowsDesktopRequiredError } from "./extension-start-consent.js";
import { isMxcHostLimitation, MxcExternalImageLimitationError, MxcImagePathUnverifiedError, MxcProcessContractError, MxcWritableDenyAncestorError, WindowsExtensionDefinitionChangedError, type MxcHostLimitation, type ProtectedNameScope } from "./mxc-extension-errors.js";
import { assertMxcExtensionSupervisorArtifacts } from "./mxc-extension-process.js";
import { getUserReadDenies, getUserWriteDenies, userReadDenyCovering } from "./os-sandbox.js";
import { canonicalizePathForMatch } from "./sensitive-paths.js";
import type { WindowsPlatformIncompatibilityCode } from "./mxc-windows.js";
import { getExtensionBackendPlan, getWindowsSandboxSubstrate, isWindowsHolderAdmissionSuspended } from "./sandbox-capability.js";
import { captureWindowsContainerExtensionRoute, WINDOWS_BACKEND_EVIDENCE } from "./windows-confinement-evidence.js";
import { INTERPRETERS, PACKAGE_RUNNERS, programName, SHELLS, WRAPPERS } from "./rules/shell-prefix-values.js";
import type { WindowsExtensionAttempt } from "./windows-extension-lifecycle.js";
import { startWindowsExtensionJob, type WindowsExtensionJob } from "./windows-extension-job.js";
import { fingerprintWindowsExtensionEnvironment, prepareWindowsExtensionTrustStorage, sealWindowsExtensionDefinition, windowsExtensionFingerprintKey, WindowsExtensionTrust, type ExactLaunchDefinition } from "./windows-extension-trust.js";
import { captureWindowsLaunchFile, captureWindowsLaunchPath } from "./windows-launch-identity.js";


export type TrustedHostCause =
  | { readonly kind: "verified-mxc-limitation"; readonly code: MxcHostLimitation["code"]; readonly scope: ProtectedNameScope }
  | { readonly kind: "unsupported-isolation-backend"; readonly code: WindowsPlatformIncompatibilityCode };

interface WindowsExtensionDesktop {
  readonly secrets: () => Promise<SecretStore>;
  readonly surface: (sessionId: string) => object | undefined;
  readonly policyEpoch: () => string;
}

let desktop: WindowsExtensionDesktop | undefined;
const trust = new WindowsExtensionTrust();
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

export function windowsExtensionPlatformCandidate(): boolean {
  const support = process.platform === "win32" ? getWindowsSandboxSubstrate()?.mxc : undefined;
  // Boot publishes this marker only after the probe confirms both backend and base API absence.
  if (support?.state !== "unavailable" || support.containerBackendAbsent !== true) return false;
  // Explicitly disabled isolation goes through the ordinary start guard, for an unconfined start.
  return getExtensionBackendPlan()?.readiness !== "off" && windowsExtensionBackendAllowsHost(false);
}

function windowsExtensionBackendAllowsHost(hasLimitation: boolean): boolean {
  const plan = getExtensionBackendPlan();
  if (!plan || plan.readiness === "checking" || plan.readiness === "rejected" || plan.reason === "ancestor-already-admitted") return false;
  return hasLimitation
    ? plan.selectedBackend === "mxc" && plan.readiness === "ready" && !isWindowsHolderAdmissionSuspended()
    : plan.selectedBackend === "none" && (plan.readiness === "unavailable" || plan.readiness === "off");
}

function windowsExtensionContainerReady(): boolean {
  const plan = getExtensionBackendPlan();
  return plan?.selectedBackend === "mxc" && plan.readiness === "ready";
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
    const key = option[1];
    if (!key) return display(argument);
    if (!isCredentialKey(key) && !/authorization|passphrase/iu.test(key)) return display(argument);
    redactNext = option[2] === undefined;
    return redactNext ? display(key) : `${key}=[redacted]`;
  });
}

export interface WindowsExtensionProject {
  readonly id: string;
  readonly root: string;
}

export interface WindowsExtensionDefinition {
  readonly source: string;
  readonly generation: string;
  readonly project?: WindowsExtensionProject;
  readonly command: string;
  readonly commandDefinition?: string;
  readonly args: readonly string[];
  readonly scripts?: readonly string[];
  readonly bootstrapArchive?: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly packageHash?: string;
  readonly assertPackageCurrent?: () => void;
}

export type WindowsExtensionLocalEvidence = Required<Pick<WindowsExtensionDefinition,
  "generation" | "commandDefinition" | "packageHash" | "assertPackageCurrent"
>>;

interface WindowsExtensionRequest {
  readonly kind: ExactLaunchDefinition["kind"];
  readonly componentId: string;
  readonly attempt: WindowsExtensionAttempt;
  readonly waitingKey?: string;
  readonly hookInvocation?: { readonly sessionId: string; readonly environmentConfiguration: Readonly<Record<string, string>> };
  readonly isolation?: "optional" | "required";
  readonly confinedAncestor?: boolean;
  readonly signal?: AbortSignal;
  readonly assertDenyRules?: () => void;
  readonly assertCurrent: () => void;
}

export type WindowsExtensionInvocation = Pick<WindowsExtensionDefinition, "command" | "args" | "cwd" | "environment">;

export interface WindowsExtensionMxcAdmission {
  readonly allowProtectedNameLimitation?: true;
  readonly allowExternalImageLimitation?: true;
  readonly assertDefinitionCurrent?: (prepared: WindowsExtensionInvocation) => void;
}

interface ManagedExtensionAdapter<T> {
  readonly readDefinition: () => WindowsExtensionDefinition;
  readonly mxc: (admission: WindowsExtensionMxcAdmission) => Promise<T>;
}

export type WindowsExtensionManagedStart = <P>(adapter: ManagedExtensionAdapter<P>) => Promise<TrustedWindowsExtensionProcess<P>>;

interface WindowsExtensionAdapter<T> {
  readonly mxcSelected: () => boolean;
  readonly ordinary: (deferred: boolean) => Promise<T>;
  readonly retryMxc?: boolean;
  readonly managed: (start: WindowsExtensionManagedStart) => Promise<T>;
}

type TrustedHostEvidence = Readonly<{
  definition: ExactLaunchDefinition;
  surface: object;
  policyEpoch: string;
  definitionSeal: string;
}>;

function freezeDefinition<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeDefinition(child);
    Object.freeze(value);
  }
  return value;
}

function currentWindowsOwner(path: string, ineligible = refusal): string {
  const [facts] = readWindowsDacls([path]);
  if (!facts?.exists || !facts.currentUserSid || facts.elevated) throw ineligible();
  return facts.currentUserSid;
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
function reviewedWindowsMcpScripts(command: string, args: readonly string[], cwd: string, assertPathsAllowed?: (paths: readonly string[]) => void): ExactLaunchDefinition["scripts"] {
  const executable = win32.basename(command).toLowerCase();
  const image = programName(executable);
  let script: string | undefined;
  if (/^(?:node|nodejs|python(?:3(?:\.\d+)?)?|ruby)$/u.test(image)) {
    const flags = image.startsWith("python") ? PYTHON_MCP_STARTUP_FLAGS
      : image === "ruby" ? RUBY_MCP_STARTUP_FLAGS : NODE_MCP_STARTUP_FLAGS;
    const index = args.findIndex(arg => !flags.has(arg));
    if (index >= 0) script = args[index] === "--" ? args[index + 1] : args[index];
  } else if (image === "bun") {
    const operand = args[0];
    if (operand && (operand.startsWith("./") || /^[A-Za-z]:[\\/]/u.test(operand))) script = operand;
  } else if (image === "powershell" || image === "pwsh") {
    const index = args.findIndex(arg => !/^-(?:noprofile|nologo|noninteractive)$/iu.test(arg));
    const option = index < 0 ? undefined : /^-file(?::(.+))?$/iu.exec(args[index] ?? "");
    if (option) script = option[1] ?? args[index + 1];
  } else if (executable.endsWith(".exe") && !WINDOWS_MCP_CODE_RUNNERS.has(image) && !/^pythonw?(?:\d+(?:\.\d+)*)?$/u.test(image)) {
    return [];
  }
  if (!script || script.startsWith("-")) throw new McpEntryScriptUnidentifiedError();
  const path = win32.resolve(cwd, script);
  assertPathsAllowed?.([path]);
  const entry = admitWindowsLookupPaths([path], "mxc-launch").get(path);
  if (entry?.kind !== "file") throw new McpEntryScriptUnidentifiedError();
  return [captureWindowsLaunchFile(path, true)];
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

type TrustedWindowsExtensionProcess<T> =
  | { readonly route: "mxc"; readonly process: T }
  | { readonly route: "ordinary-windows"; readonly process: WindowsExtensionJob };

function originalLimitation(limitation: MxcHostLimitation): MxcProcessContractError {
  return limitation instanceof MxcExternalImageLimitationError ? new MxcImagePathUnverifiedError()
    : new MxcWritableDenyAncestorError(limitation.denied, limitation.grant);
}

function trustedWindowsEligibility(input: WindowsExtensionRequest | undefined) {
  const services = desktop;
  if (!input || process.platform !== "win32" || !services || input.isolation === "required" || input.confinedAncestor
    || process.env.AVE_PLUGIN_WORKER_CONFINEMENT === "1" || getAveHomePrivacyFailure() !== undefined) return undefined;
  const session = trustedWindowsDesktopOwner.getStore();
  const policy = turnExtensionPolicyContext.getStore();
  if (input.kind === "plugin-hook" && (!input.hookInvocation || input.hookInvocation.sessionId !== session?.sessionId)) return undefined;
  if (policy?.headless || policy?.ownerUnattended || policy?.remoteControllerAuthority || policy?.unattendedStage || policy?.floor
    || (session ? sessionAuthorityWithheld(session.sessionId) : (policy !== undefined || input.waitingKey === undefined))) return undefined;
  const surface = session && services.surface(session.sessionId);
  if (session && !surface) return undefined;
  return { session, surface, services, policy };
}

export async function startWindowsExtension<T>(
  input: WindowsExtensionRequest | undefined,
  adapter: WindowsExtensionAdapter<T>,
): Promise<T> {
  const eligible = trustedWindowsEligibility(input);
  const retry = getTrustedWindowsRetry(input?.waitingKey);
  const mxcSelected = () => adapter.mxcSelected() || (retry !== undefined && adapter.retryMxc === true && windowsExtensionContainerReady());
  const selectedAtEntry = mxcSelected();
  const platformCandidate = Boolean(eligible && !selectedAtEntry && windowsExtensionPlatformCandidate());
  if (retry && !mxcSelected()
    && (!platformCandidate || retry.cause.kind !== "unsupported-isolation-backend")) throw refusal();
  if (process.platform === "win32" && input?.confinedAncestor && !selectedAtEntry) throw refusal();
  if (!selectedAtEntry && !platformCandidate) return adapter.ordinary(retry !== undefined);
  return adapter.managed(async <P>(managed: ManagedExtensionAdapter<P>) => {
    for (;;) {
      const classification = eligible && windowsExtensionBackendAllowsHost(true);
      const routeIsCurrent = classification ? captureWindowsContainerExtensionRoute() : undefined;
      let limitationProof: { limitation: MxcHostLimitation; assertCurrent: () => void } | undefined;
      if (mxcSelected() || (platformCandidate && windowsExtensionContainerReady())) {
        try {
          return { route: "mxc", process: await managed.mxc(classification ? {
            allowProtectedNameLimitation: true,
            ...(eligible.session && input?.kind !== "plugin-child" ? { allowExternalImageLimitation: true } : {}),
          } : {}) };
        } catch (error) {
          if (!isMxcHostLimitation(error)) throw error;
          const assertCurrent = () => {
            if (!routeIsCurrent?.(error.backendLossEpoch) || !windowsExtensionBackendAllowsHost(true)) throw originalLimitation(error);
          };
          assertCurrent();
          limitationProof = { limitation: error, assertCurrent };
        }
      }
      if (!input || !eligible || (selectedAtEntry && !limitationProof)) throw refusal();
      try {
        return await startTrustedWindowsExtension(input, eligible, managed, limitationProof);
      } catch (error) {
        if (!(error instanceof WindowsExtensionDefinitionChangedError)) throw error;
        input.signal?.throwIfAborted();
        eligible.session?.signal?.throwIfAborted();
        eligible.policy?.abortSignal?.throwIfAborted();
        input.assertCurrent();
        input.attempt.restart();
        if (eligible.session && eligible.services.surface(eligible.session.sessionId) !== eligible.surface) throw error;
        // The abandoned definition has no authorization. A new attempt runs the ordinary preflight again.
      }
    }
  });
}

async function startTrustedWindowsExtension<T>(
  input: WindowsExtensionRequest,
  { session, surface, services, policy }: NonNullable<ReturnType<typeof trustedWindowsEligibility>>,
  adapter: ManagedExtensionAdapter<T>,
  limitationProof: { limitation: MxcHostLimitation; assertCurrent: () => void } | undefined,
): Promise<TrustedWindowsExtensionProcess<T>> {
  const { attempt } = input;
  const limitation = limitationProof?.limitation;
  const ineligible = () => limitation ? originalLimitation(limitation) : refusal();
  if (limitation instanceof MxcExternalImageLimitationError && !session) throw ineligible();

  const signal = AbortSignal.any([input.signal, session?.signal, policy?.abortSignal].filter((value): value is AbortSignal => value !== undefined));
  signal.throwIfAborted();
  input.assertCurrent();
  const assertPathsAllowed = (paths: readonly string[]) => {
    const denies = userReadDenyCovering([...getUserReadDenies(), ...getUserWriteDenies()]);
    if (paths.some(path => denies(canonicalizePathForMatch(path)) !== undefined)) throw refusal();
  };
  const launch = adapter.readDefinition();
  const startKey = input.kind === "plugin-hook" ? JSON.stringify([input.kind, launch.source, input.componentId]) : `${input.kind}:${input.componentId}`;
  const { scripts = [], bootstrapArchive } = launch;
  input.assertDenyRules?.();
  assertPathsAllowed([launch.command, launch.cwd, ...scripts, ...(bootstrapArchive ? [bootstrapArchive] : []),
    ...(limitation?.scope.flatMap(entry => entry.kind === "required-protected-name" ? [entry.denied] : []) ?? [])]);
  const auditComponent = input.kind === "plugin-hook" ? permissionLogDigestId(input.componentId) : permissionLogId(input.componentId);
  try {
    launch.assertPackageCurrent?.();
    attempt.enterHost();
    attempt.assertPrepare("host", input.kind === "mcp-stdio");
    resolveWindowsJobLauncher();
    let cause: TrustedHostCause;
    if (limitation) {
      assertMxcExtensionSupervisorArtifacts();
      cause = { kind: "verified-mxc-limitation", code: limitation.code, scope: limitation.scope };
    } else {
      const mxc = await WINDOWS_BACKEND_EVIDENCE.container.refresh();
      if (mxc?.state !== "absent" || mxc.platformIncompatibility === undefined) throw refusal();
      cause = { kind: "unsupported-isolation-backend", code: mxc.platformIncompatibility };
    }
    signal.throwIfAborted();
    const retry = getTrustedWindowsRetry(input.waitingKey);
    if (retry && (retry.generation !== launch.generation || canonicalStringify(retry.cause) !== canonicalStringify(cause))) throw refusal();
    if (!session || !surface) {
      if (!input.waitingKey) throw ineligible();
      throw new TrustedWindowsDesktopRequiredError(
        { key: input.waitingKey, identity: startKey }, { cause, generation: launch.generation },
        () => {
          if (windowsExtensionContainerReady()) return "confined";
          return cause.kind === "unsupported-isolation-backend" && windowsExtensionPlatformCandidate()
            && getAveHomePrivacyFailure() === undefined ? "no-backend" : "refused";
        },
      );
    }
    const key = windowsExtensionFingerprintKey(await services.secrets());
    await prepareWindowsExtensionTrustStorage();
    input.assertCurrent();
    const projectDefinition = (value: WindowsExtensionDefinition, admitPaths?: (paths: readonly string[]) => void): ExactLaunchDefinition => {
      value.assertPackageCurrent?.();
      const image = captureWindowsLaunchFile(value.command);
      const cwd = captureWindowsLaunchPath(value.cwd, "dir");
      const scriptPaths = value.scripts ?? [];
      const archive = value.bootstrapArchive;
      const entry = scriptPaths[0];
      if (archive && (input.kind !== "plugin-child" || !entry || entry !== value.args[0])) throw refusal();
      return {
        kind: input.kind, componentId: input.componentId, source: value.source, generation: value.generation,
        owner: currentWindowsOwner(cwd.path, ineligible), command: value.commandDefinition ?? value.command,
        packageHash: value.packageHash ?? null,
        project: value.project === undefined ? { kind: "user" }
          : { kind: "project", id: value.project.id, root: captureWindowsLaunchPath(value.project.root, "dir") },
        image, scripts: input.kind === "mcp-stdio"
          ? reviewedWindowsMcpScripts(image.path, value.args, cwd.path, admitPaths)
          : (archive ? scriptPaths.slice(1) : scriptPaths).map(path => captureWindowsLaunchFile(path, true)),
        argv: [...value.args],
        ...(archive && entry ? { packagedBootstrap: packagedBootstrapDefinition(archive, entry) } : {}),
        cwd, route: "ordinary-windows", cause: structuredClone(cause),
        environmentFingerprint: fingerprintWindowsExtensionEnvironment(input.hookInvocation?.environmentConfiguration ?? value.environment, key),
      };
    };
    const launchEnvironment = Object.freeze({ ...launch.environment });
    const definition = freezeDefinition(projectDefinition(launch, assertPathsAllowed));
    if (limitation instanceof MxcExternalImageLimitationError && definition.image.path !== limitation.image) throw ineligible();
    const evidence: TrustedHostEvidence = Object.freeze({
      definition, surface, policyEpoch: services.policyEpoch(), definitionSeal: sealWindowsExtensionDefinition(definition, key),
    });
    const display = (value: string) => maskSensitiveData(value).masked.slice(0, 500);
    limitationProof?.assertCurrent();
    const permit = await authorizeTrustedWindowsStart({
      start: { key: startKey, identity: evidence.definitionSeal, kind: input.kind, label: display(input.componentId), cause: "no-backend",
        trustedWindows: { source: display(definition.source), cwd: display(definition.cwd.path),
          command: cause.code === "image-path-unverified" ? maskSensitiveData(definition.image.path).masked : display(definition.image.path),
          argv: displayArguments(definition.argv, value => maskSensitiveData(scrubDiagnosticSecrets(value)).masked), reason: cause.code } },
      session: { sessionId: session.sessionId, attended: true, abortSignal: signal }, trust,
    });
    if (!permit) throw refusal();
    const assertDefinitionCurrent = (prepared?: WindowsExtensionInvocation) => {
      signal.throwIfAborted();
      input.assertCurrent();
      if (!permit.isCurrent()) throw refusal();
      const current = adapter.readDefinition();
      const matches = (value: WindowsExtensionDefinition) => sealWindowsExtensionDefinition(projectDefinition(value), key) === evidence.definitionSeal;
      if (services.surface(session.sessionId) !== evidence.surface || !matches(current)
        || (prepared && (!matches({ ...current, ...prepared }) || canonicalStringify(prepared.environment) !== canonicalStringify(launchEnvironment)))) {
        throw new WindowsExtensionDefinitionChangedError();
      }
    };
    try {
      if (!limitation && windowsExtensionContainerReady()) {
        return { route: "mxc", process: await adapter.mxc({ assertDefinitionCurrent }) };
      }
      let absence: Awaited<ReturnType<typeof WINDOWS_BACKEND_EVIDENCE.container.refresh>>;
      const launched = await startWindowsExtensionJob({
        signal, attempt,
        ...(input.signal ? { lifetimeSignal: input.signal } : {}),
        image: definition.image.path, cwd: definition.cwd.path, args: definition.argv, environment: launchEnvironment,
        beforeCreate: async () => {
          if (attempt.needsHandoff("host")) await attempt.handoff("host");
          if (cause.kind === "unsupported-isolation-backend") absence = await WINDOWS_BACKEND_EVIDENCE.container.refresh();
        },
        assertCreate: () => {
          assertDefinitionCurrent();
          if (cause.kind === "unsupported-isolation-backend"
            && (!windowsExtensionPlatformCandidate() || absence?.state !== "absent" || absence.platformIncompatibility !== cause.code
              || !WINDOWS_BACKEND_EVIDENCE.container.isCurrent(absence))) throw refusal();
          assertManagedChildProcessAdmissionOpen(startKey);
          limitationProof?.assertCurrent();
          if (!permit.spend()) throw refusal();
        },
      });
      logPermissionEvent("windows_extension_launch", {
        componentKind: input.kind, component: auditComponent,
        reasonCode: cause.code, isolation: "unconfined", disposition: "started",
      });
      return { route: "ordinary-windows", process: launched };
    } finally {
      permit.discard();
    }
  } catch (error) {
    logPermissionEvent("windows_extension_launch", {
      componentKind: input.kind, component: auditComponent, isolation: "unconfined",
      disposition: signal.aborted ? "cancelled" : "refused",
    });
    throw error;
  }
}
