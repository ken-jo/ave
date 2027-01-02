// Trusted transports supply actor identity and allowed input provenance; request bodies cannot claim either or elevate to user-keyboard.
import { randomUUID } from "node:crypto";
import type { TurnResult } from "../engine/conversation-loop.js";
import {
  createPlatformTurnId,
  createPlatformConversationEventSink,
  type PlatformConversationEventSink,
} from "../engine/conversation-platform-protocol.js";
import type { ConversationSurfaceRuntime } from "../engine/conversation-surface-runtime.js";
import { bindRemoteTurn } from "./remote-turn.js";
import type { ConversationPublicTurnControl } from "../engine/conversation-turn-registry.js";
import {
  handleChatSend,
  type ChatSendContext,
} from "../ipc/handlers/chat.js";
import type { IpcDeps } from "../ipc/types.js";
import { bindRemoteControllerToSession, isRemoteConnection, isRemoteControllerAuthorityCurrent } from "../shared/chat-origin.js";
import type {
  InputAdmission,
  InputAdmissionDecision,
  PlatformBridgeBinding,
  PlatformBridgeGuard,
  TailnetPairedShareGuard,
  TailnetPairingShareBinding,
} from "../shared/chat-origin.js";
import { UUID_PATTERN } from "../shared/uuid.js";
import { stopTurnAndGoal } from "./session-goal-store.js";
import { remoteControllerAuthorityFor } from "./remote-controller-authority.js";

function isPlatformBridgeActorOptions(
  value: unknown,
): value is PlatformBridgeActorOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as { bridgeBinding?: unknown; bridgeGuard?: unknown };
  const binding = candidate.bridgeBinding;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    return false;
  }
  const bindingRecord = binding as Record<string, unknown>;
  return isTailnetOpaqueId(bindingRecord.bridgeId)
    && isPositiveEpoch(bindingRecord.bridgeEpoch)
    && isTailnetOpaqueId(bindingRecord.routeId)
    && isPositiveEpoch(bindingRecord.routeEpoch)
    && isTailnetOpaqueId(bindingRecord.scope)
    && !!candidate.bridgeGuard
    && typeof candidate.bridgeGuard === "object"
    && typeof (candidate.bridgeGuard as PlatformBridgeGuard).isCurrent === "function";
}

// Paired external-platform authority can only be minted by a verified host adapter.
export interface PlatformBridgeActorOptions {
  readonly bridgeBinding: PlatformBridgeBinding;
  readonly bridgeGuard: PlatformBridgeGuard;
}

// Paired authority can only be minted by a host-owned remote adapter.
export interface TailnetPairedControllerActorOptions {
  // Local pairing/share binding resolved before command admission.
  readonly pairedShare: TailnetPairingShareBinding;
  // Host-private revocation guard; never accepted from a remote request.
  readonly pairedShareGuard: TailnetPairedShareGuard;
  /** See TailnetControllerAuthority. */
  readonly remoteConnection?: true;
}

export type TailnetConversationCommandActor = {
  readonly kind: "tailnet-controller";
  readonly actorId: `tailnet:${string}`;
  readonly pairedShare?: TailnetPairingShareBinding;
  readonly pairedShareGuard?: TailnetPairedShareGuard;
  readonly remoteConnection?: true;
};

type PlatformBridgeConversationCommandActor = {
  readonly kind: "platform-bridge";
  readonly actorId: string;
  readonly bridgeBinding: PlatformBridgeBinding;
  readonly bridgeGuard: PlatformBridgeGuard;
};

// Actors minted by host-owned surface adapters, never parsed from a request.
export type ConversationCommandActor =
  | { readonly kind: "desktop-owner"; readonly actorId: "desktop-local" }
  | { readonly kind: "external-surface"; readonly actorId: "loopback-local" }
  | TailnetConversationCommandActor
  | PlatformBridgeConversationCommandActor;

export const DESKTOP_CONVERSATION_ACTOR: ConversationCommandActor = Object.freeze({
  kind: "desktop-owner",
  actorId: "desktop-local",
});

export const LOOPBACK_CONVERSATION_ACTOR: ConversationCommandActor = Object.freeze({
  kind: "external-surface",
  actorId: "loopback-local",
});

// Build a non-forgeable-at-the-wire Tailnet controller actor from a host digest.
export function createTailnetControllerActor(
  identityDigest: string,
  paired?: TailnetPairedControllerActorOptions,
): TailnetConversationCommandActor {
  if (!/^[a-f0-9]{64}$/.test(identityDigest)) {
    throw new Error("tailnet-controller-identity-invalid");
  }
  if (paired !== undefined && !isPairedControllerActorOptions(paired)) {
    throw new Error("tailnet-paired-share-invalid");
  }
  const actor: TailnetConversationCommandActor = {
    kind: "tailnet-controller",
    actorId: `tailnet:${identityDigest}`,
    ...(paired === undefined
      ? {}
      : {
          pairedShare: Object.freeze({ ...paired.pairedShare }),
          pairedShareGuard: paired.pairedShareGuard,
          ...(paired.remoteConnection && { remoteConnection: true as const }),
        }),
  };
  return Object.freeze(actor);

}

// Build a paired external-platform actor from a verified host identity digest.
export function createPlatformBridgeActor(
  identityDigest: string,
  paired: PlatformBridgeActorOptions,
): ConversationCommandActor {
  if (!/^[a-f0-9]{64}$/.test(identityDigest)) {
    throw new Error("platform-bridge-identity-invalid");
  }
  if (!isPlatformBridgeActorOptions(paired)) {
    throw new Error("platform-bridge-pairing-invalid");
  }
  return Object.freeze({
    kind: "platform-bridge" as const,
    actorId: "bridge:" + identityDigest,
    bridgeBinding: Object.freeze({ ...paired.bridgeBinding }),
    bridgeGuard: paired.bridgeGuard,
  });
}

// Host-private cancellation capability added by a remote adapter only after it has persisted the corresponding public turn handle. It never crosses a
// wire payload and cannot be minted by a renderer, CLI JSON body, or webhook.
interface HostOwnedPublicTurn {
  readonly turnId: string;
  readonly abortController: AbortController;
}

// Closed command vocabulary. New commands require an explicit actor policy.
type ConversationCommand =
  | {
      readonly kind: "message.send";
      readonly payload: unknown;
      readonly keyboardIntent?: ChatSendContext["keyboardIntent"];
      readonly publicTurn?: HostOwnedPublicTurn;
      /** Counts for the owner's own remote connection only. */
      readonly typedAfar?: boolean;
      /** The draft and conversation a tile of this app sent it from; an outside transport has neither. */
      readonly tile?: { readonly sendRequestId?: unknown; readonly expectedSessionId?: unknown };
      /** Ends the turn, wherever its conversation is shown by then. */
      readonly until?: AbortSignal;
    }
  | {
      readonly kind: "turn.cancel-own";
      readonly turnId: string;
    };

type ConversationCommandResult =
  | TurnResult
  | { readonly ok: true; readonly cancelled: true }
  | { readonly ok: true; readonly waiting: true }
  | { readonly ok: false; readonly error: string };

// A turn lease already acquired by the command port, with async completion.
interface ConversationCommandSubmission {
  /** Host-assigned identity for an immediate paired or bridge send. Independent of the model response. */
  readonly requestId?: string;
  readonly admission?: Promise<InputAdmissionDecision>;
  readonly completion: Promise<ConversationCommandResult>;
  // Returned only for a host-minted remote public turn.
  readonly publicTurnId?: string;
  /** An answer runs: the message waits with the others of its conversation and starts its own turn later. */
  readonly waiting?: true;
  /** An answer runs, and this message cannot wait for its end. */
  readonly refused?: "attachment-while-running" | "queue-full";
}

export interface ConversationCommandPort {
  execute(
    actor: ConversationCommandActor,
    command: ConversationCommand,
  ): Promise<ConversationCommandResult>;
  // Reserve the common turn lease synchronously and return its completion. Optional to keep existing test-only Local API adapters source-compatible;
  // production ports always provide it for remote command adapters.
  submit?(
    actor: ConversationCommandActor,
    command: ConversationCommand,
  ): ConversationCommandSubmission | null;
  /** The running turn that exactly this remote actor started. */
  ownTurn?(actor: ConversationCommandActor): string | undefined;
  // Recheck active paired-share guards after durable pairing/share changes.
  revalidatePublicTurns?(): void;

}

// Inject one command port over the active main conversation into desktop and loopback boundaries.
export function createConversationCommandPort(
  deps: IpcDeps,
  runtime: ConversationSurfaceRuntime,
): ConversationCommandPort {
  const context: ChatSendContext = {
    createStreamEventSink: (streamId, sendRequestId): PlatformConversationEventSink => (
      createPlatformConversationEventSink(runtime.timeline, {
        conversationId: deps.conversationLoop.getSessionId(),
        turnId: createPlatformTurnId(streamId),
        ...(sendRequestId === undefined ? {} : { sendRequestId }),
      })
    ),
    allocateStreamId: () => runtime.activity.allocateStreamId(),
    trackStreamTurn: (factory) => runtime.activity.trackTurn(factory),
    onTurnSettled: (listener) => runtime.activity.onTurnSettled(listener),
  };
  // `submit` already owns the activity lease. Re-entering `trackStreamTurn` from handleChatSend would reject its own reservation as streaming-active.
  const reservedContext = (signal: AbortSignal, inputAdmission?: InputAdmission): ChatSendContext => ({
    ...context,
    inputAdmission,
    trackStreamTurn: (factory) => factory(signal),
  });

  // A page may still be paired after the desktop switches chats, even if it
  // switches back to the same id. Neither its queued turn nor a pending Stop
  // may attach to that replacement.
  const captureSession = (id = deps.conversationLoop.getSessionId()) => {
    const loop = deps.conversationLoop;
    const epoch = loop.getSessionEpoch?.();
    return () => loop.getSessionId() === id && loop.getSessionEpoch?.() === epoch;
  };
  const registerTurn = (turn: ConversationPublicTurnControl, sameSession = captureSession()) =>
    runtime.turns.register({ ...turn, isCurrent: () => sameSession() && turn.isCurrent() }, () => bindRemoteTurn(turn));

  const executeCommand = (
    actor: ConversationCommandActor,
    command: ConversationCommand,
    commandContext: ChatSendContext,
  ): Promise<ConversationCommandResult> => {
    assertKnownActor(actor);
    switch (command.kind) {
      case "message.send": {
        const remoteControllerAuthority = remoteControllerAuthorityFor(actor);
        // `submit()` reserves the shared lease before its deferred factory runs. Pairing/route state can therefore change after ingress admission but before
        // this command reaches the chat executor. Fence that gap here; `handleChatSend` repeats the check at its async/effect boundaries.
        if (!isRemoteControllerAuthorityCurrent(remoteControllerAuthority)) {
          return Promise.resolve({ ok: false, error: "remote-controller-revoked" });
        }
        const publicTurn = publicTurnControlFor(actor, command);
        const stops = [commandContext.abortSignal, publicTurn?.abortController.signal, command.until].filter((signal) => signal !== undefined);
        const abortableContext = stops.length === 0 ? commandContext : { ...commandContext, abortSignal: AbortSignal.any(stops) };
        const typedAfar = command.typedAfar === true && isRemoteConnection(remoteControllerAuthority);
        const bound = bindMessageSendPayload(actor, command.payload);
        // The same composer runs over the user's own remote connection, and says there too what was typed in it.
        const payload = typedAfar && bound ? { ...bound, typedAddresses: (command.payload as { typedAddresses?: unknown }).typedAddresses } : bound;
        return handleChatSend(
          deps,
          command.tile && payload ? { ...payload, ...command.tile } : payload,
          remoteControllerAuthority === undefined
            ? { ...abortableContext, keyboardIntent: actor.kind === "desktop-owner" ? command.keyboardIntent : undefined }
            : { ...abortableContext, typedAfar, remoteControllerAuthority: bindRemoteControllerToSession(remoteControllerAuthority, deps.conversationLoop.getSessionId()) },
        );
      }
      case "turn.cancel-own": {
        const ownerKey = tailnetPublicTurnOwnerKey(actor);
        if (ownerKey === undefined || !isPublicTurnId(command.turnId)) {
          return Promise.resolve({ ok: false, error: "turn-not-found" });
        }
        const sessionId = deps.conversationLoop.getSessionId();
        const sameSession = captureSession(sessionId);
        const pause = (result: string) => {
          if (result !== "cancel-requested" || !sameSession()) return false;
          runtime.waitingMessages?.(sessionId)?.pauseForStop();
          return true;
        };
        return stopTurnAndGoal(
          deps.sessionGoalStore,
          sessionId,
          runtime.activity,
          () => {
            const result = runtime.turns.cancelOwned(ownerKey, command.turnId);
            return typeof result === "string" ? pause(result) : result.then(pause);
          },
        ).then((stopped) => stopped ? { ok: true, cancelled: true } : { ok: false, error: "turn-not-found" });
      }
    }
  };

  /** The phone behaves like the desk: a message sent while an answer runs waits in the same list, and runs later with the authority it came with. */
  const wait = (
    actor: ConversationCommandActor,
    command: Extract<ConversationCommand, { readonly kind: "message.send" }>,
  ): ConversationCommandSubmission | null => {
    const refuse = (refused: "attachment-while-running" | "queue-full") => ({ completion: Promise.resolve({ ok: false as const, error: refused }), refused });
    if (actor.kind !== "tailnet-controller" || isRemoteConnection(remoteControllerAuthorityFor(actor))) return null;
    const { input, attachments } = command.payload as { input?: unknown; attachments?: readonly unknown[] };
    if (typeof input !== "string") return null;
    const waiting = runtime.waitingMessages?.(deps.conversationLoop.getSessionId());
    if (!waiting) return null;
    if (attachments?.length) return refuse("attachment-while-running");
    const sameSession = captureSession();
    const held = waiting.holdFromPage(input, async (text, queued) => {
      if (!sameSession()) return { ok: false, error: "session-mismatch" };
      // A page whose access has ended has no turn to register; the send itself refuses it.
      const publicTurn = tailnetPublicTurnOwnerKey(actor) === undefined ? undefined : publicTurnControlFor(actor, command);
      const registration = publicTurn && registerTurn(publicTurn, sameSession);
      try {
        if (registration === null) {
          return { ok: false, error: "remote-controller-revoked" };
        }
        return await executeCommand(actor, { ...command, payload: { input: text } }, {
          ...context,
          ...queued,
          // Reserve this conversation synchronously, before waiting for the
          // profile, and release its ticket before the queue starts another turn.
          trackStreamTurn: (factory) => queued.trackStreamTurn(async (signal) => {
            try {
              if (registration?.admitted && (!await registration.admitted || !sameSession())) {
                return { ok: false, error: "remote-controller-revoked" };
              }
              return await factory(signal);
            } finally {
              await registration?.complete();
            }
          }),
        });
      } finally {
        await registration?.complete();
      }
    });
    if (held === "queue-full") return refuse(held);
    return held ? { completion: Promise.resolve({ ok: true, waiting: true }), waiting: true } : null;
  };

  return {
    execute: (actor, command): Promise<ConversationCommandResult> =>
      command.kind === "message.send" && command.publicTurn
        ? Promise.resolve({ ok: false, error: "tailnet-public-turn-invalid" })
        : executeCommand(actor, command, context),
    submit: (actor, command): ConversationCommandSubmission | null => {
      assertKnownActor(actor);
      if (command.kind !== "message.send") return null;
      const publicTurn = publicTurnControlFor(actor, command);
      const registration = publicTurn && registerTurn(publicTurn);
      if (publicTurn !== undefined && registration === null) return wait(actor, command);

      const requestId = publicTurn?.turnId ?? (actor.kind === "platform-bridge" ? randomUUID() : undefined);
      const releaseWaiting = () => {
        if (actor.kind === "tailnet-controller" && !isRemoteConnection(remoteControllerAuthorityFor(actor))) {
          runtime.waitingMessages?.(deps.conversationLoop.getSessionId())?.releaseAfterAnswer();
        }
      };
      let inputAdmission: InputAdmission | undefined;
      const admission = requestId === undefined ? undefined : new Promise<InputAdmissionDecision>(resolve => {
        inputAdmission = { requestId, settle(decision) {
          if (!inputAdmission || decision.requestId !== requestId) return;
          inputAdmission = undefined;
          resolve(decision);
          if (decision.status === "accepted") releaseWaiting();
        } };
      });
      const completion = runtime.activity.tryTrackTurn(
        async (signal) => {
          let reason = "send-failed";
          try {
            if (registration?.admitted && !await registration.admitted) {
              reason = "remote-controller-revoked";
              return { ok: false as const, error: reason };
            }
            const result = await executeCommand(actor, command, reservedContext(signal, inputAdmission));
            if ("error" in result) reason = result.error;
            return result;
          } finally {
            // Registration and the authority fence can refuse before handleChatSend runs.
            inputAdmission?.settle({ requestId: inputAdmission.requestId, status: "refused", reason });
            await registration?.complete();
          }
        },
      );
      if (completion === null) {
        void registration?.complete();
        return wait(actor, command);
      }
      // Another computer's window has its own button for the messages that wait; the phone page has only the next message.
      if (!admission) releaseWaiting();
      return Object.freeze({
        completion,
        ...(admission && { requestId, admission }),
        ...(publicTurn === undefined ? {} : { publicTurnId: publicTurn.turnId }),
      });
    },
    ownTurn: (actor) => {
      const ownerKey = tailnetPublicTurnOwnerKey(actor);
      return ownerKey === undefined ? undefined : runtime.turns.ownedTurn(ownerKey);
    },
    revalidatePublicTurns: () => runtime.turns.invalidateStale(),
  };
}

// Bind external message content to its host-minted provenance. Exported for focused boundary tests; callers should use {@link ConversationCommandPort}.
export function bindMessageSendPayload(
  actor: ConversationCommandActor,
  raw: unknown,
): unknown {
  assertKnownActor(actor);
  if (actor.kind === "desktop-owner") return raw;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;

  const candidate = raw as Record<string, unknown>;
  return {
    input: candidate.input,
    ...(candidate.attachments === undefined ? {} : { attachments: candidate.attachments }),
    // Deliberately ignore inputOrigin, userActivation, personaPromptId, and every future privilege-bearing field supplied by this transport.
    inputOrigin: actor.kind === "tailnet-controller"
      ? "tailnet-surface"
      : actor.kind === "platform-bridge" ? "platform-bridge" : "surface-user",
  };
}

// Cancellation capabilities require a current paired share; unpaired controllers retain send-only authority.
function publicTurnControlFor(
  actor: ConversationCommandActor,
  command: Extract<ConversationCommand, { readonly kind: "message.send" }>,
): ConversationPublicTurnControl | undefined {
  const publicTurn = command.publicTurn;
  if (publicTurn === undefined) return undefined;
  const ownerKey = tailnetPublicTurnOwnerKey(actor);
  if (
    ownerKey === undefined
    || !isPublicTurnId(publicTurn.turnId)
    || !(publicTurn.abortController instanceof AbortController)
  ) {
    throw new Error("tailnet-public-turn-invalid");
  }
  return Object.freeze({
    turnId: publicTurn.turnId,
    actorId: ownerKey,
    abortController: publicTurn.abortController,
    isCurrent: () => tailnetPublicTurnOwnerKey(actor) === ownerKey,
  });
}

// Exact actor plus P2 binding, never serialised or accepted from a request.
function tailnetPublicTurnOwnerKey(actor: ConversationCommandActor): string | undefined {
  if (
    actor.kind !== "tailnet-controller"
    || actor.pairedShare === undefined
    || actor.pairedShareGuard === undefined
  ) {
    return undefined;
  }
  try {
    if (actor.pairedShareGuard.isCurrent(actor.pairedShare) !== true) return undefined;
  } catch {
    return undefined;
  }
  const binding = actor.pairedShare;
  return [
    actor.actorId,
    binding.pairingId,
    String(binding.pairingEpoch),
    binding.shareId,
    String(binding.shareEpoch),
    binding.scope,
  ].join("\u0000");
}

function isPublicTurnId(value: unknown): value is string {
  return typeof value === "string" && /^tailnet-turn_[A-Za-z0-9_-]{43}$/.test(value);
}

function assertKnownActor(actor: ConversationCommandActor): void {
  if (
    (actor.kind === "desktop-owner" && actor.actorId === "desktop-local")
    || (actor.kind === "external-surface" && actor.actorId === "loopback-local")
    || (
      actor.kind === "tailnet-controller"
      && /^tailnet:[a-f0-9]{64}$/.test(actor.actorId)
      && isPairedControllerActor(actor)
    )
    || (
      actor.kind === "platform-bridge"
      && /^bridge:[a-f0-9]{64}$/.test(actor.actorId)
      && isPlatformBridgeActorOptions(actor)
    )
  ) {
    return;
  }
  throw new Error("conversation-command-actor-unsupported");
}

function isPairedControllerActor(
  actor: TailnetConversationCommandActor,
): boolean {
  const pairing = actor.pairedShare;
  const guard = actor.pairedShareGuard;
  if (pairing === undefined && guard === undefined) return true;
  return pairing !== undefined
    && guard !== undefined
    && isPairedControllerActorOptions({
      pairedShare: pairing,
      pairedShareGuard: guard,
    });
}

function isPairedControllerActorOptions(
  value: unknown,
): value is TailnetPairedControllerActorOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as {
    pairedShare?: unknown;
    pairedShareGuard?: unknown;
  };
  return isTailnetPairingShareBinding(candidate.pairedShare)
    && !!candidate.pairedShareGuard
    && typeof candidate.pairedShareGuard === "object"
    && typeof (candidate.pairedShareGuard as TailnetPairedShareGuard).isCurrent === "function";
}

function isTailnetPairingShareBinding(
  value: unknown,
): value is TailnetPairingShareBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return isTailnetOpaqueId(candidate.pairingId)
    && isPositiveEpoch(candidate.pairingEpoch)
    && isTailnetOpaqueId(candidate.shareId)
    && isPositiveEpoch(candidate.shareEpoch)
    && isTailnetOpaqueId(candidate.scope);
}

function isTailnetOpaqueId(value: unknown): value is string {
  // Opaque bindings include random v4 and deterministic v8 UUIDs; both must pass the shared validator.
  return typeof value === "string"
    && UUID_PATTERN.test(value);
}

function isPositiveEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
