import { windowsExtensionPlan, type SandboxWindowsSubstrateInfo } from "../shared/sandbox-capability-info.js";
import { createLogger } from "../lib/logger.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { getWindowsConfinementRoute } from "./os-sandbox.js";
import { checkBootStart, mxcQuitSignal } from "./mxc-start-watch.js";
import { onWindowsExtensionIntegrityLoss } from "./windows-extension-integrity-loss.js";
import { detectHostMxcPrerequisites, getHostWxcExecIdentity, isSharedMxcStartLoss, probeHostMxcPowerShellStart, probeHostMxcStartWithoutProxy, resolveHostWxcExecPath, type WindowsPlatformIncompatibilityCode } from "./mxc-windows.js";
import { detectMxcShellCapability, getExtensionBackendPlan, getWindowsConfinementIntentEpoch, getWindowsSandboxSubstrate, withdrawWindowsContainerRoutes } from "./sandbox-capability.js";

const log = createLogger("windows-confinement-evidence");

export type WindowsBackendState = "operational" | "absent" | "unavailable";

export interface WindowsBackendEvidence {
  readonly epoch: number;
  readonly state: WindowsBackendState;
  readonly platformIncompatibility?: WindowsPlatformIncompatibilityCode;
}

export interface WindowsBackendEvidenceProvider {
  /** Identities the evidence is bound to. Evidence gathered for other identities is void. */
  readonly route: () => readonly unknown[];
  /** Asks, off the event loop, whether the published route still has every guarantee it was published with. */
  readonly probeRoute: () => Promise<boolean>;
  /** Asks, off the event loop, whether the backend is still cleanly not installed. */
  readonly probeAbsence: () => Promise<boolean | WindowsPlatformIncompatibilityCode>;
  /** Whether the boot record publishes this backend as a confinement route. */
  readonly isRoutePublished: (substrate: SandboxWindowsSubstrateInfo) => boolean;
  /** Whether the boot record holds affirmative absence for this backend. */
  readonly isAbsentAtBoot: (substrate: SandboxWindowsSubstrateInfo) => boolean;
}

function sameRoute(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((identity, index) => Object.is(identity, right[index]));
}

interface WindowsBackendMeasurement {
  readonly epoch: number;
  readonly route: readonly unknown[] | undefined;
}

/** Owns the epoch and the exact receipt issued by its current probe. */
export class WindowsBackendEvidenceOwner {
  private epoch = 0;
  private readonly launches = new Set<Promise<boolean>>();
  private settled: (WindowsBackendEvidence & { readonly route: readonly unknown[] }) | undefined;
  private pending: { route: readonly unknown[]; receipt: Promise<WindowsBackendEvidence | undefined> } | undefined;

  constructor(readonly provider: WindowsBackendEvidenceProvider, private readonly onSuperseded?: () => void) {}

  /** One probe at a time: callers arriving during a probe share its result. */
  refresh(bootQuery?: symbol): Promise<WindowsBackendEvidence | undefined> {
    let route: readonly unknown[];
    let joined: boolean;
    try {
      route = this.provider.route();
      if (this.pending !== undefined && sameRoute(this.pending.route, route)) return this.pending.receipt;
      joined = bootQuery !== undefined && this === containerBackend && claimBootProbe(bootQuery);
    } catch {
      this.invalidate();
      return Promise.resolve(undefined);
    }
    const epoch = ++this.epoch;
    this.settled = undefined;
    const receipt = Promise.resolve().then(() => this.probe(epoch, route, joined)).finally(() => {
      if (this.pending?.receipt === receipt) this.pending = undefined;
    });
    // A boot answer has already arrived. A later caller must start a new probe.
    this.pending = joined ? undefined : { route, receipt };
    this.onSuperseded?.();
    return receipt;
  }

  // A revoked native process can still be exiting. Bound overlap across
  // route changes without starting another check for an obsolete request.
  private async probePublishedRoute(epoch: number, route: readonly unknown[]): Promise<boolean> {
    while (this.launches.size >= 2) await Promise.race(this.launches).catch(() => false);
    if (epoch !== this.epoch || !this.isSameRoute(route)) return false;
    const launch = this.provider.probeRoute();
    this.launches.add(launch);
    try { return await launch; }
    finally { this.launches.delete(launch); }
  }

  private async probe(epoch: number, route: readonly unknown[], joined: boolean): Promise<WindowsBackendEvidence | undefined> {
    if (epoch !== this.epoch) return undefined;
    let state: WindowsBackendState = "unavailable";
    let platformIncompatibility: WindowsPlatformIncompatibilityCode | undefined;
    try {
      if (!sameRoute(route, this.provider.route())) return undefined;
      // Only the role the boot record gives a backend is worth a native query.
      const substrate = getWindowsSandboxSubstrate();
      if (substrate !== null && this.provider.isRoutePublished(substrate)) {
        if (joined || await this.probePublishedRoute(epoch, route)) state = "operational";
      } else if (substrate !== null && this.provider.isAbsentAtBoot(substrate)) {
        const absence = await this.provider.probeAbsence();
        if (absence !== false) state = "absent";
        if (typeof absence === "string") platformIncompatibility = absence;
      }
    } catch {
      state = "unavailable";
    }
    // An invalidation or a route change during the probe voids its answer.
    if (epoch !== this.epoch) return undefined;
    try {
      if (sameRoute(route, this.provider.route())) {
        this.settled = { epoch, state, route, ...(platformIncompatibility === undefined ? {} : { platformIncompatibility }) };
        return this.settled;
      }
    } catch { /* No route identity, no evidence. */ }
    return undefined;
  }

  invalidate(): void {
    this.epoch += 1;
    this.settled = undefined;
    this.pending = undefined;
    this.onSuperseded?.();
  }

  /** The evidence generation and route a failure observer starts measuring against. */
  observe(): WindowsBackendMeasurement {
    try {
      return { epoch: this.epoch, route: this.provider.route() };
    } catch {
      return { epoch: this.epoch, route: undefined };
    }
  }

  /** Whether nothing has replaced the evidence since `observe` returned this generation. */
  isObserved(observed: WindowsBackendMeasurement): boolean {
    return observed.epoch === this.epoch && this.isSameRoute(observed.route);
  }

  private isSameRoute(route: readonly unknown[] | undefined): boolean {
    if (route === undefined) return false;
    try {
      return sameRoute(route, this.provider.route());
    } catch {
      return false;
    }
  }

  isCurrent(receipt: WindowsBackendEvidence): boolean {
    return receipt.epoch === this.epoch && this.current() === receipt;
  }

  current(): WindowsBackendEvidence | undefined {
    if (this.settled?.epoch !== this.epoch) return undefined;
    try {
      if (sameRoute(this.settled.route, this.provider.route())) return this.settled;
    } catch { /* Fall through to invalidation. */ }
    this.invalidate();
    return undefined;
  }
}

/** Every start of this file after boot's own goes through here: none begins after a quit, and a quit ends the running one. */
async function startUntilQuit<T>(start: (quit: AbortSignal) => Promise<T>): Promise<T> {
  mxcQuitSignal.throwIfAborted();
  const result = await start(mxcQuitSignal);
  mxcQuitSignal.throwIfAborted();
  return result;
}

function probeContainerPowerShellStart(check?: "availability") {
  return startUntilQuit(async quit => {
    const launcher = getHostWxcExecIdentity();
    await resolveHostWxcExecPath(launcher);
    return await probeHostMxcPowerShellStart(launcher, check, quit);
  });
}

/** Spacing between the fixed checks that commands can trigger: it doubles while they find nothing and starts over after a loss. */
function checkPause() {
  const { windowsContainerConfirmationMinIntervalMs: min, windowsContainerConfirmationMaxIntervalMs: max } = TOOL_TIMEOUT_POLICY;
  let intervalMs = 0;
  let notBefore = Number.NEGATIVE_INFINITY;
  return {
    running: () => performance.now() < notBefore,
    begin(lost: boolean): void {
      intervalMs = lost ? min : Math.min(max, Math.max(min, intervalMs * 2));
      notBefore = performance.now() + intervalMs;
    },
  };
}

const containerEvidenceListeners = new Set<() => void>();
const containerEvidenceChanged = () => { for (const listener of containerEvidenceListeners) listener(); };

export function onWindowsContainerEvidenceChanged(listener: () => void): () => void {
  containerEvidenceListeners.add(listener);
  return () => { containerEvidenceListeners.delete(listener); };
}

const containerBackend = new WindowsBackendEvidenceOwner({
  route: () => {
    const capability = detectMxcShellCapability();
    const plan = windowsExtensionPlan(getExtensionBackendPlan());
    const substrate = getWindowsSandboxSubstrate();
    return [getWindowsConfinementIntentEpoch(), ...getWindowsConfinementRoute(), substrate?.mxc, capability, plan,
      capability?.confidence === "verified" || plan?.selectedBackend === "mxc"
        ? getHostWxcExecIdentity() : undefined];
  },
  probeRoute: async () => (await probeContainerPowerShellStart("availability")).state === "available",
  probeAbsence: async () => {
    const support = await detectHostMxcPrerequisites();
    if (support.state !== "unavailable" || support.reason !== "container-unavailable"
      || support.containerBackendAbsent !== true || support.baseContainerApiPresent !== false) return false;
    return support.platformIncompatibility ?? true;
  },
  isRoutePublished: (substrate) => {
    const plan = windowsExtensionPlan(getExtensionBackendPlan());
    return (plan?.selectedBackend === "mxc" && plan.readiness === "ready")
      || (substrate.mxc.state === "available" && substrate.shells === "mxc" && detectMxcShellCapability()?.confidence === "verified");
  },
  isAbsentAtBoot: (substrate) => substrate.mxc.state === "unavailable" && substrate.mxc.reason === "container-unavailable"
    && substrate.mxc.containerBackendAbsent === true,
}, containerEvidenceChanged);

/** Every backend that can confine background work on Windows. Removing a backend removes its entry. */
export const WINDOWS_BACKEND_EVIDENCE = { container: containerBackend } as const;
export type WindowsBackend = keyof typeof WINDOWS_BACKEND_EVIDENCE;

/** A failed launch or a withdrawn route: nothing gathered before it may admit work. */
let containerBackendLossEpoch = 0;

export function getWindowsContainerBackendLossEpoch(): number { return containerBackendLossEpoch; }

// Only searches waiting before the native answer may claim it on their wake-up
// turn. A status event or a previously verified shell alone is never evidence.
let joining: { substrate: SandboxWindowsSubstrateInfo; queries: Set<symbol> } | undefined;
let claimBootProbe: (query: symbol) => boolean = () => false;

export function joinWindowsBootProbe(): symbol | undefined {
  if (!joining || joining.substrate !== getWindowsSandboxSubstrate()) return;
  const query = Symbol();
  joining.queries.add(query);
  return query;
}

/** Boot publishes the verified exit before the independent packet watch finishes. */
export async function probeWindowsBootContainer(launcher: string) {
  const substrate = getWindowsSandboxSubstrate();
  const before = containerBackend.observe();
  const loss = containerBackendLossEpoch;
  const route = () => [getWindowsConfinementIntentEpoch(), ...getWindowsConfinementRoute()];
  const original = route();
  const queries = new Set<symbol>();
  const flight = substrate?.mxc.state === "checking" ? { substrate, queries } : undefined;
  joining = flight;
  try {
    const { support, measurement: whole } = await checkBootStart(early => probeHostMxcPowerShellStart(launcher, early));
    const measurement = whole.then(result =>
      result.state === "available" && loss === containerBackendLossEpoch && sameRoute(original, route())
        ? result.rawIpProbe : undefined,
    ).catch(() => undefined);
    if (support.state !== "available" || !queries.size || joining !== flight || !containerBackend.isObserved(before)) {
      return { support, measurement };
    }
    return { support, measurement, published: () => {
      const current = containerBackend.observe();
      if (current.epoch !== before.epoch || !sameRoute(original, route()) || getWindowsSandboxSubstrate()?.shells !== "mxc") return;
      // Publication already woke the original waiters. Drop any unclaimed
      // answers before the next turn, even when this route stays unchanged.
      claimBootProbe = query => queries.delete(query) && loss === containerBackendLossEpoch
        && containerBackend.isObserved(current) && getHostWxcExecIdentity() === launcher;
      queueMicrotask(() => { claimBootProbe = () => false; });
    } };
  } finally {
    if (joining === flight) joining = undefined;
  }
}

/**
 * Whether PowerShell was seen to start in a container without a proxy entry. Only a parser asks: until this is proven, and
 * once a fixed start did not pass, the parser keeps the form of every other shell. Only a fixed check writes it. A parser
 * that ended without an answer causes a check, whose result no parsed text can choose.
 */
let parserStart: { readonly launcher: string; proven: boolean } | undefined;
let parserStartCheck: Promise<void> | undefined;
const parserStartPause = checkPause();

export function parserStartsWithoutProxy(launcher: string): boolean {
  return parserStart?.proven === true && parserStart.launcher === launcher;
}

async function judgeParserStart(record: NonNullable<typeof parserStart>): Promise<void> {
  const before = record.proven;
  const reason = await startUntilQuit(quit => probeHostMxcStartWithoutProxy(record.launcher, quit))
    .then(result => result.state === "available" ? undefined : result.reason, () => "launch-rejected");
  if (mxcQuitSignal.aborted || parserStart !== record) return;
  record.proven = reason === undefined;
  if (reason !== undefined) log.warn({ reason }, "the PowerShell parser keeps its proxy entry until restart");
  else if (!before) log.info("the PowerShell parser starts without a proxy entry");
}

/** Boot's own check, after the shell route is published. Nothing waits for it. */
export async function checkParserStart(launcher: string): Promise<void> {
  parserStart = { launcher, proven: false };
  await judgeParserStart(parserStart);
}

/** After a parser without a proxy entry ended without an answer: any fixed start that does not pass takes the form back. */
export function recheckParserStart(): Promise<void> {
  const record = parserStart;
  if (record?.proven !== true) return Promise.resolve();
  if (parserStartCheck !== undefined) return parserStartCheck;
  if (parserStartPause.running()) return Promise.resolve();
  parserStartCheck = judgeParserStart(record).finally(() => {
    parserStartPause.begin(!record.proven);
    parserStartCheck = undefined;
  });
  return parserStartCheck;
}

/** Voids the named evidence now. Asynchronous failure observers report through `reportWindowsBackendLoss` instead. */
export function invalidateWindowsBackendEvidence(_backend?: WindowsBackend): void {
  containerBackendLossEpoch += 1;
  containerBackend.invalidate();
}

onWindowsExtensionIntegrityLoss(invalidateWindowsBackendEvidence);

declare const WINDOWS_BACKEND_OBSERVATION: unique symbol;
/** What a failure observer measured against: one backend's evidence generation and route. */
export interface WindowsBackendObservation { readonly [WINDOWS_BACKEND_OBSERVATION]: true; readonly backend: WindowsBackend }

type ContainerObservationScope = "shell" | "extension" | "common";
interface ObservedWindowsBackend {
  scope: ContainerObservationScope;
  measured: WindowsBackendMeasurement;
  extensionEpoch: number;
  extensionRoute: readonly unknown[];
}

const observations = new WeakMap<WindowsBackendObservation, ObservedWindowsBackend>();
const extensionRoute = () => [
  getWindowsConfinementIntentEpoch(), ...getWindowsConfinementRoute(), getWindowsSandboxSubstrate()?.mxc,
  windowsExtensionPlan(getExtensionBackendPlan()),
];

/** Taken before a failure observer starts measuring, so its later report can only reach the evidence it measured. */
export function observeWindowsBackend(backend: WindowsBackend, scope: ContainerObservationScope = "common"): WindowsBackendObservation {
  const observation = Object.freeze({ backend }) as WindowsBackendObservation;
  observations.set(observation, { scope, measured: WINDOWS_BACKEND_EVIDENCE[backend].observe(),
    extensionEpoch: containerBackendLossEpoch, extensionRoute: extensionRoute() });
  return observation;
}

/** Revokes the evidence the observer measured. A report that outlived that evidence is dropped: it changes nothing. */
export function reportWindowsBackendLoss(observation: WindowsBackendObservation): boolean {
  const observed = observations.get(observation);
  return observed !== undefined && applyWindowsBackendLoss(observed);
}

function applyWindowsBackendLoss(observed: ObservedWindowsBackend): boolean {
  const shellLost = observed.scope !== "extension" && containerBackend.isObserved(observed.measured);
  const extensionLost = observed.scope !== "shell" && containerBackendLossEpoch === observed.extensionEpoch
    && sameRoute(observed.extensionRoute, extensionRoute());
  if (shellLost) containerBackend.invalidate();
  if (extensionLost) {
    containerBackendLossEpoch += 1;
    if (observed.scope === "common") withdrawWindowsContainerRoutes();
    containerEvidenceChanged();
  }
  return shellLost || extensionLost;
}

let confirmation: Promise<void> | undefined;
const confirmationPause = checkPause();

/**
 * Tests the shared backend with a fixed command after an ambiguous shell completion. One confirmation runs at a time and
 * every completion arriving meanwhile shares it. The next one waits out an interval that doubles while no loss is
 * confirmed. A skipped or inconclusive confirmation establishes nothing: it neither revokes nor admits.
 */
export function recheckWindowsContainerBackendAfterShellFailure(dispatch?: WindowsBackendObservation): Promise<void> {
  if (dispatch !== undefined) {
    const observed = observations.get(dispatch);
    if (dispatch.backend !== "container" || observed === undefined || !containerBackend.isObserved(observed.measured)) return Promise.resolve();
  }
  if (confirmation !== undefined) return confirmation;
  if (confirmationPause.running()) return Promise.resolve();
  const route = extensionRoute();
  const flight: Promise<void> = (async () => {
    let lossReason: "probe-failed" | "runtime-root-unproved" | undefined;
    try {
      const result = await probeContainerPowerShellStart();
      if (result.state === "unavailable" && isSharedMxcStartLoss(result)) {
        lossReason = result.reason === "runtime-root-unproved" ? result.reason : "probe-failed";
      }
    } catch { /* An inconclusive check cannot establish shared backend loss. */ }
    // Refreshes cannot republish a withdrawn route. A loss on another boot or relay must leave this route alone.
    if (lossReason !== undefined && sameRoute(route, extensionRoute())) {
      withdrawWindowsContainerRoutes(lossReason);
      invalidateWindowsBackendEvidence("container");
    }
    confirmationPause.begin(lossReason !== undefined);
  })().finally(() => {
    if (confirmation === flight) confirmation = undefined;
  });
  confirmation = flight;
  return flight;
}

/** Probes every backend for the calling operation and returns what each probe established. */
export async function refreshWindowsBackendEvidence(bootQuery?: symbol): Promise<ReadonlyMap<WindowsBackendEvidenceOwner, WindowsBackendEvidence | undefined>> {
  const receipts = await Promise.all(Object.values(WINDOWS_BACKEND_EVIDENCE).map(async (owner) => [owner, await owner.refresh(bootQuery)] as const));
  return new Map(receipts);
}
