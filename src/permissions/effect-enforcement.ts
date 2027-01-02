import { nobodyToAsk, startedOnCommandLine } from "../shared/turn-start.js";
import type { TurnContent } from "../shared/turn-content.js";
import type { ApprovalPort } from "./approval-gate.js";
import { rethrowLocalityFailure, withLocalityDecision } from "../shared/local-path-io.js";
import { assertWindowsTarget, observeWindowsTarget, TargetIdentityChangedError, type TargetSeal } from "./target-seal.js";
import { isDirectRuleAsk, isNoApproverDenial } from "./decision-pipeline.js";
import { bindPendingAnswerRequest, openPendingAnswerCard, personAnswerStands, saveStandingAnswerRule, spendStandingAnswer, type PendingAnswerVerdict, type StandingAnswer } from "./pending-answer-policy.js";
import { refreshRemoteControllerBoundToSession, isRemoteControllerBoundToSession, remoteControllerOriginOf, type RemoteControllerAuthority } from "../shared/chat-origin.js";
// Actual host effects enter the common permission pipeline before recording and execution.
// Authorize before recording and execution; network audit also records denied attempts. Invalid input snapshots never reach implementation.
import { errorMessage } from "../shared/error-message.js";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ApprovalGate, ApprovalChoice, AnsweredRecord, AnsweredProvenance } from "./approval-gate.js";
import type { PermissionCheckContext, PermissionCheckResult, PermissionManager } from "./permission-manager.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { canonicalizePathForMatch, caseFoldForMatch, foldCanonicalPathSeparators } from "./sensitive-paths.js";
import { NO_APPROVER_MESSAGE } from "./decision-pipeline.js";
import { issueHostNetworkSubject } from "./host-network-subject.js";
import type { ApprovalSurface } from "../shared/authorization-required.js";
import {
  CHOKEPOINT_EFFECT,
  HOSTAPI_EFFECT_BY_PATH,
  writeClassifiedPaths,
  type Effect,
  type StaticChokepointKind,
} from "./effect-kind.js";
import { isPlainNamespace, INSTRUMENTED } from "./hostapi-effect-recorder.js";

// Actual asynchronous effects are mandatory inside tool calls; network effects authorize inline per hop.
export const ENFORCEMENT_EXCLUSIONS: ReadonlyMap<string, string> = new Map([
  // The lone VERB-derived egress — gated INLINE in its host closure from the single verb snapshot that also self-records + pins the wire (so the gate's read/write class can never diverge from what is sent). NOT ungated: it is caught at the SAME effect-gate, just inline. The generic wrapper skips it precisely because it self-gates.
  ["hostFetch", "verb-derived egress — self-gated INLINE in its closure (same effect-gate, not ungated); the generic wrapper skips it",
  ],
]);

// Gated paths and explicit exclusions must partition every write path; new async writes gate automatically and unexcluded sync writes fail completeness. Recheck effects per call so a later read classification passes through without prompting.
export const GATED_EFFECT_PATHS: ReadonlySet<string> = (() => {
  const gated = new Set<string>();
  for (const path of writeClassifiedPaths()) {
    if (ENFORCEMENT_EXCLUSIONS.has(path)) continue;
    // Only an ALREADY-async method can be gated by the await-based wrapper. A write-classified, non-excluded, NON-async path is a design gap the completeness test rejects — it is left out of the gated set here (it is also absent from the exclusions), so the partition assertion fails CI.
    if (HOSTAPI_EFFECT_BY_PATH[path]?.async) gated.add(path);
  }
  return gated;
})();

// Reads with filesystem targets must still pass admission, path floors and explicit rules.
export const pathReadEffectPaths: ReadonlySet<string> = new Set(Object.entries(HOSTAPI_EFFECT_BY_PATH)
  .filter(([, spec]) => spec.async && spec.kind === "storageRead")
  .map(([path]) => path));

// The executor binds a context for each invocation; exact one-shot grants live only in that frame.
export interface EffectGateContext {
  readonly assertShellAttendance?: () => void;
  /** The command of this call was let through to a host. */
  readonly onNetworkContact?: () => void;
  // True iff this invocation runs in a headless/routine policy lane.
  readonly headless: boolean;
  // Whether this host process can present and settle a local approval.
  readonly approvalSurface?: ApprovalSurface;
  // The executing tool's name — surfaced in the approval dock.
  readonly toolName: string;
  readonly toolUseId?: string;
  // The conversation whose turn is blocked on this effect, when there is one. It decides which tile draws the modal; without it the ask is drawn as a lane card in the focused pane, with no transcript waiting on it. Absent for effects raised outside a turn (a plugin's own background work).
  readonly sessionId?: string;
  /** Host-selected panel delivery; the session still scopes review and grants. */
  readonly unattributedApproval?: true;
  /** The extension's own page made the call, so its effects pass wherever the extension's approved background work passes. */
  readonly ownExtensionPage?: true;
  /** What the turn had taken in when this call began. A helper that the call starts takes it over; no decision of this gate reads it. */
  readonly content?: TurnContent;
  // Invocation-scoped `allow-once` descriptor keys (discarded when the frame pops).
  readonly onceGrants: Set<string>;
  readonly executionCwd?: string;
  readonly permissionContext?: Pick<PermissionCheckContext, "admissionDenial" | "typedAddressesHold" | "floor" | "exfiltration" | "manualRerun" | "start" | "remoteControllerAuthority" | "permissionStoreError">;
  readonly abortSignal?: AbortSignal;
  /** Plugin work outside any tool call: never asks; only the background scope approved for this manifest runs. */
  readonly standalone?: true;
}

const gateContextStorage = new AsyncLocalStorage<EffectGateContext>();
const storageTargetSeal = new AsyncLocalStorage<TargetSeal>();

export function verifyStorageEffectTargets(): void {
  const seal = storageTargetSeal.getStore();
  if (seal) holdEffectTargets(seal);
}
const noApproverLatch = new WeakMap<EffectGateContext, (permission?: PermissionCheckResult) => void>();
export type EffectApprovalRefusal = Extract<PendingAnswerVerdict, { kind: "recheck-failed" | "denied" }>
  | { readonly kind: "host-refused"; readonly reason: string }
  | { readonly kind: "person-denied"; readonly reason: string; readonly provenance: AnsweredProvenance };
const approvalRefusalLatch = new WeakMap<EffectGateContext, (verdict: EffectApprovalRefusal) => void>();
// The frame a plugin child named for a request the host cannot tell apart from a sibling call's.
const unattributedFrames = new AsyncLocalStorage<EffectGateContext>();
/** The child request an effect of this frame came from. It is kept beside the frame because frames are compared by identity. */
const effectRequests = new AsyncLocalStorage<{ readonly frame: EffectGateContext; readonly signal: AbortSignal }>();
const UNATTRIBUTED_EFFECT_REASON = "another call of this plugin is active under the same permissions, so the host cannot tell which call asks; retry when one has finished";
/** Frames whose invocation returned; work left running there keeps no once-grant. */
const poppedFrames = new WeakSet<EffectGateContext>();

// Run `fn` with an effect-gate context bound for the async chain of one tool invocation. A fresh `allow-once` grant set is minted per call so once-grants never leak across invocations. AsyncLocalStorage propagates through the loopback transport (the same path the effect ledger relies on), so the per-plugin hostApi closures see this context when they reach a gated effect.
export function runWithEffectGateContext<T>(
  context: Omit<EffectGateContext, "onceGrants">,
  fn: () => Promise<T>,
  onNoApprover?: (permission?: PermissionCheckResult) => void,
  onApprovalRefusal?: (verdict: EffectApprovalRefusal) => void,
): Promise<T> {
  const frame: EffectGateContext = { ...context, onceGrants: new Set<string>() };
  if (onNoApprover) noApproverLatch.set(frame, onNoApprover);
  if (onApprovalRefusal) approvalRefusalLatch.set(frame, onApprovalRefusal);
  const pop = () => {
    poppedFrames.add(frame);
    frame.onceGrants.clear();
  };
  let result: Promise<T>;
  try {
    result = gateContextStorage.run(frame, fn);
  } catch (error) {
    pop();
    throw error;
  }
  return Promise.resolve(result).finally(pop);
}

/** Run a child's request in `frame`, which the child named while another live call would authorize the effect alike. Its effects
 * pass on a standing allow only: none asks, spends the frame's once-grants or ends the frame's call. */
export function runUnattributedEffectRequest<R>(frame: EffectGateContext, fn: () => R): R {
  return unattributedFrames.run(frame, fn);
}

/** Run a child's request in the current frame. A card it raises goes when `signal` says that its asker is gone. */
export function runEffectRequest<R>(signal: AbortSignal, fn: () => R): R {
  const frame = gateContextStorage.getStore();
  return frame === undefined ? fn() : effectRequests.run({ frame, signal }, fn);
}

function unattributed(frame: EffectGateContext): boolean {
  return unattributedFrames.getStore() === frame;
}

/** Capture the host denial signal for a socket callback that outlives this async frame. */
export function captureEffectNoApprover(): (() => void) | undefined {
  const frame = gateContextStorage.getStore();
  return frame === undefined || unattributed(frame) ? undefined : noApproverLatch.get(frame);
}

// Read the ambient effect-gate context, or `undefined` outside a gated invocation.
export function currentEffectGateContext(): EffectGateContext | undefined {
  return gateContextStorage.getStore();
}

/** Whether two frames authorize an effect alike; display text, display fields and once-grants are not compared. */
export function sameEffectAuthority(a: EffectGateContext | undefined, b: EffectGateContext | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const pa = a.permissionContext ?? {};
  const pb = b.permissionContext ?? {};
  return a.headless === b.headless && a.approvalSurface === b.approvalSurface && a.sessionId === b.sessionId
    && a.unattributedApproval === b.unattributedApproval && a.ownExtensionPage === b.ownExtensionPage && a.executionCwd === b.executionCwd
    && pa.admissionDenial?.code === pb.admissionDenial?.code && pa.floor?.code === pb.floor?.code
    && (pa.exfiltration === undefined) === (pb.exfiltration === undefined)
    && pa.manualRerun === pb.manualRerun && startedOnCommandLine(pa.start) === startedOnCommandLine(pb.start) && pa.start?.commandLineAllow === pb.start?.commandLineAllow
    && sameRemoteController(pa.remoteControllerAuthority, pb.remoteControllerAuthority) && pa.permissionStoreError === pb.permissionStoreError;
}

// Remote controllers are rebuilt per call, so they compare by binding value; the host-private guards must be the same instance.
function sameRemoteController(a: RemoteControllerAuthority | undefined, b: RemoteControllerAuthority | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.kind !== b.kind || a.actorId !== b.actorId) return false;
  if (a.kind === "tailnet-controller" && b.kind === "tailnet-controller") {
    return a.pairedShareGuard === b.pairedShareGuard && canonicalStringify(a.pairedShare ?? null) === canonicalStringify(b.pairedShare ?? null);
  }
  if (a.kind === "own-computer" && b.kind === "own-computer") return a.isCurrent === b.isCurrent;
  return a.kind === "platform-bridge" && b.kind === "platform-bridge"
    && a.bridgeGuard === b.bridgeGuard && canonicalStringify(a.bridgeBinding) === canonicalStringify(b.bridgeBinding);
}

// Process-local grants bind the complete payload and physical paths; session and invocation scopes never cross their boundaries.
const descriptorGrants = new Map<string, { choice: ApprovalChoice; sessionId: string | undefined }>();

// Copy data-bearing containers once; capabilities retain their identity but can never produce a reusable grant.
export function snapshotEffectArguments(input: readonly unknown[]): { args: unknown[]; identity: unknown; reusable: boolean } {
  let reusable = true;
  const ancestors = new WeakSet<object>();
  const copy = (value: unknown, depth: number): { value: unknown; identity: unknown } => {
    if (depth > 100) throw new Error("Effect input exceeds the supported depth");
    if (value === null) return { value, identity: ["null"] };
    const type = typeof value;
    if (typeof value === "function" || typeof value === "symbol") {
      reusable = false;
      return { value, identity: ["capability", randomUUID()] };
    }
    if (typeof value !== "object") return { value, identity: [type, typeof value === "bigint" ? String(value) : typeof value === "number" && !Number.isFinite(value) ? String(value) : value] };
    if (value instanceof URL) return { value: new URL(value.href), identity: ["url", value.href] };
    if (value instanceof URLSearchParams) return { value: new URLSearchParams(value), identity: ["parameters", value.toString()] };
    if (value instanceof Headers) return { value: new Headers(value), identity: ["headers", Array.from(value.entries())] };
    if (value instanceof Date) return { value: new Date(value.getTime()), identity: ["date", value.toISOString()] };
    if (typeof Blob !== "undefined" && value instanceof Blob) {
      reusable = false;
      return { value: new Blob([value], { type: value.type }), identity: ["immutable-blob", value.type, value.size, randomUUID()] };
    }
    if (typeof FormData !== "undefined" && value instanceof FormData) {
      const snapshot = new FormData();
      const entries: unknown[] = [];
      for (const [name, entry] of value.entries()) {
        if (typeof entry === "string") {
          snapshot.append(name, entry);
          entries.push([name, ["string", entry]]);
        } else {
          snapshot.append(name, new Blob([entry], { type: entry.type }), entry.name);
          reusable = false;
          entries.push([name, ["immutable-file", entry.name, entry.type, entry.size, randomUUID()]]);
        }
      }
      return { value: snapshot, identity: ["form-data", entries] };
    }
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const copied = Uint8Array.from(bytes);
      return { value: value instanceof ArrayBuffer ? copied.buffer : Buffer.isBuffer(value) ? Buffer.from(copied) : value instanceof DataView ? new DataView(copied.buffer) : copied,
        identity: ["bytes", Object.getPrototypeOf(value).constructor.name, Buffer.from(copied).toString("base64")] };
    }
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
      reusable = false;
      return { value, identity: ["capability", randomUUID()] };
    }
    if (ancestors.has(value)) throw new Error("Effect input cannot contain cycles");
    ancestors.add(value);
    const result: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
    const entries: unknown[] = [];
    for (const key of Object.keys(value)) {
      const item = copy((value as Record<string, unknown>)[key], depth + 1);
      Object.defineProperty(result, key, { value: item.value, enumerable: true, writable: false, configurable: false });
      entries.push([key, item.identity]);
    }
    ancestors.delete(value);
    return { value: Object.freeze(result), identity: [Array.isArray(value) ? "array" : "record", entries] };
  };
  const snapshot = copy(input, 0);
  return { args: snapshot.value as unknown[], identity: snapshot.identity, reusable };
}

// These data APIs serialize their value after path I/O; materialize that serialization before permission can await.
function snapshotMethodArguments(methodPath: string, input: readonly unknown[]): ReturnType<typeof snapshotEffectArguments> {
  if (methodPath !== "storage.writeJson") return snapshotEffectArguments(input);
  if (input[2] !== undefined && typeof input[2] !== "number") throw new Error("JSON storage indentation must be a number");
  const serialized = JSON.stringify(input[1]);
  if (serialized === undefined) throw new Error("JSON storage requires a serializable value");
  return snapshotEffectArguments([input[0], JSON.parse(serialized), ...input.slice(2)]);
}

// Streaming bodies have not produced their bytes yet; a tool invocation cannot approve unknown future content.
export function assertSnapshotableRequestBody(body: unknown): void {
  if (!currentEffectGateContext() || body === null || body === undefined || typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
    || body instanceof URLSearchParams || typeof Blob !== "undefined" && body instanceof Blob || typeof FormData !== "undefined" && body instanceof FormData) return;
  throw new Error("Tool network effects require a snapshotable request body");
}

function descriptorKey(pluginId: string, methodPath: string, identity: unknown): string {
  return createHash("sha256").update(canonicalStringify([pluginId, methodPath, identity])).digest("hex");
}

type EffectPath = { lexical: string; canonical: string; effect: "read" | "write" };

function isOwnStorageMethod(path: string): boolean {
  return path.startsWith("storage.") || path === "publishWorkerOutput";
}

function effectPaths(methodPath: string, effect: Effect, args: readonly unknown[], resolveStoragePath?: (relativePath: string) => string,
  canonicalize = canonicalizePathForMatch): EffectPath[] {
  return withLocalityDecision(() => {
    const paths: EffectPath[] = [];
    if (isOwnStorageMethod(methodPath)) {
      const relativePath = methodPath === "storage.list" && args[0] === undefined ? "." : args[0];
      if (typeof relativePath !== "string" || !resolveStoragePath) throw new Error("Storage effects require a bound path resolver");
      const lexical = resolveStoragePath(relativePath);
      paths.push({ lexical, canonical: canonicalize(lexical), effect });
    }
    if (methodPath === "spawnWorker") {
      const worker = args[0];
      if (worker !== null && typeof worker === "object") {
        for (const [field, effect] of [["allowReadPaths", "read"], ["allowWritePaths", "write"]] as const) {
          const grants = (worker as Record<string, unknown>)[field];
          if (Array.isArray(grants)) for (const path of grants) {
            if (typeof path !== "string") throw new Error("Worker filesystem grants must be paths");
            paths.push({ lexical: path, canonical: canonicalize(path), effect });
          }
        }
      }
    }
    return paths;
  });
}

/** The effect's paths and own-storage root, observed in one decision and sealed for every later check up to the effect. */
interface SealedEffectTargets {
  paths: EffectPath[];
  storageRoot: string | undefined;
  seal: TargetSeal;
}

function sealEffectTargets(methodPath: string, effect: Effect, args: readonly unknown[], resolveStoragePath?: (relativePath: string) => string): SealedEffectTargets {
  const observe = () => {
    const observations = new Map<string, ReturnType<typeof observeWindowsTarget>>();
    const canonicalize = (path: string): string => {
      let observation = observations.get(path);
      if (observation === undefined) {
        observation = observeWindowsTarget(path);
        observations.set(path, observation);
      }
      return foldCanonicalPathSeparators(observation.path);
    };
    const paths = effectPaths(methodPath, effect, args, resolveStoragePath, canonicalize);
    const relativePath = methodPath === "storage.list" && args[0] === undefined ? "." : args[0];
    const firstPath = paths[0];
    const storageRoot = resolveStoragePath && firstPath
      ? canonicalize(isOwnStorageMethod(methodPath) && relativePath === "." ? firstPath.lexical : resolveStoragePath("."))
      : undefined;
    return { paths, storageRoot, observations };
  };
  const expected = withLocalityDecision(observe);
  const seal: TargetSeal = {
    verify: () => withLocalityDecision(() => {
      const current = observe();
      if (current.observations.size !== expected.observations.size || current.storageRoot !== expected.storageRoot
        || current.paths.some((path, index) => path.lexical !== expected.paths[index]?.lexical)) throw new TargetIdentityChangedError();
      for (const [path, observation] of expected.observations) {
        const actual = current.observations.get(path);
        if (actual === undefined) throw new TargetIdentityChangedError();
        assertWindowsTarget(observation, actual);
      }
    }),
  };
  return { paths: expected.paths, storageRoot: expected.storageRoot, seal };
}

function insideOwnStorage(paths: readonly EffectPath[], storageRoot: string | undefined): boolean {
  if (storageRoot === undefined || paths.length === 0) return false;
  const root = caseFoldForMatch(storageRoot);
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return paths.every(({ canonical }) => {
    const path = caseFoldForMatch(canonical);
    return path === root || path.startsWith(prefix);
  });
}

function assertEffectPaths(paths: readonly EffectPath[]): void {
  if (paths.some((path) => canonicalizePathForMatch(path.lexical) !== path.canonical)) {
    throw new Error("Effect target changed during approval");
  }
}

function holdEffectTargets(seal: TargetSeal): void {
  withLocalityDecision(() => {
    try {
      seal.verify();
    } catch (error) {
      rethrowLocalityFailure(error);
      throw new Error("Effect target changed during approval");
    }
  });
}

const PERSON_EFFECT_DENIAL_REASON = "the user denied the effect approval";

// Thrown by the effect-gate when a mutating effect is denied; surfaced as a tool error.
export class EffectBoundaryDeniedError extends Error {
  readonly pluginId: string;
  readonly methodPath: string;
  readonly target: string | undefined;
  readonly reason: "denied" | "headless" | "approval-unavailable";
  constructor(pluginId: string, methodPath: string, target: string | undefined, reason: "denied" | "headless" | "approval-unavailable", reasonText?: string,
  ) {
    const where = target ? `${methodPath} → ${target}` : methodPath;
    const detail =
      reason === "headless"
        ? NO_APPROVER_MESSAGE
        : reason === "approval-unavailable"
          ? NO_APPROVER_MESSAGE
          : PERSON_EFFECT_DENIAL_REASON;
    super(
      `[effect-gate] plugin '${pluginId}' blocked from ${where}: ${reasonText ?? detail}`,
    );
    this.name = "EffectBoundaryDeniedError";
    this.pluginId = pluginId;
    this.methodPath = methodPath;
    this.target = target;
    this.reason = reason;
  }
}

// Dependencies the effect-gate needs at a chokepoint.
export interface EffectEnforcementDeps {
  // The calling plugin's id, bound at hostApi construction (never plugin-supplied at call time).
  readonly pluginId: string;
  // Await the main-process gate before allowing the effect.
  readonly approvalGate: ApprovalGate;
  readonly permissionManager?: PermissionManager;
  readonly resolveStoragePath?: (relativePath: string) => string;
  readonly resolveWorkerOutputPath?: (relativePath: string) => string;
  // Revalidate the exact HostApi incarnation after an async approval wait and immediately before the approved effect executes.
  readonly assertActive: () => void;
  /** Whether a standalone effect on this path and target is inside the background scope approved for the running plugin. */
  readonly standaloneScope?: StandaloneScope;
}

export type StandaloneScope = (methodPath: string, target: string | undefined) => boolean | Promise<boolean>;

// The person's approval of the declared scope is the explicit allow for these category asks; floors, guardrails, secret reads, ask rules and unknown reasons still need a person.
const CARD_ANSWERED_ASKS: ReadonlySet<string> = new Set(["file-write", "shell-approval", "network-approval"]);

function cardAnswersAsk(manager: PermissionManager, permission: PermissionCheckResult, ownStorageWrite: boolean): boolean {
  if (permission.decision !== "ask") return false;
  const request = permission.pipelineRequest;
  if (permission.forceModal === true) {
    // Plugin storage sits in the app home, so every own-storage write meets that floor; the rest of the policy still decides.
    if (!ownStorageWrite || permission.reasonCode !== "protected-path" || permission.reason !== "application-home" || !request) return false;
    return ordinaryUnderReview(manager, permission);
  }
  if (permission.reasonCode === "review-required") return request !== undefined && ordinaryUnderReview(manager, permission);
  return permission.reasonCode !== undefined && CARD_ANSWERED_ASKS.has(permission.reasonCode);
}

// Automatic review stands in for every ask, so decide without it to see whether a person would face only a category ask.
function ordinaryUnderReview(manager: PermissionManager, permission: PermissionCheckResult): boolean {
  const decided = manager.ordinaryEffectDecision(permission);
  if (!decided) return false;
  return decided.outcome === "allow" || decided.outcome === "sandbox-auto" || decided.outcome === "ask" && CARD_ANSWERED_ASKS.has(decided.reasonCode);
}

const EFFECT_ANSWER_REFUSED = "Permission policy changed during effect approval";

// Spend the effect card's own standing answer on its effect and leave the grant the person chose. Nothing else resumes an asked effect.
function resumeAskedEffect(answer: StandingAnswer | undefined, action: string, grant: { key: string; ctx: EffectGateContext } | undefined): void {
  const stood = spendStandingAnswer(answer, "effect", action);
  if (stood === undefined) throw new Error(EFFECT_ANSWER_REFUSED);
  if (grant === undefined) return;
  const { choice } = stood.decision;
  if (choice === "allow-once") {
    if (!poppedFrames.has(grant.ctx)) grant.ctx.onceGrants.add(grant.key);
  } else if (choice === "allow-session" || choice === "allow-always") {
    descriptorGrants.set(grant.key, { choice, sessionId: grant.ctx.sessionId });
  }
}

// Standalone lifecycle work is outside tool policy. Tool effects are evaluated independently of their enclosing tool's approval.
export async function gateMutatingEffect(params: {
  pluginId: string;
  methodPath: string;
  effect: Effect;
  target: string | undefined;
  input?: readonly unknown[];
  /** Host-only display projection; permission identity always hashes the complete input above. */
  reviewInput?: readonly unknown[];
  capabilityBound?: boolean;
  resolveStoragePath?: (relativePath: string) => string;
  approvalGate: ApprovalGate;
  permissionManager?: PermissionManager;
  standaloneScope?: StandaloneScope;
  /** Targets the caller sealed before this gate and holds again at its effect; the judgment holds them too. */
  targets?: SealedEffectTargets;
  /** The fetch layer followed this hop from a Location header, with no body, no host credential and only allow-listed plugin headers. */
  serverRedirect?: boolean;
}): Promise<void> {
  if (params.effect !== "write" && params.methodPath !== "hostFetch" && !pathReadEffectPaths.has(params.methodPath)) return;
  const ctx = currentEffectGateContext();
  if (!ctx) return;
  const request = effectRequests.getStore();
  const requestSignal = request?.frame === ctx ? request.signal : undefined;
  const abortSignal = requestSignal && ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, requestSignal]) : requestSignal ?? ctx.abortSignal;
  const manager = params.permissionManager;
  if (!manager) throw new Error("Effect enforcement requires a permission manager");

  const snapshot = snapshotMethodArguments(params.methodPath, params.input ?? []);
  const executionCwd = ctx.executionCwd ?? process.cwd();
  await manager.ensureProjectRulesLoaded(executionCwd);
  const headless = nobodyToAsk(ctx);
  const windows = process.platform === "win32";
  let paths: EffectPath[] = [];
  let key = "";
  let remembered: ApprovalChoice | undefined;
  const identifyEffect = (effectPaths: EffectPath[]): void => {
    paths = effectPaths;
    key = descriptorKey(params.pluginId, params.methodPath, [snapshot.identity, paths,
      ...(params.input === undefined || params.capabilityBound ? [randomUUID()] : [])]);
    const storedGrant = descriptorGrants.get(key);
    remembered = storedGrant?.choice === "allow-session" && storedGrant.sessionId !== ctx.sessionId ? undefined : storedGrant?.choice;
  };
  if (!windows) identifyEffect(effectPaths(params.methodPath, params.effect, snapshot.args, params.resolveStoragePath));
  const authNavigation = params.methodPath === "openAuthWindow" || params.methodPath === "openAuthPartitionViewer";
  const network = params.methodPath === "hostFetch" || params.methodPath === "openExternalUrl" || authNavigation;
  const worker = params.methodPath === "spawnWorker" && snapshot.args[0] !== null && typeof snapshot.args[0] === "object" ? snapshot.args[0] as Record<string, unknown> : undefined;
  const workerCommand = worker && typeof worker.command === "string" && (!worker.args || Array.isArray(worker.args) && worker.args.every((arg) => typeof arg === "string"))
    ? [worker.command, ...((worker.args as string[] | undefined) ?? [])].map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ") : undefined;
  const category = network ? "network" : workerCommand ? "shell" : params.effect === "read" ? "read" : "write";

  const authOptions = authNavigation && snapshot.args[0] !== null && typeof snapshot.args[0] === "object" ? snapshot.args[0] as Record<string, unknown> : undefined;
  const actualUrl = authNavigation ? authOptions?.url : network ? snapshot.args[0] : undefined;
  if (network && typeof actualUrl !== "string") throw new Error("Network effects require the exact URL");
  if (network && snapshot.args[1] !== null && typeof snapshot.args[1] === "object") {
    assertSnapshotableRequestBody((snapshot.args[1] as Record<string, unknown>).body);
  }
  // Owner decisions 2026-12-21: a server-issued redirect to an approved background destination skips the URL-tail credential, length and opaque-payload screens.
  const serverRedirect = params.serverRedirect === true && params.methodPath === "hostFetch" && ctx.standalone === true
    && await params.standaloneScope?.(params.methodPath, params.target) === true;
  // No enclosing-tool grant is reused: exact payloads have independent policy and cache identities.
  const effectToolName = `effect_${params.methodPath.replaceAll(".", "_")}`;
  const effectContext = (): PermissionCheckContext => ({
    ...ctx.permissionContext,
    headless,
    approvalCacheKey: key,
    invocationSubject: { effect: key }, invocationCwd: executionCwd,
    projectRulesCwd: executionCwd,
    sessionId: ctx.sessionId,
    paths,
    ...(params.methodPath === "config.set" && !ctx.ownExtensionPage ? { floor: ctx.permissionContext?.floor ?? { code: "protected-path" as const, reason: "Plugin configuration is a protected control surface." } } : {}),
    ...(network ? { ruleSubject: issueHostNetworkSubject({ url: actualUrl as string, ...(serverRedirect ? { serverRedirect: true as const } : {}) }) } : workerCommand ? { ruleSubject: { kind: "shell" as const, dialect: "bash" as const, command: workerCommand, cwd: process.cwd() }, shellExecution: { runsSandboxed: false } } : {}),
    ...(remembered === "deny-always" ? { admissionDenial: { code: "effect-denied", reason: "The user denied this exact effect." } } : {}),
  });
  const initialEffect = () => manager.checkDetailed(effectToolName, "plugin", category, undefined, effectContext(), { signal: abortSignal });
  // The paths, their policy and the own-storage root are one judgment; its seal holds them up to the effect.
  const judged = windows ? withLocalityDecision(() => {
    const sealed = params.targets ?? sealEffectTargets(params.methodPath, params.effect, snapshot.args, params.resolveStoragePath);
    if (params.targets) holdEffectTargets(params.targets.seal);
    identifyEffect(sealed.paths);
    return { permission: initialEffect(), storageRoot: sealed.storageRoot, seal: sealed.seal };
  }) : undefined;
  const assertTargets = (): void => {
    if (judged) holdEffectTargets(judged.seal);
    else assertEffectPaths(paths);
  };
  const ownStorageRoot = (): string | undefined => {
    if (judged) return judged.storageRoot;
    if (paths.length > 0 && params.resolveStoragePath) return canonicalizePathForMatch(params.resolveStoragePath("."));
  };
  const initial = judged?.permission ?? initialEffect();
  let permission = "pending" in initial ? await initial.pending : initial;
  const original = permission;
  const checkEffect = (): PermissionCheckResult =>
    manager.checkDetailed(effectToolName, "plugin", category, undefined, effectContext(), { recheck: original });
  if ("pending" in initial) {
    abortSignal?.throwIfAborted();
    withLocalityDecision(assertTargets);
  }
  const backgroundDenial = async (): Promise<string | undefined> => {
    // Storage reads and own-storage writes need no card but keep admission, floors and rules; remembered grants never widen the approved scope.
    const storageRead = params.effect === "read" && pathReadEffectPaths.has(params.methodPath);
    const ownStorageWrite = params.effect === "write" && isOwnStorageMethod(params.methodPath);
    return permission.decision === "deny" ? permission.reason
      : permission.decision !== "allow" && (storageRead || !cardAnswersAsk(manager, permission, ownStorageWrite)) ? "needs an approval that work outside a tool call cannot ask for"
        : ownStorageWrite ? insideOwnStorage(paths, ownStorageRoot()) ? undefined : "outside the plugin's own storage"
          : !storageRead && await params.standaloneScope?.(params.methodPath, params.target) !== true
            ? "outside the background effects the user allowed for this plugin" : undefined;
  };
  if (ctx.standalone) {
    const denial = await backgroundDenial();
    if (denial !== undefined) throw new EffectBoundaryDeniedError(params.pluginId, params.methodPath, params.target, "denied", denial);
    assertTargets();
    return;
  }
  const attributed = !unattributed(ctx);
  // The person allowed these effects with the extension; starting a conversation leads to a model turn and keeps its own question.
  // Its own settings pass too: the host writes only this extension's record there and refuses secret fields.
  if (ctx.ownExtensionPage && !headless && permission.decision === "ask" && params.methodPath !== "triggerConversation"
    && (params.methodPath === "config.set" ? cardAnswersAsk(manager, permission, false) : await backgroundDenial() === undefined)) {
    abortSignal?.throwIfAborted();
    assertTargets();
    return;
  }
  // An alert the extension declares and the person allowed for its install source is not asked again inside a tool call (owner decision
  // 2026-12-25). Denials, forced floors and ask rules come before an answer like this one.
  if (params.methodPath === "raiseAlert" && permission.decision !== "allow" && await params.standaloneScope?.(params.methodPath, params.target) === true) {
    permission = manager.resolveRememberedPermission(permission, "The user allowed this extension's alerts.");
  }
  if (attributed && ctx.onceGrants.has(key) || remembered && remembered !== "deny-always") {
    permission = manager.resolveRememberedPermission(permission, "The user approved this exact effect.");
  }
  const effectInput = { pluginId: params.pluginId, methodPath: params.methodPath, effect: params.effect, target: params.target ?? null };
  const reviewSnapshot = params.reviewInput === undefined ? snapshot : snapshotMethodArguments(params.methodPath, params.reviewInput);
  const reviewInput = network
    ? { ...(authNavigation ? authOptions : reviewSnapshot.args[1] !== null && typeof reviewSnapshot.args[1] === "object" ? reviewSnapshot.args[1] : {}), url: actualUrl, ...effectInput }
    : workerCommand ? { ...worker, command: workerCommand, ...effectInput } : { ...effectInput, input: snapshot.args };
  if (permission.reviewer && permission.decision === "ask" && !permission.forceModal) {

    const review = await manager.dispatchReviewer(effectToolName, {
      permissionDecision: permission,
      invocationId: randomUUID(),
      source: "plugin", category, pathFields: [],
      finalInput: reviewInput,
      executionCwd, allowedDirectories: [executionCwd], sensitivePathsAdjacent: [],
      trustOrigin: "plugin-emitted", approvalCacheKey: key, pluginId: params.pluginId,
      ...(ctx.sessionId === undefined ? {} : { sessionId: ctx.sessionId }),
    }, undefined, { lane: permission.reviewer.route, ...(abortSignal ? { abortSignal } : {}) });
    permission = await manager.resolveReviewedPermission(permission, review, { signal: abortSignal });
  }
  abortSignal?.throwIfAborted();
  if (permission.decision === "allow") {
    if (!await refreshRemoteControllerBoundToSession(ctx.permissionContext?.remoteControllerAuthority, ctx.sessionId)) throw new Error("remote-controller-revoked");
    assertTargets();
    return;
  }
  if (permission.decision === "deny" || headless) {
    const absentApprover = permission.reasonCode === "no-approver";
    if (isNoApproverDenial(permission.reasonCode) && attributed) noApproverLatch.get(ctx)?.(permission);
    throw new EffectBoundaryDeniedError(params.pluginId, params.methodPath, params.target,
      absentApprover ? ctx.headless ? "headless" : "approval-unavailable" : "denied", permission.reason);
  }

  // An answer would settle the named frame's call, which may not be the one that asked.
  if (!attributed) throw new EffectBoundaryDeniedError(params.pluginId, params.methodPath, params.target, "denied", UNATTRIBUTED_EFFECT_REASON);

  // Foreground: ask at the effect boundary and await the user decision. The gate mints + verifies its own nonce+HMAC (confused-deputy defence) internally.
  const where = params.target
    ? `${params.methodPath} → ${params.target}`
    : params.methodPath;
  const reusableGrant = snapshot.reusable && !params.capabilityBound && !permission.forceModal && !isDirectRuleAsk(permission.reasonCode) && params.input !== undefined;
  const requestId = randomUUID();
  const action = `effect:${key}`;
  const recheckEffect = judged === undefined ? checkEffect : (): PermissionCheckResult => withLocalityDecision(() => {
    holdEffectTargets(judged.seal);
    return checkEffect();
  });
  const card = openPendingAnswerCard(manager, permission, recheckEffect, "stale-refused",
    { gate: params.approvalGate, requestId, action, uses: ["effect", "rule-save"] });
  const approvalPort: Pick<ApprovalPort, "requestAndWait"> = params.approvalGate;
  const decision = await approvalPort.requestAndWait(bindPendingAnswerRequest({
    id: requestId,
    category: "agent-action",
    kind: "agent-action",
    toolName: ctx.toolName,
    ...(ctx.toolUseId === undefined ? {} : { invocationToolUseId: ctx.toolUseId }),
    // Attribute the modal to the conversation that is blocked on it, the same way an invocation approval does.
    ...(ctx.sessionId === undefined || ctx.unattributedApproval ? {} : { sessionId: ctx.sessionId }),
    // `meta` keeps the sandbox-capability row out of this non-execution modal.
    toolCategory: "meta",
    // Display only the non-secret forensic descriptor; the grant binds the complete payload hash.
    args: {
      effect: params.effect,
      methodPath: params.methodPath,
      ...(params.target !== undefined ? { target: params.target } : {}),
    },
    reason: `Plugin "${params.pluginId}" is about to perform a host-mediated ${params.effect}: ${where}`,
    // Display data only: the card words this code in the person's language; the English text above is for the audit rows.
    reasonCode: "plugin-effect",
    source: "plugin",
    sourcePluginId: params.pluginId,
    approvalScope: key,
    trustOrigin: "plugin-emitted",
    createdAt: Date.now(),
    ...(permission.forceModal ? { forceExplicit: true as const } : {}),
    ownerUnattended: startedOnCommandLine(ctx.permissionContext?.start),
    remoteControllerAuthority: ctx.permissionContext?.remoteControllerAuthority,
    remoteControllerOrigin: remoteControllerOriginOf(ctx.permissionContext?.remoteControllerAuthority),
    ...(!reusableGrant ? { allowedChoices: ["allow-once" as const, "deny-once" as const] } : {}),
    durableApprovalRecordAllowed: false,
    ...(abortSignal ? { abortSignal } : {}),
    ...(permission.reviewer?.verdict ? { reviewerVerdict: permission.reviewer.verdict } : {}),
  }, card));
  let admitted: AnsweredRecord | undefined;
  let failure: import("./approval-gate.js").ApprovalFailureKind | undefined;
  let denialProvenance: AnsweredProvenance | undefined;
  try {
    const { admitApprovalAnswer, approvalFailureKind, answeredApprovalProvenance } = await import("./approval-gate.js");
    admitted = admitApprovalAnswer(decision, { requestId, toolName: ctx.toolName, toolUseId: ctx.toolUseId });
    failure = approvalFailureKind(decision);
    if (failure === "denied") denialProvenance = answeredApprovalProvenance(decision);
  } catch (error) {
    approvalRefusalLatch.get(ctx)?.({ kind: "recheck-failed", reason: errorMessage(error) });
    throw error;
  }

  if (failure === "unavailable") {
    noApproverLatch.get(ctx)?.();
    throw new EffectBoundaryDeniedError(params.pluginId, params.methodPath, params.target, "approval-unavailable", NO_APPROVER_MESSAGE);
  }
  if (denialProvenance !== undefined) {
    approvalRefusalLatch.get(ctx)?.({ kind: "person-denied", reason: PERSON_EFFECT_DENIAL_REASON, provenance: denialProvenance });
    if (admitted?.choice === "deny-always" && reusableGrant) descriptorGrants.set(key, { choice: "deny-always", sessionId: ctx.sessionId });
    throw new EffectBoundaryDeniedError(params.pluginId, params.methodPath, params.target, "denied");
  }
  if (admitted === undefined || failure !== undefined) {
    const reason = failure === "cancelled" ? "the effect approval request was cancelled"
      : failure === "expired" ? "the effect approval request expired" : "the host refused the effect approval";
    // A withdrawn request ends alone; its tool call may still be running.
    if (!requestSignal?.aborted || ctx.abortSignal?.aborted) approvalRefusalLatch.get(ctx)?.({ kind: "host-refused", reason });
    throw new EffectBoundaryDeniedError(params.pluginId, params.methodPath, params.target, "denied", reason);
  }

  abortSignal?.throwIfAborted();
  if (!await refreshRemoteControllerBoundToSession(ctx.permissionContext?.remoteControllerAuthority, ctx.sessionId)) throw new Error("remote-controller-revoked");
  // Another conversation's or run's memory-only allow rule leaves the answer standing; any other change refuses it.
  personAnswerStands(card, decision);
  const verdict = card.verdict;
  if (verdict?.kind === "recheck-failed" || verdict?.kind === "denied") {
    approvalRefusalLatch.get(ctx)?.(verdict);
    throw new Error(verdict.kind === "recheck-failed" ? verdict.reason : verdict.fresh.reason);
  }
  const answer = verdict?.kind === "stands" ? verdict.proof : undefined;
  if (answer === undefined) throw new Error(EFFECT_ANSWER_REFUSED);
  assertTargets();
  const { refusal } = await saveStandingAnswerRule(card, decision);
  if (refusal !== undefined) throw new Error(refusal);
  resumeAskedEffect(answer, action, reusableGrant ? { key, ctx } : undefined);
}

// Marks an already-enforced object so a nested re-wrap is a no-op (idempotent).
const ENFORCED = Symbol("ave.hostApiEffectEnforced");

// Async writes and path-bearing reads authorize before delegation. Preserve recorder markers so repeated wrapping cannot double-record.
export function enforceMutatingEffects<T extends object>(
  target: T,
  deps: EffectEnforcementDeps,
  prefix = "",
): T {
  if ((target as Record<symbol, unknown>)[ENFORCED]) return target;

  const wrapped: Record<string, unknown> = {};
  for (const key of Object.keys(target)) {
    const value = (target as Record<string, unknown>)[key];
    const path = prefix ? `${prefix}.${key}` : key;

    if (typeof value === "function" && (GATED_EFFECT_PATHS.has(path) || pathReadEffectPaths.has(path))) {
      const original = value as (...callArgs: unknown[]) => unknown;
      wrapped[key] = function enforced(
        this: unknown,
        ...callArgs: unknown[]
      ): unknown {
        // Standalone lifecycle calls retain their original delegation.
        if (!currentEffectGateContext()) {
          return Reflect.apply(original, target, callArgs);
        }
        // Permission waits preserve the asynchronous method contract.
        return (async (): Promise<unknown> => {
          // Decide the effect from the host-owned SOT BEFORE touching any plugin-controlled arg, so a throwing/stateful arg getter can never flip the write or suppress the gate (mirrors the recorder's fix).
          const spec = HOSTAPI_EFFECT_BY_PATH[path];
          const effect: Effect = spec
            ? (CHOKEPOINT_EFFECT[spec.kind as StaticChokepointKind] ?? "write")
            : "write";
          // Seal data once before awaiting policy; target, reviewer identity and execution share this snapshot.
          const snapshot = snapshotMethodArguments(path, callArgs);
          const targetSnapshot = spec?.targetFromArgs?.(snapshot.args);
          const resolveStoragePath = path === "publishWorkerOutput" ? deps.resolveWorkerOutputPath : deps.resolveStoragePath;
          const targets = process.platform === "win32" ? sealEffectTargets(path, effect, snapshot.args, resolveStoragePath) : undefined;
          const paths = targets?.paths ?? effectPaths(path, effect, snapshot.args, resolveStoragePath);
          await gateMutatingEffect({
            pluginId: deps.pluginId,
            methodPath: path,
            effect,
            target: targetSnapshot,
            approvalGate: deps.approvalGate,
            permissionManager: deps.permissionManager,
            input: snapshot.args,
            resolveStoragePath,
            standaloneScope: deps.standaloneScope,
            ...(targets === undefined ? {} : { targets }),
          });
          deps.assertActive();
          const effectContext = currentEffectGateContext();
          if (!isRemoteControllerBoundToSession(effectContext?.permissionContext?.remoteControllerAuthority, effectContext?.sessionId)) throw new Error("remote-controller-revoked");
          if (targets === undefined) {
            assertEffectPaths(paths);
            return Reflect.apply(original, target, snapshot.args);
          }
          holdEffectTargets(targets.seal);
          const invoke = () => Reflect.apply(original, target, snapshot.args);
          return isOwnStorageMethod(path) ? storageTargetSeal.run(targets.seal, invoke) : invoke();
        })();
      };
    } else if (typeof value === "function") {
      // Other reads and synchronous methods keep their contracts; hostFetch authorizes inline per actual hop.
      wrapped[key] = value;
    } else if (isPlainNamespace(value)) {
      wrapped[key] = enforceMutatingEffects(value, deps, path);
    } else {
      wrapped[key] = value;
    }
  }
  Object.defineProperty(wrapped, ENFORCED, { value: true, enumerable: false });
  // PROPAGATE the recorder's idempotence symbol onto the fresh enforced object so an enforced (and thus already-recorder-instrumented) object is still seen as INSTRUMENTED — a later `instrumentEffectsByPath` over it stays a no-op and can never double-wrap/double-record. Mirrors the recorder stamping it on its own wrapper; copied per-level so nested namespaces keep the guard too.
  if ((target as Record<symbol, unknown>)[INSTRUMENTED]) {
    Object.defineProperty(wrapped, INSTRUMENTED, {
      value: true,
      enumerable: false,
    });
  }
  return wrapped as T;
}

// @internal Test only — clears the process-lifetime descriptor grant memory.
export function __resetEffectGrantsForTest(): void {
  descriptorGrants.clear();
}
