import { startedOnCommandLine } from "../shared/turn-start.js";
import { isOwnersConnection, isRemoteControllerAuthorityCurrent } from "../shared/chat-origin.js";
import { sameSurface, type SurfaceRef } from "./approval-surface-registry.js";
import { logPermissionEvent, permissionLogDigestId, permissionLogId } from "../lib/permission-log.js";
import type { SecretStore } from "../lib/protected-secret-store.js";
import { resolveWindowsJobLauncher } from "../main/windows-job-launcher.js";
import { assertManagedChildProcessAdmissionOpen } from "../main/managed-child-processes.js";
import { getAveHomePrivacyFailure } from "../shared/ave-home.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { sessionAuthorityWithheld, turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { authorizeTrustedWindowsStart, getTrustedWindowsRetry, trustedWindowsDesktopOwner, TrustedWindowsDesktopRequiredError } from "./extension-start-consent.js";
import { isMxcHostLimitation, MxcExternalImageLimitationError, MxcImagePathUnverifiedError, MxcProcessContractError, MxcWritableDenyAncestorError, WindowsExtensionDefinitionChangedError, type MxcHostLimitation, type ProtectedNameScope } from "./mxc-extension-errors.js";
import { assertMxcExtensionSupervisorArtifacts } from "./mxc-extension-process.js";
import { getUserReadDenies, getUserWriteDenies, userReadDenyCovering } from "./os-sandbox.js";
import { assertExtensionFoldersOpen, extensionFileDenies } from "./rules/scoped-rule-matcher.js";
import { canonicalizePathForMatch } from "./sensitive-paths.js";
import type { WindowsPlatformIncompatibilityCode } from "./mxc-windows.js";
import { getExtensionBackendPlan, getWindowsSandboxSubstrate } from "./sandbox-capability.js";
import { WINDOWS_BACKEND_EVIDENCE } from "./windows-confinement-evidence.js";
import type { WindowsExtensionAttempt } from "./windows-extension-lifecycle.js";
import { startWindowsExtensionJob, type WindowsExtensionJob } from "./windows-extension-job.js";
import { prepareWindowsExtensionTrustStorage, sealWindowsExtensionDefinition, windowsExtensionFingerprintKey, WindowsExtensionTrust, type ExactLaunchDefinition } from "./windows-extension-trust.js";


export type TrustedHostCause =
  | { readonly kind: "verified-mxc-limitation"; readonly code: MxcHostLimitation["code"]; readonly scope: ProtectedNameScope }
  | { readonly kind: "unsupported-isolation-backend"; readonly code: WindowsPlatformIncompatibilityCode };

interface WindowsExtensionDesktop {
  readonly secrets: () => Promise<SecretStore>;
  readonly surface: (sessionId: string) => SurfaceRef | undefined;
}

let desktop: WindowsExtensionDesktop | undefined;
const trust = new WindowsExtensionTrust();
export function revokeWindowsExtensionTrust(): Promise<void> {
  return trust.revokeAll();
}

export function configureWindowsExtensionDesktop(value: WindowsExtensionDesktop): void {
  desktop = value;
}

/** Only a turn the owner sent, at this desktop or from a paired device of theirs, can supply this context. */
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
    ? plan.selectedBackend === "mxc" && plan.readiness === "ready"
    : plan.selectedBackend === "none" && (plan.readiness === "unavailable" || plan.readiness === "off");
}

function windowsExtensionContainerReady(): boolean {
  const plan = getExtensionBackendPlan();
  return plan?.selectedBackend === "mxc" && plan.readiness === "ready";
}

function refusal(): MxcProcessContractError {
  return new MxcProcessContractError("Trusted Windows extension start was refused");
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
>> & { readonly componentFiles?: readonly string[] };

export interface WindowsExtensionRequest {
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
  const remote = policy?.remoteControllerAuthority;
  if (input.kind === "plugin-hook" && (!input.hookInvocation || input.hookInvocation.sessionId !== session?.sessionId)) return undefined;
  if (policy?.headless || startedOnCommandLine(policy?.start) || remote !== undefined && !(isOwnersConnection(remote) && isRemoteControllerAuthorityCurrent(remote)) || policy?.unattendedStage || policy?.floor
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
      let limitation: MxcHostLimitation | undefined;
      if (mxcSelected() || (platformCandidate && windowsExtensionContainerReady())) {
        try {
          return { route: "mxc", process: await managed.mxc(classification ? {
            allowProtectedNameLimitation: true,
            ...(eligible.session && input?.kind !== "plugin-child" ? { allowExternalImageLimitation: true } : {}),
          } : {}) };
        } catch (error) {
          if (!isMxcHostLimitation(error)) throw error;
          if (!classification || !windowsExtensionBackendAllowsHost(true)) throw originalLimitation(error);
          limitation = error;
        }
      }
      if (!input || !eligible || (selectedAtEntry && !limitation)) throw refusal();
      try {
        return await startTrustedWindowsExtension(input, eligible, managed, limitation);
      } catch (error) {
        if (!(error instanceof WindowsExtensionDefinitionChangedError)) throw error;
        input.signal?.throwIfAborted();
        eligible.session?.signal?.throwIfAborted();
        eligible.policy?.abortSignal?.throwIfAborted();
        input.assertCurrent();
        input.attempt.restart();
        if (eligible.session && !sameSurface(eligible.services.surface(eligible.session.sessionId), eligible.surface)) throw error;
        // The abandoned definition has no authorization. A new attempt runs the ordinary preflight again.
      }
    }
  });
}

async function startTrustedWindowsExtension<T>(
  input: WindowsExtensionRequest,
  { session, surface, services, policy }: NonNullable<ReturnType<typeof trustedWindowsEligibility>>,
  adapter: ManagedExtensionAdapter<T>,
  limitation: MxcHostLimitation | undefined,
): Promise<TrustedWindowsExtensionProcess<T>> {
  const { attempt } = input;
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
  // Without isolation a saved rule holds no single file, but one over what the start needs refuses it, as in the container.
  let savedDenies = await extensionFileDenies();
  const assertLaunchAllowed = () => {
    const { scripts = [], bootstrapArchive } = launch;
    input.assertDenyRules?.();
    const needed = [launch.command, launch.cwd, ...scripts, ...(bootstrapArchive ? [bootstrapArchive] : [])];
    assertExtensionFoldersOpen(savedDenies, needed);
    assertPathsAllowed([...needed,
      ...(limitation?.scope.flatMap(entry => entry.kind === "required-protected-name" ? [entry.denied] : []) ?? [])]);
  };
  assertLaunchAllowed();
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
    const key = await windowsExtensionFingerprintKey(await services.secrets());
    const [{ trustedStartCard, prepareWindowsDefinition }] = await Promise.all([
      import("./windows-extension-definition.js"), prepareWindowsExtensionTrustStorage(),
    ]);
    input.assertCurrent();
    const { definition, launchEnvironment, matchesLaunch } = await prepareWindowsDefinition(
      input, key, cause, ineligible, refusal, launch, assertPathsAllowed, signal, assertLaunchAllowed,
    );
    signal.throwIfAborted();
    input.assertCurrent();
    if (limitation instanceof MxcExternalImageLimitationError && definition.image.path !== limitation.image) throw ineligible();
    const definitionSeal = sealWindowsExtensionDefinition(definition, key);
    if (limitation && !windowsExtensionBackendAllowsHost(true)) throw ineligible();
    const permit = await authorizeTrustedWindowsStart({
      start: trustedStartCard(input, startKey, definition, definitionSeal),
      session: { sessionId: session.sessionId, attended: true, abortSignal: signal }, trust,
    });
    if (!permit) throw refusal();
    // The person may have saved a rule while the card waited.
    savedDenies = await extensionFileDenies();
    assertExtensionFoldersOpen(savedDenies, [definition.image.path, definition.cwd.path]);
    const assertDefinitionCurrent = (prepared?: WindowsExtensionInvocation) => {
      signal.throwIfAborted();
      input.assertCurrent();
      if (!permit.isCurrent()) throw refusal();
      const current = adapter.readDefinition();
      if (!sameSurface(services.surface(session.sessionId), surface) || !matchesLaunch(definitionSeal, current, prepared)) {
        throw new WindowsExtensionDefinitionChangedError();
      }
    };
    try {
      if (!limitation && windowsExtensionContainerReady()) {
        return { route: "mxc", process: await adapter.mxc({ assertDefinitionCurrent }) };
      }
      let absence: Awaited<ReturnType<typeof WINDOWS_BACKEND_EVIDENCE.container.refresh>>;
      const assertReady = () => {
        assertDefinitionCurrent();
        if (cause.kind === "unsupported-isolation-backend"
          && (!windowsExtensionPlatformCandidate() || absence?.state !== "absent" || absence.platformIncompatibility !== cause.code
            || !WINDOWS_BACKEND_EVIDENCE.container.isCurrent(absence))) throw refusal();
        assertManagedChildProcessAdmissionOpen(startKey);
        if (limitation && !windowsExtensionBackendAllowsHost(true)) throw ineligible();
      };
      const remember = permit.remember;
      const launched = await startWindowsExtensionJob({
        signal, attempt,
        ...(input.signal ? { lifetimeSignal: input.signal } : {}),
        image: definition.image.path, cwd: definition.cwd.path, args: definition.argv, environment: launchEnvironment,
        beforeCreate: async () => {
          if (attempt.needsHandoff("host")) await attempt.handoff("host");
          if (cause.kind === "unsupported-isolation-backend") absence = await WINDOWS_BACKEND_EVIDENCE.container.refresh();
        },
        ...(remember ? {
          remember: (assertJobReady: () => void, create: () => void) => remember(() => {
            assertJobReady();
            attempt.assertPrepare("host");
            assertReady();
          }, create),
        } : {}),
        assertCreate: () => {
          assertReady();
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
