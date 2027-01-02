import { isStagedSendOrigin } from "./staged-origins.js";

/** Owner-only transcript metadata for host-submitted queue turns. */
export type GuidanceDropReason = "joined-limit" | "step-limit" | "turn-ended";

export type QueueDelivery = "queue" | "interrupt";

export type ChatInputOrigin =
  | "user-keyboard"
  | "plugin-emitted"
  /** App messages remain untrusted after user confirmation; stage or inject them with an app-message provenance envelope. */
  | "app-emitted"
  /** A user-selected server prompt is still server-authored and must never gain keyboard provenance. */
  | "mcp-prompt-emitted"
  /** User-selected template whose text came from an installed agent plugin. */
  | "plugin-prompt-emitted"
  | "llm-tool-arg"
  | "agent-message"
  | "file-content"
  /** The transport mints local-surface provenance; request bodies cannot elevate it to keyboard intent. */
  | "surface-user"
  /** Remote input requires authenticated authority bound to the receiving session. */
  | "tailnet-surface"
  /** Verified paired webhooks carry separate controller authority and cannot inherit grants from another transport. */
  | "platform-bridge"
  /** A job the owner wrote on another of their paired computers; carries that pairing as its authority. */
  | "own-computer"
  | "queue-auto";

/** Only the command port mints authority; actor ids are digests rather than raw remote logins. */
export interface TailnetPairingShareBinding {
  /** Local durable pairing record id; never a raw Tailnet identity. */
  readonly pairingId: string;
  /** Pairing generation invalidated by local revoke. */
  readonly pairingEpoch: number;
  /** Local durable conversation-share record id. */
  readonly shareId: string;
  /** Share generation invalidated by local revoke or replacement. */
  readonly shareEpoch: number;
  /** Random public scope, never a persisted conversation/session id. */
  readonly scope: string;
}

/** Pairing-store guards stay host-private and unserialized. */
export interface TailnetPairedShareGuard {
  isCurrent(binding: TailnetPairingShareBinding): boolean;
  /** Fresh host identity observation; completed observations cannot admit a later effect. */
  refreshCurrent(binding: TailnetPairingShareBinding): Promise<boolean>;
}

export interface TailnetControllerAuthority {
  readonly kind: "tailnet-controller";
  readonly actorId: `tailnet:${string}`;
  /** Present only for paired-sharing ingress. */
  readonly pairedShare?: TailnetPairingShareBinding;
  /** Host-private final-boundary revocation check for paired shares. */
  readonly pairedShareGuard?: TailnetPairedShareGuard;
  /** The owner in the window that another of their paired computers opened, not at a phone or a share. Set by the host when that window enters. */
  readonly remoteConnection?: true;
}

export interface PlatformBridgeBinding {
  /** Local durable bridge record id; never a provider account or channel id. */
  readonly bridgeId: string;
  /** Bridge generation invalidated by local revoke. */
  readonly bridgeEpoch: number;
  /** Local durable paired-route record id. */
  readonly routeId: string;
  /** Route generation invalidated by local revoke or replacement. */
  readonly routeEpoch: number;
  /** Random public scope, never a provider conversation or internal session id. */
  readonly scope: string;
}

/** Host-private revocation guard for an admitted external-platform turn. */
export interface PlatformBridgeGuard {
  isCurrent(binding: PlatformBridgeBinding): boolean;
}

/** Provider identity, route pairing, and policy stay isolated across controller transports. */
export interface PlatformBridgeAuthority {
  readonly kind: "platform-bridge";
  readonly actorId: string;
  readonly bridgeBinding: PlatformBridgeBinding;
  readonly bridgeGuard: PlatformBridgeGuard;
}

/** The owner at another of their computers, for one job. In force only as long as the pairing is. */
export interface OwnComputerAuthority {
  readonly kind: "own-computer";
  readonly actorId: `own-computer:${string}`;
  /** Its name, for the person who is asked here. */
  readonly computer: string;
  /** The pairing is neither cut off nor expired. */
  readonly isCurrent: () => boolean;
}

export type RemoteControllerAuthority = TailnetControllerAuthority | PlatformBridgeAuthority | OwnComputerAuthority;

/** The person there answers cards as at this computer (docs/architecture/permission-decision-tree.md, owner decision 2026-12-24). */
export function isRemoteConnection(authority: RemoteControllerAuthority | undefined): authority is TailnetControllerAuthority & { readonly pairedShare: TailnetPairingShareBinding } {
  return authority?.kind === "tailnet-controller" && authority.remoteConnection === true && authority.pairedShare !== undefined;
}

/** The owner over their own connection, at a paired computer or a paired phone: isolated work in the project has the same answer as here. */
export function isOwnersConnection(authority: RemoteControllerAuthority | undefined): boolean {
  return authority?.kind === "tailnet-controller" && authority.pairedShare !== undefined;
}

/** Input origins of a remote user; none of them counts without its bound authority. */
/** A job from another of the owner's computers: it reaches the permitted folder and nothing else on this computer. */
export function isOwnComputerJob(authority: RemoteControllerAuthority | undefined): boolean {
  return authority?.kind === "own-computer";
}

export function isRemoteUserOrigin(origin: string | undefined): boolean {
  return origin === "tailnet-surface" || origin === "platform-bridge" || origin === "own-computer";
}

/** Malformed, partial, revoked, or failing paired authority denies; missing guards never imply a durable share. */
function isTailnetPairedShareCurrent(
  authority: TailnetControllerAuthority | undefined,
): boolean {
  const binding = authority?.pairedShare;
  const guard = authority?.pairedShareGuard;
  if (binding === undefined && guard === undefined) return true;
  if (binding === undefined || guard === undefined) return false;
  try {
    return guard.isCurrent(binding) === true;
  } catch {
    return false;
  }

}

/** Recheck immediately before effects; direct control is connection-bound and platform ingress always requires pairing. */
export function isRemoteControllerAuthorityCurrent(
  authority: RemoteControllerAuthority | undefined,
): boolean {
  if (authority === undefined) return true;
  if (authority.kind === "tailnet-controller") {
    return isTailnetPairedShareCurrent(authority);
  }
  try {
    if (authority.kind === "own-computer") return authority.isCurrent() === true;
    return authority.bridgeGuard.isCurrent(authority.bridgeBinding) === true;
  } catch {
    return false;
  }
}

const remoteControllerSessions = new WeakMap<object, string>();

/** Bind admitted transport authority to exactly one receiving session; never accept this proof from the wire. */
export function bindRemoteControllerToSession(authority: RemoteControllerAuthority, sessionId: string): RemoteControllerAuthority {
  if (!sessionId.trim() || !isRemoteControllerAuthorityCurrent(authority) || !authority.actorId?.trim()) throw new Error("Invalid remote controller session binding");
  const bound = Object.freeze({ ...authority });
  remoteControllerSessions.set(bound, sessionId);
  return bound;
}

/** Missing, copied, revoked and cross-session authority cannot enter the user's tree. */
export function isRemoteControllerBoundToSession(authority: RemoteControllerAuthority | undefined, sessionId: string | undefined): boolean {
  return authority === undefined || !!sessionId && remoteControllerSessions.get(authority) === sessionId && isRemoteControllerAuthorityCurrent(authority);
}

/** Host contract violation: remote controller authority reached an effect boundary in a shape the host never admits. */
export class RemoteControllerContractError extends Error {
  constructor(readonly code: "tailnet-controller-pairing-required") {
    super(code);
    this.name = "RemoteControllerContractError";
  }
}

/** Async effect and approval boundary; synchronous callers retain separate revocation fences. */
export async function refreshRemoteControllerBoundToSession(authority: RemoteControllerAuthority | undefined, sessionId: string | undefined): Promise<boolean> {
  if (!isRemoteControllerBoundToSession(authority, sessionId)) return false;
  if (authority?.kind === "tailnet-controller") {
    // The surface server admits controllers only through owner pairing, so an unpaired controller here is a host bug, not a revocation.
    if (!authority.pairedShare || !authority.pairedShareGuard) throw new RemoteControllerContractError("tailnet-controller-pairing-required");
    try {
      if (!await authority.pairedShareGuard.refreshCurrent(authority.pairedShare)) return false;
    } catch { return false; }
  }
  return isRemoteControllerBoundToSession(authority, sessionId);
}

/** Derive record markers from the authority union so every controller kind has a marker. */
export type RemoteControllerOrigin = RemoteControllerAuthority["kind"];

/** Only admitted host authority proves remote provenance; never infer it from localized text or renderer payloads. */
export function remoteControllerOriginOf(
  authority: RemoteControllerAuthority | undefined,
): RemoteControllerOrigin | undefined {
  return authority?.kind;
}
/** The staged registry is total over these origins so extending the union requires registration. */
export type StagedChatInputOrigin = Extract<
  ChatInputOrigin,
  "plugin-emitted" | "app-emitted" | "mcp-prompt-emitted" | "plugin-prompt-emitted"
>;

export type ChatSendInputOrigin =
  | StagedChatInputOrigin
  | Extract<
    ChatInputOrigin,
    "user-keyboard" | "queue-auto" | "surface-user" | "tailnet-surface" | "platform-bridge"
  >;
export type TrustOriginWithUnknown = ChatInputOrigin | "unknown";

const MAX_SEND_REQUEST_ID_LENGTH = 256;

export function isChatSendRequestId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_SEND_REQUEST_ID_LENGTH;
}

export interface ChatSendOptions {
  interrupt?: boolean;
  /** Template the user picked in host chrome; main resolves it against installed templates. */
  pluginPromptId?: string;
  /** Correlates the owner's send with its accepted prelude. */
  sendRequestId?: string;
  /** Session that owns the draft captured by the tile. */
  expectedSessionId?: string;
  /** The app wrote this text (a suggestion card, a request with the app's words around it); the person only chose to send it. */
  suggested?: true;
}

export interface ChatSendPayload extends Omit<ChatSendOptions, "interrupt"> {
  input: string;
  /** See UserKeyboardIntentSnapshot. */
  typedAddresses?: readonly string[];
  attachments?: unknown;
  inputOrigin: ChatSendInputOrigin;
  userActivation?: boolean;
  personaPromptId?: string;
}

export interface UserKeyboardIntentSnapshot {
  inputOrigin: "user-keyboard";
  token: string;
  /** The addresses of this computer that the user typed in the composer (`host port`). */
  typedAddresses?: readonly string[];
}

export interface UserKeyboardIntent {
  inputOrigin: "user-keyboard";
  userActivation: true;
}

/** A host binds one decision to one submission, independently of how its answer ends. */
export type InputAdmissionDecision =
  | { requestId: string; status: "accepted" }
  | { requestId: string; status: "refused"; reason: string };
export interface InputAdmission {
  requestId: string;
  settle: (decision: InputAdmissionDecision) => void;
}

/** Internal handoff failures. Desktop decisions keep their existing public refusal. */
export class InputAttestationError extends Error {
  constructor(readonly code: "attestation-surface-mismatch" | "keyboard-intent-unavailable" | "keyboard-intent-mismatch"
    | "native-input-unavailable" | "native-input-expired" | "native-input-mismatch") {
    super(code);
    this.name = "InputAttestationError";
  }
}

/** Keep internal proof details out of renderer replies. */
export const INPUT_ATTESTATION_REFUSED = Object.freeze({
  ok: false as const,
  error: "input-attestation-refused" as const,
});

/** A failed attestation is a refusal the window shows, not an error on the wire. */
export function refuseFailedAttestation(error: unknown): typeof INPUT_ATTESTATION_REFUSED {
  if (error instanceof InputAttestationError) return INPUT_ATTESTATION_REFUSED;
  throw error;
}

/** How long one user gesture can authorize an action, in preload (its intent token) and in main (its native input receipt). */
export const USER_GESTURE_LIFETIME_MS = 5_000;

/**
 * Turn-entry provenance. Do not pass this through as the tool invocation
 * provenance without reclassifying at the model/tool boundary.
 */
export function isUserKeyboardOrigin(origin: ChatInputOrigin): boolean {
  return origin === "user-keyboard";
}

/** A tool invocation's trust origin carries no content provenance: the arguments are the model's own (`llm-tool-arg`) or the user's
 * keyboard. Any staged, agent, file or surface origin is a taint. */
export function isUntaintedToolTrustOrigin(origin: string): origin is "llm-tool-arg" | "user-keyboard" {
  return origin === "llm-tool-arg" || origin === "user-keyboard";
}

/** Non-renderer turns need transcript echo; renderer submissions already create optimistic rows. */
export function isExternalSurfaceInputOrigin(
  origin: string | undefined,
): origin is Extract<ChatInputOrigin, "surface-user" | "tailnet-surface" | "platform-bridge"> {
  return origin === "surface-user"
    || origin === "tailnet-surface"
    || origin === "platform-bridge";
}

export function isChatSendInputOrigin(value: unknown): value is ChatSendInputOrigin {
  // Derive staged guard membership from the registry so runtime checks cannot miss new registered origins.
  return value === "user-keyboard"
    || value === "queue-auto"
    || value === "surface-user"
    || value === "tailnet-surface"
    || value === "platform-bridge"
    || isStagedSendOrigin(value);
}

export function hasUserKeyboardIntent(value: unknown): value is UserKeyboardIntent {
  if (!value || typeof value !== "object") return false;
  const payload = value as { inputOrigin?: unknown; userActivation?: unknown };
  return payload.inputOrigin === "user-keyboard" && payload.userActivation === true;
}

/** Retain only the checked gesture while a replay resolves its session and final input. */
export function captureKeyboardGesture(payload: unknown): UserKeyboardIntent | undefined {
  if (!hasUserKeyboardIntent(payload)) return undefined;
  return Object.freeze({ inputOrigin: payload.inputOrigin, userActivation: payload.userActivation });
}

/** A gesture that preload consumed and reported as a flag, or that main already checked. */
export const USER_GESTURE: UserKeyboardIntent = Object.freeze({ inputOrigin: "user-keyboard", userActivation: true });

/** Share the missing-keyboard-intent error code across mutation IPC domains. */
export const USER_KEYBOARD_REQUIRED = Object.freeze({
  ok: false as const,
  error: "user-keyboard-required" as const,
});

/** A retry's notice: the retried turn had composer-queue steering without keyboard proof, which retry did not re-send. */
export const RETRY_STEERING_NOT_RESENT = "queued-steering-not-resent" as const;

/** What authorizes a continue: the click's own gesture token, or the grant a branch's click left for its auto-continue. */
export type ContinueAuthority = UserKeyboardIntentSnapshot | { readonly branchContinuation: string };

/** A branch auto-continue whose grant is missing, spent, revoked, lapsed or for another session. */
export const BRANCH_CONTINUATION_REFUSED = Object.freeze({
  ok: false as const,
  error: "branch-continuation-refused" as const,
});

export function hasUserKeyboardIntentPayload(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null
    && hasUserKeyboardIntent((payload as { intent?: unknown }).intent);
}
