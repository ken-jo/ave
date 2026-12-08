import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import type React from "react";
import { useTranslation } from "../../../i18n/react.js";
import {
  MessageQueueStore,
  formatQueueInject,
  groupQueueItems,
  queueAppSource,
  type MessageQueueItem,
} from "../state/message-queue-store.js";
import type { ComposerSendOptions } from "./use-send-message.js";
import type { Attachment } from "../types/attachments.js";
import type { UserKeyboardIntentSnapshot } from "../../../shared/chat-origin.js";
import { blockingSurfaceCovers } from "../components/permissions/ApprovalDock.js";
import { CHAT_ACTIVITY_IDLE_FRAME, type ChatStreamEvent } from "../../../lib/chat-stream-state.js";
import { captureComposerKeyboardIntent, type ComposerHandle, type ComposerSurface } from "../components/Composer.js";
import { errorMessage } from "../../../shared/error-message.js";
import { augmentFileReferenceMarkers } from "../utils/compose.js";
import { matchesShortcut } from "./use-shortcuts.js";

/**
 * Mid-turn guidance: the brake-point hand-off (`tool_end` → engine round
 * boundary) and the ⌘K shortcut. Only a loop that exposes a guide channel can
 * offer it; a surface without one drains its queue at the end of the turn
 * instead, and the shortcut is not registered.
 */
interface MessageQueueGuide {
  /** `intent` is present only for a guide the user just typed (⌘K); a queue flush at a round boundary has none, so main treats it as
   * another principal's text, as a queued send is `queue-auto` rather than the keyboard. */
  inject: (text: string, intent?: UserKeyboardIntentSnapshot, appSource?: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  onError: (message: string) => void;
}

/** Where the dev/e2e seam publishes each surface's live store. One key per surface: the side chat mounting must not shadow
 * the main store a Playwright spec is asserting against. */
const DEV_STORE_KEY: Record<ComposerSurface, "__ave_message_queue_store__" | "__ave_side_chat_message_queue_store__"> = {
  main: "__ave_message_queue_store__",
  side: "__ave_side_chat_message_queue_store__",
};

/** Rows an owed drain may send: every pending row, or only a guide batch that was reserved when its turn ended. */
type DrainScope = "all" | ReadonlySet<string>;
/** `normal` pays a debt when its blocker clears; `early` pays a newer turn's debt at an older guide's reply, a debt a hold or an
 * unadmitted start deferred, or again once the host lease that refused it frees; `explicit` is Send Now, Esc or Cmd-Enter. */
type DrainAttemptKind = "normal" | "early" | "explicit";
type DrainResume =
  | { phase: "idle" }
  /** A completed turn's drain is unpaid, waiting for the hold, a guide reply or an unadmitted start to clear. `spent` counts
   * this debt's failed speculative sends; at {@link MAX_SPECULATIVE_FAILURES} the debt waits like main's held drain,
   * except that the failed send's own teardown commit can pay it. */
  | { phase: "owed"; gen: number; scope: DrainScope; early?: true; spent?: number }
  /** The host refused an early payment as busy; its idle signal or a hold release pays it. `woken`: that signal arrived
   * while a renderer-side blocker was up, so the blocker's clearing pays it. */
  | { phase: "released"; gen: number; scope: DrainScope; woken?: true; spent?: number };
interface DrainInFlight {
  phase: "in-flight";
  kind: DrainAttemptKind;
  /** What an explicit send's refusal restores (the earlier debt), and IDLE once a turn is admitted during the send. Automatic
   * sends' refusals are settled from `debt` instead. */
  resume: DrainResume;
  /** The debt this send pays; a launch cancelled before its adapter call returns to it. */
  debt: DrainResume;
  /** The admission generation that owns this send's continuation: the one at launch, then its own admission. */
  turnGen: number;
  /** Request ids this send has dispatched, so its own admission is not taken for a newer turn. Empty while the launch is
   * only reserved; such a launch cannot own an optimistic streaming edge. */
  requests: Set<string>;
  /** A turn was admitted while this send was in flight. */
  admitted: boolean;
  /** A trigger arrived while this send was in flight. An uncoded refusal of a speculative send replays it once while the debt's
   * allowance lasts; once the allowance is spent it is dropped, and the held debt waits for main's next wake-up. */
  latched: boolean;
  /** The host reported its lease free, or a hold released, meanwhile. A busy refusal of an early payment replays it while the
   * allowance lasts; an unadmitted explicit send keeps it on the restored busy-refused debt (`woken`). */
  leaseFreed: boolean;
  /** A done arrived meanwhile: `contingent` is paid only after acceptance, `durable` after either outcome. */
  after: "none" | "contingent" | "durable";
}
/** The queue's single drain owner: idle → owed → in-flight → idle | released → (host idle) → in-flight → idle. */
type DrainState = DrainResume | DrainInFlight;
const IDLE: DrainResume = { phase: "idle" };
/** The host send handler's refusal while the conversation lease is held (a turn, a session mutation or a transition). */
const HOST_BUSY_REFUSAL = "streaming-active";
/** One debt's total allowance of failed speculative sends (early payments and their retries, busy or uncoded). When it is used
 * up the debt waits like main's held drain: the next callback refresh or hold release after settlement pays it once, and an
 * idle frame does not. A debt's automatic dispatches stay within max(main, 1) + this many. That refresh cannot be told from the
 * failed send's own teardown commit; if it is one and the outage persists, the row stays queued with its manual Send. */
export const MAX_SPECULATIVE_FAILURES = 2;
/** The speculative failures a debt has spent; undefined for a debt main would pay as is. */
function spentOf(debt: DrainResume): number | undefined {
  return debt.phase === "idle" ? undefined : debt.spent;
}
/** The debt an unadmitted flight hands back, keeping the host idle signal it latched for a busy-refused payment. */
function resumeOf(flight: DrainInFlight): DrainResume {
  const { resume } = flight;
  return resume.phase === "released" && flight.leaseFreed ? { ...resume, woken: true } : resume;
}

function mergeDrainScope(left: DrainScope, right: DrainScope): DrainScope {
  return left === "all" || right === "all" ? "all" : new Set([...left, ...right]);
}

export interface UseMessageQueueParams {
  /** Which composer this queue belongs to — selects the dev/e2e store seam. */
  surface: ComposerSurface;
  /**
   * The stream this queue drains against: the group's `onChatStream` for a
   * main tile, `sideChat.onStream` for the side chat. The two are isolated by
   * wire channel, so a queue subscribed to the wrong one would drain on the
   * other surface's `done`.
   */
  subscribeStream: (handler: (event: ChatStreamEvent) => void) => () => void;
  /** Use the surface's stale-frame verdict before draining; a late aborted-turn done must not send queue-auto over its
   * replacement turn. */
  isCurrentTurnEvent?: (event: ChatStreamEvent) => boolean;
  /**
   * The composer whose textarea the window-level shortcuts (⌘⏎, Esc) act on.
   * Several composers are mounted at once — one per tile, plus the side chat
   * — and every one of them carries the same test id, so ownership is decided
   * by element identity, not by attribute.
   */
  composerRef: RefObject<ComposerHandle | null>;
  currentSessionId: string;
  question: string;
  /** Source belongs to the current composer text; queue rows capture it before the composer clears. */
  appSource?: string;
  /** Immutable composer snapshot; delivery cannot clear a replacement with identical text and source. */
  draftIdentity?: object;
  attachments: Attachment[];
  streaming: boolean;
  setQuestion: React.Dispatch<React.SetStateAction<string>>;
  setAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>;
  onAsk: (
    q: string,
    intent?: UserKeyboardIntentSnapshot,
    opts?: ComposerSendOptions,
  ) => void | Promise<void>;
  guide?: MessageQueueGuide;
  onAbort: () => void | Promise<void>;
  /**
   * First refusal on composer submissions. Returns true when it has consumed
   * the text, in which case the composer clears and nothing is queued or sent.
   * `/allow` uses it to answer a pending approval instead of talking to the
   * model — see {@link ./use-approval-sentence.js}. Both submit gestures route
   * through it, so ⌘⏎ cannot slip past what Enter honours.
   */
  interceptSubmit?: (text: string) => boolean;
  /** Pause chat submission while still accepting local composer commands from the interceptor. */
  chatSubmitBlocked?: boolean;
}

export interface UseMessageQueueResult {
  messageQueueStore: MessageQueueStore;
  handleComposerSend: (intent: UserKeyboardIntentSnapshot) => void;
  handleMessageQueueSendNow: (item: MessageQueueItem) => void;
  flushQueueAsUserMessage: () => void;
}

/** Share queue behavior across composer surfaces; only stream ownership and guide-channel availability differ. */
export function useMessageQueue({
  surface,
  subscribeStream,
  composerRef,
  currentSessionId,
  question,
  appSource,
  draftIdentity,
  attachments,
  streaming,
  setQuestion,
  setAttachments,
  onAsk,
  guide,
  onAbort,
  interceptSubmit,
  chatSubmitBlocked = false,
  isCurrentTurnEvent,
}: UseMessageQueueParams): UseMessageQueueResult {
  const { t } = useTranslation();

  const messageQueueStore = useMemo(() => new MessageQueueStore(), []);
  const appSourceRef = useRef(appSource);
  appSourceRef.current = appSource;
  const draftIdentityRef = useRef(draftIdentity);
  draftIdentityRef.current = draftIdentity;

  const onAskRef = useRef(onAsk);
  /** False once the hook unmounts; outstanding guide replies and sends must not start queue work after that. */
  const liveRef = useRef(true);
  const queueDeliveryEpochRef = useRef(0);
  const queueDeliveryInflightRef = useRef(new Map<string, () => void>());
  /** Sole owner of the end-of-turn drain; see {@link DrainState}. */
  const drainRef = useRef<DrainState>(IDLE);
  /** Admission generation: advanced by every admitted turn, so a guide can tell whether a newer turn owns the debt. */
  const admissionGenRef = useRef(0);
  /** A turn this queue did not send is starting but not yet admitted; automatic delivery waits for it. */
  const foreignStartRef = useRef({ active: false, token: 0 });
  /** A guide hand-off is awaiting its result — do not send the same items again. */
  const guideFlushInflightRef = useRef<{
    id: string; text: string; ids: ReadonlySet<string>; gen: number; disposition?: "dropped" | "delivered";
  } | null>(null);
  /** The engine refused this turn's hand-off — stop retrying until the turn ends. */
  const guideFlushBlockedRef = useRef(false);
  const turnEpochRef = useRef(0);
  const completedTurnEpochRef = useRef<number | null>(null);
  const previousStreamingRef = useRef(streaming);
  const wasSubmitBlockedRef = useRef(chatSubmitBlocked);
  // A turn-parking approval (the turn's own or an owned child's) holds automatic delivery too. A turn that ends meanwhile
  // leaves its drain owed; the hold's release pays it.
  const chatSubmitBlockedRef = useRef(chatSubmitBlocked);
  chatSubmitBlockedRef.current = chatSubmitBlocked;

  const startQueueTurn = useCallback(() => {
    turnEpochRef.current += 1;
    completedTurnEpochRef.current = null;
    guideFlushBlockedRef.current = false;
  }, []);

  const drain = useMemo(() => {
    /** Run the owed drain if nothing blocks it. A trigger that arrives while a send is in flight is latched instead. `wake` marks
     * main's drain wake-ups (callback refresh, hold release); `lease` marks the host's idle signal or a hold release, the only
     * triggers that pay an early payment the host refused as busy. `frame` marks the idle signal itself: main ignores it, so it
     * pays only that busy-refused payment and never a debt main would pay on its own triggers. */
    function pump({ early = false, wake = false, lease = false, frame = false }: {
      early?: boolean; wake?: boolean; lease?: boolean; frame?: boolean;
    } = {}): void {
      const state = drainRef.current;
      if (state.phase === "in-flight") {
        state.latched = true;
        if (lease) state.leaseFreed = true;
        return;
      }
      if (state.phase === "idle" || !liveRef.current) return;
      const handoff = guideFlushInflightRef.current;
      // A wake-up while an older guide still owns its batch, with nothing pending behind it, spends the newer turn's debt (main
      // consumes its held drain and finds nothing).
      if (wake && handoff && state.gen !== handoff.gen && messageQueueStore.getPending().length === 0) {
        drainRef.current = IDLE;
        return;
      }
      // Renders carry no lease information, so a busy-refused early payment waits for the host to report its lease free.
      if (state.phase === "released" && !lease && !state.woken) return;
      if (frame && state.phase !== "released") return;
      // A debt whose allowance is spent is main's held drain: only main's own wake-ups (a callback refresh or a hold release)
      // pay it, never a settlement, a finalizer or a stream edge.
      if (state.phase === "owed" && state.spent === MAX_SPECULATIVE_FAILURES && !wake) return;
      if (chatSubmitBlockedRef.current || handoff || foreignStartRef.current.active) {
        // Keep the host's signal: no later host work may send another.
        if (state.phase === "released" && lease) drainRef.current = { ...state, woken: true };
        // A debt a hold or an unadmitted start defers is main's held drain: until main's wake-up, later triggers may only pay it
        // speculatively, so a failure there keeps the fallback.
        else if (!handoff && state.phase === "owed" && !state.early && state.spent === undefined) {
          drainRef.current = { ...state, early: true };
        }
        return;
      }
      const heldDrain = state.phase === "owed" && state.spent === MAX_SPECULATIVE_FAILURES;
      const kind: DrainAttemptKind = !heldDrain && (state.phase === "released" || early || (state.phase === "owed" && state.early))
        ? "early" : "normal";
      drainRef.current = IDLE;
      start({
        kind,
        // A launch cancelled before its adapter call has not spent the host's signal.
        debt: state.phase === "released" ? { ...state, woken: true } : state,
        ...(state.scope === "all" ? {} : { itemIds: state.scope }),
        // Only an early payment returns its debt (see settle): a busy refusal waits for the next host idle signal.
        resume: kind === "early" ? { phase: "released", gen: state.gen, scope: state.scope, spent: state.spent } : IDLE,
      });
    }

    function start({ kind, resume, debt = resume, deferSend = true, itemIds, intent, composerItemId }: {
      kind: DrainAttemptKind;
      resume: DrainResume;
      debt?: DrainResume;
      deferSend?: boolean;
      itemIds?: ReadonlySet<string>;
      intent?: UserKeyboardIntentSnapshot;
      composerItemId?: string;
    }): void {
      const reserveGroup = () => {
        const pending = messageQueueStore.getPending().filter((item) => itemIds === undefined || itemIds.has(item.id));
        const group = groupQueueItems(pending)[0];
        return group ? messageQueueStore.reservePending(new Set(group.map((item) => item.id))) : null;
      };
      const firstReservation = reserveGroup();
      if (!firstReservation) return;
      const deliveryEpoch = ++queueDeliveryEpochRef.current;
      const flight: DrainInFlight = {
        phase: "in-flight", kind, resume, debt, turnGen: admissionGenRef.current, requests: new Set(), admitted: false, latched: false,
        leaseFreed: false, after: "none",
      };
      drainRef.current = flight;
      /** Another turn owns the surface or an automatic send would land under a blocker. */
      const blocked = () => chatSubmitBlockedRef.current || foreignStartRef.current.active || !liveRef.current;
      const superseded = () => admissionGenRef.current !== flight.turnGen;
      const send = async () => {
        let accepted = false;
        let heldBeforeNextGroup = false;
        let cancelled = false;
        /** The first refused group's host refusal code; undefined when the renderer or transport failed it. */
        let refusal: string | undefined;
        try {
          // Superseded before the first adapter call (unmount, reset, interrupt): the claimed rows go back to the queue.
          if (queueDeliveryEpochRef.current !== deliveryEpoch) {
            messageQueueStore.releaseReservation(firstReservation.id);
            return;
          }
          let reservation: ReturnType<MessageQueueStore["reservePending"]> = firstReservation;
          let first = true;
          while (reservation && queueDeliveryEpochRef.current === deliveryEpoch) {
            const group = reservation.items;
            const reservationId = reservation.id;
            // A deferred automatic launch revalidates at the adapter call; the triggers it was started for may be gone.
            if (first && kind !== "explicit" && (blocked() || superseded())) {
              messageQueueStore.releaseReservation(reservationId);
              cancelled = true;
              return;
            }
            startQueueTurn();
            const appSource = queueAppSource(group);
            const composerItem = group.find((item) => item.id === composerItemId);
            const queued = group.filter((item) => item !== composerItem);
            const text = [formatQueueInject(queued), ...(composerItem ? [composerItem.text] : [])].filter(Boolean).join("\n");
            const interrupt = first && intent !== undefined;
            let withheld = false;
            const deliveryState: {
              disposition: "pending" | "accepted" | "refused"; accepted: boolean; sendRequestId: string; canDispatch: () => boolean;
            } = {
              disposition: "pending",
              accepted: false,
              sendRequestId: crypto.randomUUID(),
              // The adapter asks again just before IPC: a hold or a newer turn may have landed during its preflight awaits.
              canDispatch: () => {
                if (kind !== "explicit" && (blocked() || superseded())) withheld = true;
                return !withheld;
              },
            };
            const accept = () => {
              if (deliveryState.disposition !== "pending") return;
              deliveryState.disposition = "accepted";
              deliveryState.accepted = true;
              messageQueueStore.commitReservation(reservationId);
            };
            const refuse = (code?: string) => {
              if (deliveryState.disposition !== "pending") return;
              deliveryState.disposition = "refused";
              refusal = code;
              messageQueueStore.releaseReservation(reservationId);
            };
            queueDeliveryInflightRef.current.set(deliveryState.sendRequestId, accept);
            flight.requests.add(deliveryState.sendRequestId);
            accepted = false;
            try {
              const delivery = onAskRef.current(text, interrupt ? intent : undefined, {
                ...(interrupt ? { injectHint: "interrupt" as const } : { injectHint: "queue" as const, inputOrigin: "queue-auto" as const }),
                ...(appSource === undefined ? {} : { appSource }),
                queueDelivery: deliveryState,
                onAccepted: accept,
                onRefused: refuse,
              });
              if (delivery) await delivery;
            } catch (error) {
              refuse();
              console.warn("[message-queue] delivery failed; items kept:", errorMessage(error));
            } finally {
              queueDeliveryInflightRef.current.delete(deliveryState.sendRequestId);
              // An adapter that returned without a disposition did not prove delivery.
              refuse();
            }
            if (withheld && deliveryState.disposition !== "accepted") {
              // Nothing reached the host: the first group's debt stands; a later group is left behind the blocker.
              if (first) cancelled = true;
              else { accepted = true; heldBeforeNextGroup = blocked(); }
              return;
            }
            if (deliveryState.disposition !== "accepted") return;
            accepted = true;
            first = false;
            if (queueDeliveryEpochRef.current !== deliveryEpoch) return;
            // A newer turn owns the surface; its own done owes the remaining groups.
            if (superseded() || !liveRef.current) return;
            if (blocked()) {
              heldBeforeNextGroup = true;
              return;
            }
            reservation = reserveGroup();
          }
        } finally {
          if (queueDeliveryEpochRef.current === deliveryEpoch && drainRef.current === flight) {
            if (cancelled) cancel(flight);
            else settle(flight, accepted, heldBeforeNextGroup, refusal);
          }
        }
      };
      // Claim only this source group; later groups stay queued until their own send starts.
      if (deferSend) queueMicrotask(() => { void send(); });
      else void send();
    }

    function settle(flight: DrainInFlight, accepted: boolean, heldBeforeNextGroup: boolean, refusal: string | undefined): void {
      const owedNow: DrainState = { phase: "owed", gen: admissionGenRef.current, scope: "all" };
      if (accepted) {
        // Acceptance is an admission: earlier debts are paid. A done seen meanwhile, or groups left behind a hold, owe anew.
        drainRef.current = heldBeforeNextGroup || flight.after !== "none" ? owedNow : IDLE;
        pump();
        return;
      }
      if (flight.after === "durable") {
        drainRef.current = owedNow;
        pump();
        return;
      }
      // An explicit send that was not admitted leaves the earlier debt as it was, as main leaves its held drain; the next trigger
      // pays it, not this settlement.
      if (flight.kind === "explicit") {
        drainRef.current = resumeOf(flight);
        return;
      }
      // A newer turn was admitted during the send: it supersedes the debt (as an admission clears main's held drain), and its
      // own done owes afresh.
      if (flight.admitted) {
        drainRef.current = IDLE;
        return;
      }
      // Speculative sends (an early payment and its retries) share one allowance; busy and uncoded failures both use it. A busy
      // host keeps the debt for its idle signal; any other host refusal spends it, as the same input would be refused again. No
      // host code means no idle proof, so the debt is owed again and a trigger latched in flight replays it. That trigger may be
      // the send's own render, so once the allowance is used up latched triggers are dropped and the debt waits for the next
      // refresh or hold release after settlement (see MAX_SPECULATIVE_FAILURES for what that cannot rule out).
      const prior = flight.kind === "early" ? spentOf(flight.debt) ?? 0 : spentOf(flight.debt);
      let resume: DrainResume = IDLE;
      if (prior !== undefined && prior < MAX_SPECULATIVE_FAILURES && (refusal === undefined || refusal === HOST_BUSY_REFUSAL)) {
        const spent = prior + 1;
        const { gen, scope } = flight.debt.phase === "idle" ? { gen: admissionGenRef.current, scope: "all" as const } : flight.debt;
        resume = spent === MAX_SPECULATIVE_FAILURES ? { phase: "owed", gen, scope, spent }
          : refusal === HOST_BUSY_REFUSAL ? { phase: "released", gen, scope, spent }
          : { phase: "owed", gen, scope, spent };
      }
      drainRef.current = resume;
      if (resume.phase === "released") {
        // The lease freed while the refused send was in flight: replay now rather than wait for the next idle signal.
        if (flight.leaseFreed) pump({ lease: true });
      } else if (resume.phase === "owed" && resume.spent !== MAX_SPECULATIVE_FAILURES && flight.latched) pump();
    }

    /** No adapter call was made: the debt stands unless a newer admission superseded it. */
    function cancel(flight: DrainInFlight): void {
      drainRef.current = flight.after === "durable"
        ? { phase: "owed", gen: admissionGenRef.current, scope: "all" }
        : flight.admitted ? IDLE
        // A cancelled early payment stays early, so its one refusal still returns the debt.
        : flight.kind === "early" && flight.debt.phase === "owed" ? { ...flight.debt, early: true } : flight.debt;
      pump();
    }

    return { pump, start };
  }, [messageQueueStore, startQueueTurn]);

  /** Mark a send this queue does not own as starting; automatic delivery waits until it is admitted or settles. */
  const trackForeignStart = useCallback((delivery: void | Promise<void>) => {
    const token = foreignStartRef.current.token + 1;
    foreignStartRef.current = { active: true, token };
    void Promise.resolve(delivery).catch(() => {}).finally(() => {
      if (foreignStartRef.current.token !== token || !foreignStartRef.current.active) return;
      foreignStartRef.current = { active: false, token };
      drain.pump();
    });
  }, [drain]);

  useEffect(() => {
    if (streaming && !previousStreamingRef.current) {
      // Our own dispatched send's optimistic stream start is not a foreign turn; a launch that has not called its adapter yet
      // cannot have started one.
      const state = drainRef.current;
      if (state.phase !== "in-flight" || state.requests.size === 0) foreignStartRef.current = { ...foreignStartRef.current, active: true };
      startQueueTurn();
    } else if (!streaming && previousStreamingRef.current && foreignStartRef.current.active) {
      foreignStartRef.current = { ...foreignStartRef.current, active: false };
      drain.pump();
    }
    previousStreamingRef.current = streaming;
  }, [streaming, startQueueTurn, drain]);

  // dev/e2e runtime test hook — Playwright launches production-built renderer assets, so this must use preload runtime env
  // instead of build-time NODE_ENV.
  useEffect(() => {
    const key = DEV_STORE_KEY[surface];
    const w = window as unknown as Partial<Record<typeof key, MessageQueueStore>> & {
      ave?: { env?: { isDev?: boolean; isE2E?: boolean } };
    };
    if (w.ave?.env?.isDev === true && w.ave?.env?.isE2E === true) {
      w[key] = messageQueueStore;
    }
    return () => {
      if (w[key] === messageQueueStore) {
        delete w[key];
      }
    };
  }, [messageQueueStore, surface]);

  /** True when the keyboard event was raised inside THIS composer's textarea. */
  const ownsTarget = useCallback(
    (target: EventTarget | null): boolean => {
      const textarea = composerRef.current?.textarea();
      return textarea !== null && textarea !== undefined && target === textarea;
    },
    [composerRef],
  );
  const resetQueue = useCallback(() => {
    messageQueueStore.clear();
    drainRef.current = IDLE;
    admissionGenRef.current += 1;
    foreignStartRef.current = { active: false, token: foreignStartRef.current.token + 1 };
    queueDeliveryEpochRef.current += 1;
    queueDeliveryInflightRef.current.clear();
    // The guide-flush refs are turn-scoped, and `done` is what normally clears
    // them. Switching sessions mid-turn means that `done` never arrives for
    // this hook, so a refusal from the old session would keep suppressing
    // brake-point hand-offs in the new one. Reset them with the queue.
    guideFlushInflightRef.current = null;
    startQueueTurn();
  }, [messageQueueStore, startQueueTurn]);

  useEffect(() => { resetQueue(); }, [currentSessionId, resetQueue]);

  // Unmounting ends the queue's lifetime even when the same session stays selected: stop in-flight loops and owed drains.
  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
      queueDeliveryEpochRef.current += 1;
      drainRef.current = IDLE;
    };
  }, []);

  /** An explicit delivery (Send Now, Esc, Cmd-Enter) supersedes an automatic flight; a refusal restores the earlier debt. */
  const sendExplicitly = useCallback((options: { itemIds?: ReadonlySet<string>; intent: UserKeyboardIntentSnapshot; composerItemId?: string }) => {
    const state = drainRef.current;
    const resume: DrainResume = state.phase === "in-flight" ? resumeOf(state) : state;
    drain.start({ kind: "explicit", resume, deferSend: false, ...options });
  }, [drain]);

  /** Keep rows until guide acceptance; serialize flushes and stop retrying refusals until turn end, when queued text can
   * drain as a fresh turn. */
  const flushQueueViaGuide = useCallback(function flushQueueViaGuide(itemIds?: ReadonlySet<string>) {
    if (!guide || !liveRef.current || drainRef.current.phase === "in-flight" || chatSubmitBlockedRef.current) return;
    if (guideFlushInflightRef.current || guideFlushBlockedRef.current) return;
    const batchIds = itemIds ?? new Set(messageQueueStore.getPending().map((item) => item.id));
    const reservation = messageQueueStore.reservePending(batchIds);
    if (!reservation) return;
    const count = reservation.items.length;
    const formatted = formatQueueInject(reservation.items);
    const turnEpoch = turnEpochRef.current;
    const handoff = {
      id: reservation.id, text: formatted, ids: new Set(reservation.items.map((item) => item.id)), gen: admissionGenRef.current,
      disposition: undefined as "dropped" | "delivered" | undefined,
    };
    guideFlushInflightRef.current = handoff;
    void (async () => {
      let accepted = false;
      const reportFailure = (reason: string) => {
        if (turnEpochRef.current !== turnEpoch) return;
        const reasonLabel =
          reason === "queue-full" ? t("chatView.queueFlushFailReasonFull") :
          reason === "too-long" ? t("chatView.queueFlushFailReasonTooLong") :
          reason === "no-active-turn" ? t("chatView.queueFlushFailReasonNoTurn") :
          `(${reason})`;
        guideFlushBlockedRef.current = completedTurnEpochRef.current !== turnEpoch;
        guide.onError(t("chatView.queueFlushFailMessage", { count, reasonLabel }));
        console.warn(`[message-queue] guide flush refused (${reason}), items kept:`, formatted.slice(0, 80));
      };
      try {
        const source = queueAppSource(reservation.items);
        const result = source === undefined ? await guide.inject(formatted) : await guide.inject(formatted, undefined, source);
        if (guideFlushInflightRef.current !== handoff) return;
        if (handoff.disposition === "delivered" || result?.ok === true) {
          if (handoff.disposition === "dropped") return;
          accepted = true;
          messageQueueStore.settleReservation(reservation.id, formatted);
          return;
        }
        reportFailure(result?.error ?? "unknown");
      } catch {
        if (handoff.disposition === "delivered") accepted = true;
        else if (guideFlushInflightRef.current === handoff) reportFailure("unknown");
      } finally {
        messageQueueStore.settleReservation(reservation.id);
        if (guideFlushInflightRef.current === handoff) {
          const state = drainRef.current;
          // A completion of this guide's own turn owes every pending row once the reply did not deliver the batch.
          if (!accepted && state.phase === "owed" && state.gen === handoff.gen) state.scope = "all";
          // The hand-off keeps blocking other pumps until its queued evaluation, so none can spend a debt it is still deciding.
          queueMicrotask(() => {
            if (guideFlushInflightRef.current !== handoff) return;
            guideFlushInflightRef.current = null;
            if (accepted && turnEpochRef.current === turnEpoch && completedTurnEpochRef.current !== turnEpoch) {
              flushQueueViaGuide(batchIds);
              return;
            }
            // The reply settles a drain owed while these rows were reserved. One owed by a newer turn is paid early.
            const owed = drainRef.current;
            // A hold that defers this turn's own drain past the reply owes every pending row (main's held drain is unfiltered).
            if (owed.phase === "owed" && owed.gen === handoff.gen && chatSubmitBlockedRef.current) owed.scope = "all";
            drain.pump({ early: owed.phase === "owed" && owed.gen !== handoff.gen });
          });
        }
      }
    })();
  }, [messageQueueStore, guide, t, drain]);

  useEffect(() => {
    const unsub = subscribeStream((ev) => {
      // The host's lease is free: a busy-refused early payment may go now. The frame is turn-less, so no turn filter applies.
      if (ev.type === CHAT_ACTIVITY_IDLE_FRAME) {
        drain.pump({ lease: true, frame: true });
        return;
      }
      // Admission belongs to the request even when a newer request owns the visible turn.
      if (ev.type === "user_message" && ev.sendRequestId !== undefined) queueDeliveryInflightRef.current.get(ev.sendRequestId)?.();
      // Superseded frames cannot drive the visible turn or its queue drain.
      if (isCurrentTurnEvent && !isCurrentTurnEvent(ev)) return;
      if (ev.type === "done" && ev.projectWorkRevoked === true) {
        resetQueue();
        return;
      }
      if (ev.type === "user_message") {
        // An admitted turn supersedes every earlier debt; its own done owes afresh.
        admissionGenRef.current += 1;
        foreignStartRef.current = { ...foreignStartRef.current, active: false };
        const state = drainRef.current;
        if (state.phase === "in-flight") {
          if (ev.sendRequestId !== undefined && state.requests.has(ev.sendRequestId)) state.turnGen = admissionGenRef.current;
          state.admitted = true;
          state.resume = IDLE;
          state.after = "none";
        } else {
          drainRef.current = IDLE;
        }
        startQueueTurn();
        return;
      }
      if (ev.type === "tool_end") {
        // mid-turn brake-point — 엔진 round boundary 에 합류 (onGuide).
        flushQueueViaGuide();
        return;
      }
      if (ev.type === "guidance_injected") {
        // Delivered. The text is a user bubble in the transcript now, so the row has somewhere to have gone — this is the only
        // place it is cleared after a hand-off.
        const text = typeof ev.text === "string" ? ev.text : "";
        if (text.length > 0) {
          const handoff = guideFlushInflightRef.current;
          if (handoff && text.includes(handoff.text)) {
            handoff.disposition = "delivered";
            messageQueueStore.settleReservation(handoff.id, handoff.text);
          }
          messageQueueStore.clearDelivered(text);
        }
        return;
      }
      if (ev.type === "guidance_dropped") {
        // The engine took it but could not deliver it. The rows are the user's again so the end-of-turn drain below picks them up
        // — the `done` that follows this event does exactly that.
        const handoff = guideFlushInflightRef.current;
        if (handoff && (!ev.text || ev.text.includes(handoff.text))) handoff.disposition = "dropped";
        messageQueueStore.releaseHandedOff();
        return;
      }
      if (ev.type === "error") {
        // A turn that ends in an error has still ended, and `done` does not always follow. Release the block here too, or one
        // refused hand-off would keep suppressing brake points for every turn after it.
        guideFlushBlockedRef.current = false;
        return;
      }
      if (ev.type === "done") {
        completedTurnEpochRef.current = turnEpochRef.current;
        // A refusal only blocks the rest of THAT turn; the next one starts clean and may use its brake points again.
        guideFlushBlockedRef.current = false;
        // turn 종료 시 큐 잔존 항목 → 새 user message 로 자동 inject.
        // inputOrigin "queue-auto" 사용 — chat.ts validator 가 userActivation
        // 검사 우회 (IPC stream context = user gesture 밖).
        const state = drainRef.current;
        if (state.phase === "in-flight") {
          // A done during a send is paid by that send's acceptance. It survives a refusal only when a hold caught it or a
          // newer turn was admitted during the send; otherwise it is the trailing frame of the turn the send replaces.
          if (chatSubmitBlockedRef.current || state.admitted) {
            state.after = "durable";
            state.latched = true;
          } else if (state.after === "none") {
            state.after = "contingent";
          }
          return;
        }
        foreignStartRef.current = { ...foreignStartRef.current, active: false };
        // With nothing pending behind an outstanding guide, only that batch is owed (it drains if the reply does not deliver it).
        // An older turn's batch is not this turn's debt: as on main, it waits for the next turn end rather than its reply.
        const handoff = guideFlushInflightRef.current;
        const onlyGuideBatch = !chatSubmitBlockedRef.current && handoff !== null && messageQueueStore.getPending().length === 0;
        if (onlyGuideBatch && handoff.gen !== admissionGenRef.current && state.phase === "idle") return;
        const scope: DrainScope = onlyGuideBatch ? handoff.ids : "all";
        drainRef.current = {
          phase: "owed",
          gen: admissionGenRef.current,
          scope: state.phase === "idle" ? scope : mergeDrainScope(state.scope, scope),
        };
        drain.pump();
      }
    });
    return unsub;
  }, [subscribeStream, flushQueueViaGuide, messageQueueStore, drain, startQueueTurn, isCurrentTurnEvent, resetQueue]);

  // Hold release and a refreshed send callback are drain triggers; automatic sends use the latest committed callback.
  useEffect(() => {
    onAskRef.current = onAsk;
    const holdReleased = wasSubmitBlockedRef.current && !chatSubmitBlocked;
    wasSubmitBlockedRef.current = chatSubmitBlocked;
    if (!chatSubmitBlocked) drain.pump({ wake: true, lease: holdReleased });
  }, [chatSubmitBlocked, onAsk, drain]);

  // Do not drain on transient streaming=false; use real brake points or explicit user injection. An empty queue leaves
  // Escape as abort only.
  const flushQueueAsUserMessage = useCallback(() => {
    if (messageQueueStore.getPending().length === 0) {
      void onAbort();
      return;
    }
    if (chatSubmitBlocked) return;
    sendExplicitly({ intent: captureComposerKeyboardIntent() });
  }, [messageQueueStore, onAbort, sendExplicitly, chatSubmitBlocked]);

  // composer Enter morph — busy = queue.add, idle = onAsk 직행. ⌘⏎ = 즉시 주입 (LLM abort + 큐 selected + 현재 입력).
  const handleComposerSend = useCallback(
    (intent: UserKeyboardIntentSnapshot) => {
      const text = question;
      if (text.trim().length === 0 && attachments.length === 0) return;
      if (appSource === undefined && interceptSubmit?.(text)) {
        setQuestion("");
        return;
      }
      if (chatSubmitBlocked) return;
      if (streaming) {
        // Busy: 큐에 추가. cap 초과 throw catch 해서 textarea 보존.
        if (text.trim().length > 0) {
          try {
            messageQueueStore.add(augmentFileReferenceMarkers(text, attachments), appSource);
          } catch (err) {
            console.warn("[message-queue] add rejected:", errorMessage(err));
            return;
          }
        }
        // 첨부도 같이 비움 — busy 분기에서 첨부 잔존하면 다음 idle 입력 시 의도치 않게 따라감 (mental model 위배). 큐 schema 가 첨부 비포함이라 busy 시 첨부는 명시적으로 사용자가 재선택하는
        // 것이 명확.
        setQuestion("");
        if (attachments.length > 0) setAttachments([]);
      } else {
        // Idle: 직행 전송
        startQueueTurn();
        trackForeignStart(appSource === undefined ? onAsk(text, intent) : onAsk(text, undefined, { appSource }));
      }
    },
    [
      question, appSource, attachments, streaming, messageQueueStore, onAsk,
      setQuestion, setAttachments, interceptSubmit, chatSubmitBlocked, startQueueTurn, trackForeignStart,
    ],
  );

  const handleImmediateInject = useCallback(() => {
    const text = question.trim();
    if (appSource === undefined && !messageQueueStore.getPending().some((item) => item.selected && item.appSource !== undefined) && interceptSubmit?.(text)) {
      setQuestion("");
      return;
    }
    if (chatSubmitBlocked) return;
    const selected = messageQueueStore.getPending().filter((item) => item.selected);
    if (selected.length === 0 && text.length === 0) return;
    const candidates = [...selected, ...(text.length > 0 ? [{ appSource }] : [])];
    if (groupQueueItems(candidates).length === 1) {
      const source = queueAppSource(candidates);
      const taken = messageQueueStore.takeAll(new Set(selected.map((item) => item.id)));
      const combined = [formatQueueInject(taken), text].filter(Boolean).join("\n");
      queueDeliveryEpochRef.current += 1;
      const state = drainRef.current;
      if (state.phase === "in-flight") drainRef.current = resumeOf(state);
      setQuestion("");
      startQueueTurn();
      trackForeignStart(onAsk(combined, captureComposerKeyboardIntent(), { injectHint: "interrupt",
        ...(source === undefined ? {} : { appSource: source }) }));
      return;
    }
    let composerItem: MessageQueueItem | undefined;
    if (text.length > 0) {
      try {
        composerItem = messageQueueStore.add(text, appSource);
      } catch (err) {
        console.warn("[message-queue] add rejected:", errorMessage(err));
        return;
      }
    }
    const itemIds = new Set([...selected.map((item) => item.id), ...(composerItem ? [composerItem.id] : [])]);
    setQuestion("");
    sendExplicitly({ itemIds, intent: captureComposerKeyboardIntent(), ...(composerItem ? { composerItemId: composerItem.id } : {}) });
  }, [question, appSource, messageQueueStore, setQuestion, interceptSubmit, sendExplicitly, startQueueTurn, onAsk, chatSubmitBlocked,
    trackForeignStart]);

  // Queue delivery waits like draft submit while a turn-parking approval is pending.
  const handleMessageQueueSendNow = useCallback((item: MessageQueueItem) => {
    if (chatSubmitBlocked) return;
    sendExplicitly({ itemIds: new Set([item.id]), intent: captureComposerKeyboardIntent() });
  }, [sendExplicitly, chatSubmitBlocked]);

  // ESC 우선순위
  //   1. 모달 (Radix Dialog [data-state="open"]) → 모달이 가로챔 (defensive)
  //   2. 큐 선택 항목 있음 → 선택 해제만 (LLM 안 건드림)
  //   3. composer textarea 안에서 ESC → LLM 취소
  useEffect(() => {
    if (!streaming) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (blockingSurfaceCovers(e.target)) return;
      if (messageQueueStore.hasSelected()) {
        e.preventDefault();
        messageQueueStore.clearSelection();
        return;
      }
      if (!ownsTarget(e.target)) return;
      e.preventDefault();
      // ESC = LLM abort + the queue injected as a new user message — not a bare stop. An empty queue is a plain abort; onAsk
      // aborts for itself.
      flushQueueAsUserMessage();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [streaming, messageQueueStore, ownsTarget, flushQueueAsUserMessage]);

  // ⌘⏎ — composer textarea 에서 즉시 주입. busy 시 = 인터럽트 (LLM abort + 새
  // turn). idle 시도 동작 (큐가 있으면 큐+입력 inject, 없으면 입력만 send).
  // 사용자 mental model: "⌘⏎ = 지금 즉시 보내" — busy/idle 무관 일관 동작.
  // 가드 (streaming) 제거 — 사용자 보고 2026-05-15 (idle ⌘⏎ 가 무동작이던 회귀).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!matchesShortcut("composer.sendNow", e)) return;
      // 한국어 IME composing 가드 제거 — composing 시 첫 ⌘⏎ 가 IME commit 으로 소비되고 두 번째 ⌘⏎ 가 동작하는 회귀 (사용자 보고 2026-05-15). 미확정 음절 손실은 마이너 —
      // 사용자 의도 (인터럽트) 가 명확.
      if (blockingSurfaceCovers(e.target)) return;
      if (!ownsTarget(e.target)) return;
      e.preventDefault();
      handleImmediateInject();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [handleImmediateInject, ownsTarget]);

  // ⌘K = 가이드 호출. text 비어 있으면 noop. busy 와 무관 (idle 에서도 가이드 가능).
  useEffect(() => {
    if (!guide) return;
    const handler = (e: KeyboardEvent) => {
      if (!matchesShortcut("composer.guide", e)) return;
      if (e.isComposing) return;
      if (blockingSurfaceCovers(e.target)) return;
      const text = question.trim();
      if (text.length === 0) return;
      e.preventDefault();
      // Capture the gesture's one-shot intent now, inside the key handler, before any await.
      const intent = captureComposerKeyboardIntent();
      void (async () => {
        const formatted = augmentFileReferenceMarkers(text, attachments);
        const result = appSource === undefined ? await guide.inject(formatted, intent) : await guide.inject(formatted, undefined, appSource);
        if (result?.ok === true) {
          if (draftIdentityRef.current === draftIdentity && appSourceRef.current === appSource) {
            setQuestion((current) => current === question ? "" : current);
          }
        } else if (result?.ok === false) {
          const message =
            result.error === "queue-full" ? t("chatView.guideErrorQueueFull") :
            result.error === "too-long" ? t("chatView.guideErrorTooLong") :
            result.error === "no-active-turn" ? t("chatView.guideErrorNoActiveTurn") :
            t("chatView.guideErrorFailed", { error: result.error });
          guide.onError(message);
        }
      })();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [question, appSource, draftIdentity, attachments, guide, setQuestion, t]);

  return {
    messageQueueStore,
    handleComposerSend,
    handleMessageQueueSendNow,
    flushQueueAsUserMessage,
  };
}
