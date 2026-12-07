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
import type { ChatStreamEvent } from "../../../lib/chat-stream-state.js";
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

  const queueAutoInflightRef = useRef(false);
  const queueDeliveryEpochRef = useRef(0);
  const queueDeliveryInflightRef = useRef(new Map<string, () => void>());
  /** A guide hand-off is awaiting its result — do not send the same items again. */
  const guideFlushInflightRef = useRef<{ id: string; text: string; disposition?: "dropped" | "delivered" } | null>(null);
  /** The engine refused this turn's hand-off — stop retrying until the turn ends. */
  const guideFlushBlockedRef = useRef(false);
  const turnEpochRef = useRef(0);
  const completedTurnEpochRef = useRef<number | null>(null);
  const previousStreamingRef = useRef(streaming);
  // A turn-parking approval (the turn's own or an owned child's) holds automatic delivery too. A turn that ends meanwhile
  // leaves its drain owed; the hold's release pays it.
  const chatSubmitBlockedRef = useRef(chatSubmitBlocked);
  chatSubmitBlockedRef.current = chatSubmitBlocked;
  const heldDrainRef = useRef(false);
  const resumedDrainRef = useRef<{ deliveryEpoch: number; retry?: () => void } | null>(null);

  const startQueueTurn = useCallback(() => {
    turnEpochRef.current += 1;
    completedTurnEpochRef.current = null;
    guideFlushBlockedRef.current = false;
  }, []);

  useEffect(() => {
    if (streaming && !previousStreamingRef.current) startQueueTurn();
    previousStreamingRef.current = streaming;
  }, [streaming, startQueueTurn]);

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
    heldDrainRef.current = false;
    resumedDrainRef.current = null;
    queueDeliveryEpochRef.current += 1;
    queueAutoInflightRef.current = false;
    queueDeliveryInflightRef.current.clear();
    // The guide-flush refs are turn-scoped, and `done` is what normally clears
    // them. Switching sessions mid-turn means that `done` never arrives for
    // this hook, so a refusal from the old session would keep suppressing
    // brake-point hand-offs in the new one. Reset them with the queue.
    guideFlushInflightRef.current = null;
    startQueueTurn();
  }, [messageQueueStore, startQueueTurn]);

  useEffect(() => { resetQueue(); }, [currentSessionId, resetQueue]);

  const drainPendingQueue = useCallback(function drainPendingQueue({ deferSend = true, itemIds, intent, composerItemId, resumeHeldDrain = false }: {
    deferSend?: boolean;
    itemIds?: ReadonlySet<string>;
    intent?: UserKeyboardIntentSnapshot;
    composerItemId?: string;
    resumeHeldDrain?: boolean;
  } = {}) {
    // Every automatic drain (done, guide retry, continuation) waits for the hold; the release effect owes it.
    if (!intent && chatSubmitBlockedRef.current) {
      heldDrainRef.current = true;
      return;
    }
    if (!intent && (queueAutoInflightRef.current || guideFlushInflightRef.current)) {
      // Rows outside an in-flight guide batch stay owed the drain; the guide's completion runs it.
      if (guideFlushInflightRef.current && messageQueueStore.getPending().length > 0) heldDrainRef.current = true;
      return;
    }
    const reserveGroup = () => {
      const pending = messageQueueStore.getPending().filter((item) => itemIds === undefined || itemIds.has(item.id));
      const group = groupQueueItems(pending)[0];
      return group ? messageQueueStore.reservePending(new Set(group.map((item) => item.id))) : null;
    };
    const firstReservation = reserveGroup();
    if (!firstReservation) return;
    const deliveryEpoch = ++queueDeliveryEpochRef.current;
    const resumedDrain: NonNullable<typeof resumedDrainRef.current> | null = resumeHeldDrain ? { deliveryEpoch } : null;
    if (resumedDrain) resumedDrainRef.current = resumedDrain;
    queueAutoInflightRef.current = true;
    const send = async () => {
      let lastDeliveryAccepted = false;
      try {
        let reservation: ReturnType<MessageQueueStore["reservePending"]> = firstReservation;
        let first = true;
        while (reservation && queueDeliveryEpochRef.current === deliveryEpoch) {
          const group = reservation.items;
          const reservationId = reservation.id;
          startQueueTurn();
          const appSource = queueAppSource(group);
          const composerItem = group.find((item) => item.id === composerItemId);
          const queued = group.filter((item) => item !== composerItem);
          const text = [formatQueueInject(queued), ...(composerItem ? [composerItem.text] : [])].filter(Boolean).join("\n");
          const interrupt = first && intent !== undefined;
          const deliveryState: { disposition: "pending" | "accepted" | "refused"; accepted: boolean; sendRequestId: string } = {
            disposition: "pending",
            accepted: false,
            sendRequestId: crypto.randomUUID(),
          };
          const accept = () => {
            if (deliveryState.disposition !== "pending") return;
            deliveryState.disposition = "accepted";
            deliveryState.accepted = true;
            if (resumedDrain && resumedDrainRef.current === resumedDrain && queueDeliveryEpochRef.current === deliveryEpoch) {
              resumedDrainRef.current = null;
              heldDrainRef.current = false;
            }
            messageQueueStore.commitReservation(reservationId);
          };
          const refuse = () => {
            if (deliveryState.disposition !== "pending") return;
            deliveryState.disposition = "refused";
            messageQueueStore.releaseReservation(reservationId);
          };
          queueDeliveryInflightRef.current.set(deliveryState.sendRequestId, accept);
          lastDeliveryAccepted = false;
          try {
            const delivery = onAsk(text, interrupt ? intent : undefined, {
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
          if (deliveryState.disposition !== "accepted") return;
          lastDeliveryAccepted = true;
          first = false;
          if (queueDeliveryEpochRef.current !== deliveryEpoch) return;
          if (chatSubmitBlockedRef.current) {
            heldDrainRef.current = true;
            return;
          }
          reservation = reserveGroup();
        }
      } finally {
        const stillResuming = resumedDrain !== null && resumedDrainRef.current === resumedDrain;
        if (stillResuming) resumedDrainRef.current = null;
        if (queueDeliveryEpochRef.current === deliveryEpoch) {
          queueAutoInflightRef.current = false;
          if (stillResuming) resumedDrain.retry?.();
          if (intent && lastDeliveryAccepted && completedTurnEpochRef.current === turnEpochRef.current) drainPendingQueue();
        }
      }
    };
    // Claim only this source group; later groups stay queued until their own send starts.
    if (deferSend) queueMicrotask(() => { void send(); });
    else void send();
  }, [messageQueueStore, onAsk, startQueueTurn]);

  /** Keep rows until guide acceptance; serialize flushes and stop retrying refusals until turn end, when queued text can
   * drain as a fresh turn. */
  const flushQueueViaGuide = useCallback(function flushQueueViaGuide(itemIds?: ReadonlySet<string>) {
    if (!guide || queueAutoInflightRef.current || chatSubmitBlockedRef.current) return;
    if (guideFlushInflightRef.current || guideFlushBlockedRef.current) return;
    const batchIds = itemIds ?? new Set(messageQueueStore.getPending().map((item) => item.id));
    const reservation = messageQueueStore.reservePending(batchIds);
    if (!reservation) return;
    const count = reservation.items.length;
    const formatted = formatQueueInject(reservation.items);
    const turnEpoch = turnEpochRef.current;
    const handoff = { id: reservation.id, text: formatted, disposition: undefined as "dropped" | "delivered" | undefined };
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
          guideFlushInflightRef.current = null;
          const completedTurnEpoch = completedTurnEpochRef.current;
          if (completedTurnEpoch === turnEpoch || (heldDrainRef.current && completedTurnEpoch === turnEpochRef.current)) {
            // The guide can also block the drain of a newer turn that finished before its reply arrived.
            queueMicrotask(() => {
              if (turnEpochRef.current !== completedTurnEpoch || completedTurnEpochRef.current !== completedTurnEpoch) return;
              const owed = heldDrainRef.current;
              const resumeHeldDrain = completedTurnEpoch !== turnEpoch;
              if (resumeHeldDrain && (!owed || chatSubmitBlockedRef.current)) return;
              if (!resumeHeldDrain) heldDrainRef.current = false;
              drainPendingQueue({
                deferSend: false,
                resumeHeldDrain,
                ...(accepted && !owed ? { itemIds: batchIds } : {}),
              });
            });
          } else if (accepted && turnEpochRef.current === turnEpoch && completedTurnEpochRef.current !== turnEpoch) {
            queueMicrotask(() => flushQueueViaGuide(batchIds));
          }
        }
      }
    })();
  }, [messageQueueStore, guide, t, drainPendingQueue]);

  useEffect(() => {
    const unsub = subscribeStream((ev) => {
      // Admission belongs to the request even when a newer request owns the visible turn.
      if (ev.type === "user_message" && ev.sendRequestId !== undefined) queueDeliveryInflightRef.current.get(ev.sendRequestId)?.();
      // Superseded frames cannot drive the visible turn or its queue drain.
      if (isCurrentTurnEvent && !isCurrentTurnEvent(ev)) return;
      if (ev.type === "done" && ev.projectWorkRevoked === true) {
        resetQueue();
        return;
      }
      if (ev.type === "user_message") {
        heldDrainRef.current = false;
        resumedDrainRef.current = null;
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
        // re-entrancy guard (critic Round 2 M4): inflight inject 중 재 done
        // event 무시 — rapid done sequence 시 cascade race 방지.
        drainPendingQueue();
      }
    });
    return unsub;
  }, [subscribeStream, flushQueueViaGuide, messageQueueStore, drainPendingQueue, startQueueTurn, isCurrentTurnEvent, resetQueue]);

  useEffect(() => {
    if (chatSubmitBlocked || !heldDrainRef.current) return;
    const drainHeldQueue = () => {
      if (chatSubmitBlockedRef.current || !heldDrainRef.current) return;
      heldDrainRef.current = false;
      drainPendingQueue();
    };
    const resumedDrain = resumedDrainRef.current;
    if (resumedDrain?.deliveryEpoch === queueDeliveryEpochRef.current) {
      // Replay this trigger after a refusal, using the callback from this render.
      resumedDrain.retry = drainHeldQueue;
      return;
    }
    drainHeldQueue();
  }, [chatSubmitBlocked, drainPendingQueue]);

  // Do not drain on transient streaming=false; use real brake points or explicit user injection. An empty queue leaves
  // Escape as abort only.
  const flushQueueAsUserMessage = useCallback(() => {
    if (messageQueueStore.getPending().length === 0) {
      void onAbort();
      return;
    }
    if (chatSubmitBlocked) return;
    drainPendingQueue({ deferSend: false, intent: captureComposerKeyboardIntent() });
  }, [messageQueueStore, onAbort, drainPendingQueue, chatSubmitBlocked]);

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
        if (appSource === undefined) void onAsk(text, intent);
        else void onAsk(text, undefined, { appSource });
      }
    },
    [
      question, appSource, attachments, streaming, messageQueueStore, onAsk,
      setQuestion, setAttachments, interceptSubmit, chatSubmitBlocked, startQueueTurn,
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
      queueAutoInflightRef.current = false;
      setQuestion("");
      startQueueTurn();
      void onAsk(combined, captureComposerKeyboardIntent(), { injectHint: "interrupt",
        ...(source === undefined ? {} : { appSource: source }) });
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
    drainPendingQueue({ deferSend: false, itemIds, intent: captureComposerKeyboardIntent(), composerItemId: composerItem?.id });
  }, [question, appSource, messageQueueStore, setQuestion, interceptSubmit, drainPendingQueue, startQueueTurn, onAsk, chatSubmitBlocked]);

  // Queue delivery waits like draft submit while a turn-parking approval is pending.
  const handleMessageQueueSendNow = useCallback((item: MessageQueueItem) => {
    if (chatSubmitBlocked) return;
    drainPendingQueue({ deferSend: false, itemIds: new Set([item.id]), intent: captureComposerKeyboardIntent() });
  }, [drainPendingQueue, chatSubmitBlocked]);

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
