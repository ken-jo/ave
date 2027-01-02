import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import type React from "react";
import type { TerminalBehaviorSettings } from "../../../shared/appearance-settings.js";
import type { UserKeyboardIntentSnapshot } from "../../../shared/chat-origin.js";
import type {
  ConversationInputCommand,
  ConversationInputMutation,
  ConversationInputReply,
  ConversationInputState,
} from "../../../shared/conversation-input-command.js";
import { CONVERSATION_INPUT_MAX_CHARS, CONVERSATION_INPUT_MAX_ROWS } from "../../../shared/conversation-input-limits.js";
import { useTranslation } from "../../../i18n/react.js";
import { queueRefusalMessage } from "../utils/queue-refusal-message.js";
import { blockingSurfaceCovers } from "../components/permissions/ApprovalDock.js";
import { captureComposerKeyboardIntent, type ComposerHandle } from "../components/Composer.js";
import { commandRefusedFromAfar } from "../components/slash-picker-data.js";
import type { Attachment } from "../types/attachments.js";
import type { MessageQueueItem, MessageQueueView } from "../state/message-queue-store.js";
import { getRefusedDrafts, hasPendingQueueDraft, subscribeToRefusedDrafts, takeRefusedDraft, trackQueueDraft } from "../state/refused-conversation-drafts.js";
import { composeOutgoingText } from "../utils/compose.js";
import type { ComposerSendOptions } from "./use-send-message.js";
import { matchesShortcut } from "./use-shortcuts.js";
import { retainDraftAttachments } from "./use-attachment-reclaim.js";

type QueueCommand = (command: ConversationInputCommand, intent?: UserKeyboardIntentSnapshot) => Promise<ConversationInputReply>;

const EMPTY_ROWS: readonly MessageQueueItem[] = [];
const subscribeToSnapshot = () => () => undefined;

function handleStaleRow(onStale: (() => void) | undefined) {
  return (error: string) => {
    if (error !== "stale-row" || !onStale) return false;
    onStale();
    return true;
  };
}

function displayRows(state: ConversationInputState | undefined): readonly MessageQueueItem[] {
  return state?.snapshot.rows.map(row => ({
    ...row,
    ...(state.afterStopId === row.id && { afterStop: true as const }),
    selected: row.selected && (row.delivery.state === "pending" || row.delivery.state === "paused"),
    paused: state.afterStopId !== row.id && (state.snapshot.paused || row.delivery.state === "paused"),
    refusalReason: row.delivery.state === "paused" ? row.delivery.reason
      : row.delivery.state === "pending" ? row.delivery.steerRefusal : undefined,
    ...(row.delivery.state === "reserved" ? { handoffReservationId: row.delivery.requestId } : {}),
    ...(row.delivery.state === "handed-off" ? { handedOffAs: row.delivery.handoffId } : {}),
  })) ?? EMPTY_ROWS;
}

interface ConversationInputParams {
  command?: QueueCommand;
  subscribe?: (handler: (state: ConversationInputState) => void) => () => void;
  composerRef: React.RefObject<ComposerHandle | null>;
  currentSessionId: string;
  question: string;
  appSource?: string;
  draftIdentity?: object;
  attachments: Attachment[];
  attachmentNCounter?: { current: number };
  busyEnterMode?: "steer" | "queue";
  /** The tile marks Stop immediately, before the host publishes the new queue state. */
  answerStopping?: boolean;
  /** Present only on the chat bound to a terminal pane. */
  terminalInput?: TerminalBehaviorSettings["commandInput"] | undefined;
  registerQueueTestSeam?: boolean;
  setQuestion: React.Dispatch<React.SetStateAction<string>>;
  setAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>;
  restoreAppDraft?: (text: string, appSource: string) => void;
  onAsk: (text: string, intent?: UserKeyboardIntentSnapshot, options?: ComposerSendOptions) => void | Promise<void>;
  guide?: {
    inject(text: string, intent?: UserKeyboardIntentSnapshot, appSource?: string): Promise<{ ok: boolean; error?: string }>;
  };
  onAbort: () => void | Promise<void>;
  onQueueInterrupt?: (state: "requested" | "refused") => void;
  interceptSubmit?: (text: string) => boolean;
  /** True when `interceptSubmit` takes the current draft (the caller's own routing predicate), so it never reaches the queue. */
  draftInterceptedOnSubmit?: boolean;
  chatSubmitBlocked?: boolean;
  isSubmitLocked?: () => boolean;
  isDepartureLocked?: () => boolean;
}

/** A mid-turn draft over the queue row limit: the live figure, and why the queue actions are disabled. */
export interface QueueDraftOverLimit {
  count: string;
  reason: string;
}

/** Queued, steered and guided input is text. An image or a resource is sent beside the text, so its draft stays in the composer. */
function fitsInText(attachments: readonly Attachment[]): boolean {
  return attachments.every(({ kind }) => kind === "paste" || kind === "file");
}

const typedOf = (composer: React.RefObject<ComposerHandle | null>): { typedAddresses?: string[] } => {
  const typedAddresses = composer.current?.typedAddresses?.() ?? [];
  return typedAddresses.length === 0 ? {} : { typedAddresses };
};

/** The view mirrors the host; only user actions invoke commands. */
export function useConversationInput({
  command, subscribe, composerRef, currentSessionId, question, appSource, draftIdentity, attachments, attachmentNCounter, busyEnterMode = "steer", answerStopping = false, terminalInput,
  setQuestion, setAttachments, restoreAppDraft, onAsk, guide, onAbort, onQueueInterrupt, interceptSubmit, draftInterceptedOnSubmit = false, chatSubmitBlocked,
  isSubmitLocked, isDepartureLocked, registerQueueTestSeam,
}: ConversationInputParams) {
  const { t, locale } = useTranslation();
  const [snapshot, setState] = useState<ConversationInputState>();
  const state = snapshot?.sessionId === currentSessionId ? snapshot : undefined;
  const terminalCommand = terminalInput && state?.running ? state.terminalCommand : undefined;
  const [override, setOverride] = useState<{ command: string; mode: TerminalBehaviorSettings["commandInput"] }>();
  const terminalMode = terminalCommand && terminalInput
    ? (override?.command === terminalCommand ? override.mode : terminalInput)
    : undefined;
  const toggleTerminalInput = useCallback(() => {
    if (!terminalCommand || !terminalInput) return;
    setOverride(current => {
      const mode = current?.command === terminalCommand ? current.mode : terminalInput;
      return { command: terminalCommand, mode: mode === "queue" ? "immediate" : "queue" };
    });
  }, [terminalCommand, terminalInput]);
  const stateRef = useRef<ConversationInputState>(undefined);
  const acceptedQueueRevision = useRef(0);
  const renderedQueueRevision = useRef(0);
  const attachmentRef = useRef<{ sessionId: string }>(null);
  const draftRef = useRef({ currentSessionId, draftIdentity, appSource, attachments, question });
  const [notice, setNotice] = useState<string | { draft: typeof draftRef.current; error?: string; mode?: "steer" } | { fullAtRows: number }>();
  const previousDraft = draftRef.current;
  if (previousDraft.currentSessionId !== currentSessionId || previousDraft.draftIdentity !== draftIdentity
    || previousDraft.appSource !== appSource || previousDraft.attachments !== attachments || previousDraft.question !== question) {
    draftRef.current = { currentSessionId, draftIdentity, appSource, attachments, question };
  }
  const submittedDrafts = useRef(new WeakSet<typeof draftRef.current>());
  const refusedDrafts = useSyncExternalStore(subscribeToRefusedDrafts, () => getRefusedDrafts(currentSessionId));
  const canRestoreDraft = !question && attachments.length === 0 && Boolean(currentSessionId);

  const restoreRefusedDraft = useCallback((id: number) => {
    if (isSubmitLocked?.()) return;
    const current = draftRef.current;
    if (!current.currentSessionId || current.question || current.attachments.length) return;
    const draft = takeRefusedDraft(current.currentSessionId, id, restoreAppDraft !== undefined);
    if (!draft) return;
    // The receiving composer acquires its own path holds in this commit.
    flushSync(() => {
      if (draft.appSource === undefined) setQuestion(draft.question);
      else restoreAppDraft?.(draft.question, draft.appSource);
      if (attachmentNCounter) {
        for (const attachment of draft.attachments) {
          attachmentNCounter.current = Math.max(attachmentNCounter.current, attachment.n);
        }
      }
      setAttachments(draft.attachments);
    });
    draft.releaseAttachments();
    composerRef.current?.focus();
  }, [attachmentNCounter, composerRef, isSubmitLocked, restoreAppDraft, setAttachments, setQuestion]);

  // Reset the shortcut's target before input can reach the newly committed composer.
  useLayoutEffect(() => {
    const attachment = { sessionId: currentSessionId };
    attachmentRef.current = attachment;
    stateRef.current = undefined;
    acceptedQueueRevision.current = 0;
    renderedQueueRevision.current = 0;
    setState(undefined);
    setNotice(undefined);
    const apply = (next: ConversationInputState) => {
      if (attachmentRef.current !== attachment || next.sessionId !== attachment.sessionId
        || (stateRef.current && next.revision <= stateRef.current.revision)) return;
      stateRef.current = next;
      setState(next);
    };
    const unsubscribe = subscribe?.(apply);
    void command?.({ kind: "snapshot" }).then(reply => { if (reply.ok) apply(reply); }, () => undefined);
    return () => {
      attachmentRef.current = null;
      unsubscribe?.();
    };
  }, [currentSessionId, command, subscribe]);

  useLayoutEffect(() => { renderedQueueRevision.current = state?.revision ?? 0; }, [state]);

  // A row left, so the queue has room again: the full notice no longer holds.
  const rowCount = state?.snapshot.rows.length ?? 0;
  useEffect(() => {
    setNotice(current => typeof current === "object" && "fullAtRows" in current && rowCount < current.fullAtRows ? undefined : current);
  }, [rowCount]);

  const mutate = useCallback(async (mutation: ConversationInputMutation, intent?: UserKeyboardIntentSnapshot, onRefusal?: (error: string) => boolean) => {
    if (mutation.kind !== "clear" && isSubmitLocked?.()) return false;
    const generation = stateRef.current?.snapshot.generation;
    const attachment = attachmentRef.current;
    const refuse = (error: string) => {
      if (!onRefusal?.(error) && attachmentRef.current === attachment) setNotice(error === "queue-full" ? { fullAtRows: stateRef.current?.snapshot.rows.length ?? 0 } : queueRefusalMessage(error));
      return false;
    };
    if (!generation || !command) return refuse("session-changed");
    setNotice(undefined);
    try {
      const reply = await command({ ...mutation, generation }, intent);
      const sameAttachment = attachmentRef.current === attachment;
      // Admission belongs to the submitted text even if its composer has moved on.
      if (!sameAttachment && mutation.kind !== "add") return false;
      if (!reply.ok) return refuse(reply.error);
      if (!sameAttachment || reply.sessionId !== attachment?.sessionId) return true;
      if (mutation.kind === "add") {
        acceptedQueueRevision.current = Math.max(acceptedQueueRevision.current, reply.revision);
      }
      if (reply.revision > (stateRef.current?.revision ?? 0)) {
        stateRef.current = reply;
        setState(reply);
      }
      return true;
    } catch {
      return refuse("send-failed");
    }
  }, [command, isSubmitLocked]);

  // The dev test seam submits through the same guarded command as the composer.
  useEffect(() => {
    const w = window as unknown as {
      ave?: { env?: { isDev?: boolean; isE2E?: boolean } };
      __ave_message_queue_store__?: { add(text: string): Promise<boolean> };
    };
    if (!registerQueueTestSeam || !w.ave?.env?.isDev || !w.ave?.env?.isE2E) return;
    const surface = { add: (text: string) => mutate({ kind: "add", mode: "queue", text }) };
    w.__ave_message_queue_store__ = surface;
    return () => {
      if (w.__ave_message_queue_store__ === surface) delete w.__ave_message_queue_store__;
    };
  }, [registerQueueTestSeam, mutate]);

  const rows = useMemo(() => displayRows(state), [state]);
  const store = useMemo<MessageQueueView>(() => ({
    getItems: () => rows,
    subscribe: subscribeToSnapshot,
    update: (id, text, onStale) => mutate({ kind: "edit", id, text }, captureComposerKeyboardIntent(), handleStaleRow(onStale)),
    remove: (id, onStale) => { void mutate({ kind: "remove", id }, undefined, handleStaleRow(onStale)); },
    move: async (id, direction) => {
      await mutate({ kind: "move", id, direction });
      return displayRows(stateRef.current);
    },
    toggleSelect: id => { void mutate({ kind: "select", id, selected: !rows.find(row => row.id === id)?.selected }); },
  }), [mutate, rows]);
  const queueIsFull = useCallback(() => {
    const now = Date.now();
    return (stateRef.current?.snapshot.rows.filter(row =>
      row.expiresAt === undefined || row.expiresAt > now || row.delivery.state === "reserved" || row.delivery.state === "handed-off"
    ).length ?? 0) >= CONVERSATION_INPUT_MAX_ROWS;
  }, []);
  const streaming = state?.running === true;
  const stopping = streaming && (answerStopping || state.stopping === true);
  const isStopping = useCallback(() => stateRef.current?.running === true
    && (answerStopping || stateRef.current.stopping === true), [answerStopping]);
  const held = state?.held === true;
  const hasUnsentQueueInput = useCallback(() => {
    const sessionId = draftRef.current.currentSessionId;
    return Boolean(stateRef.current?.snapshot.rows.length)
      || hasPendingQueueDraft(sessionId)
      || acceptedQueueRevision.current > renderedQueueRevision.current
      || getRefusedDrafts(sessionId).length > 0;
  }, []);
  // Mid-turn, the draft goes through the queue, whose rows hold at most CONVERSATION_INPUT_MAX_CHARS. Measure it the way
  // enqueue does, live, so the limit shows (and the queue actions disable) before a send is refused, not after. A draft
  // that interceptSubmit takes is routed before enqueue (as handleComposerSend and submitOtherMode do), so no limit applies.
  const queueBound = streaming && !(appSource === undefined && interceptSubmit !== undefined && draftInterceptedOnSubmit);
  const queueDraftLength = useMemo(
    () => queueBound ? composeOutgoingText(question, attachments).length : 0,
    [queueBound, question, attachments],
  );
  const queueDraftOverLimit = useMemo((): QueueDraftOverLimit | undefined => {
    if (queueDraftLength <= CONVERSATION_INPUT_MAX_CHARS) return undefined;
    const vars = {
      count: new Intl.NumberFormat(locale).format(queueDraftLength),
      max: new Intl.NumberFormat(locale).format(CONVERSATION_INPUT_MAX_CHARS),
    };
    // `count` is the live figure shown beside the notice; `reason` is the tooltip and description of the disabled actions.
    return { count: t("messageQueuePanel.draftCount", vars), reason: t("messageQueuePanel.tooLongCount", vars) };
  }, [queueDraftLength, locale, t]);
  const isSubmitBlocked = useCallback(() => isSubmitLocked?.() || chatSubmitBlocked || stateRef.current?.held === true, [chatSubmitBlocked, isSubmitLocked]);

  const clearSubmittedDraft = useCallback((submitted: typeof draftRef.current, clearAttachments = false) => {
    if (draftRef.current !== submitted) return;
    setQuestion(value => value === submitted.question ? "" : value);
    if (clearAttachments) setAttachments(value => value === submitted.attachments ? [] : value);
  }, [setQuestion, setAttachments]);

  /** Adds what was typed in the composer to the proof of its send. An app's draft has neither. */
  const withTyped = useCallback(<T extends UserKeyboardIntentSnapshot | undefined>(intent: T): T =>
    intent && { ...intent, ...typedOf(composerRef) }, [composerRef]);

  const sendDraft = useCallback((draft: typeof draftRef.current, intent?: UserKeyboardIntentSnapshot, options?: ComposerSendOptions) => {
    submittedDrafts.current.add(draft);
    const typed = withTyped(intent);
    void (async () => {
      try {
        await onAsk(draft.question, typed, draft.appSource === undefined
          ? { ...options, canReplaceDraft: () => {
            const current = draftRef.current;
            return current === draft || (current.currentSessionId === draft.currentSessionId
              && !current.question && !current.attachments.length && !current.appSource);
          } }
          : options);
      } finally {
        submittedDrafts.current.delete(draft);
      }
    })();
  }, [onAsk, withTyped]);

  const enqueue = useCallback((mode: "steer" | "queue", intent?: UserKeyboardIntentSnapshot) => {
    const draft = draftRef.current;
    if (isSubmitBlocked() || !draft.question.trim() || submittedDrafts.current.has(draft)) return;
    if (commandRefusedFromAfar(draft.question)) return;
    const afterStop = isStopping();
    if (afterStop && (draft.appSource !== undefined || draft.attachments.length || draft.question.trimStart().startsWith("/"))) {
      setNotice({ draft, error: fitsInText(draft.attachments) ? "queue-blocked" : "attachment-while-running" });
      return;
    }
    if (!fitsInText(draft.attachments)) {
      setNotice({ draft, error: "attachment-while-running" });
      return;
    }
    const text = composeOutgoingText(draft.question, draft.attachments);
    if (text.length > CONVERSATION_INPUT_MAX_CHARS) {
      setNotice({ draft });
      return;
    }
    if (queueIsFull()) {
      setNotice({ fullAtRows: stateRef.current?.snapshot.rows.length ?? 0 });
      return;
    }
    if (!command || !stateRef.current) {
      setNotice(queueRefusalMessage("session-changed"));
      return;
    }
    submittedDrafts.current.add(draft);
    const terminalDelivery = terminalCommand && terminalMode ? { command: terminalCommand, mode: terminalMode } : undefined;
    const keyboard = draft.appSource === undefined ? intent ?? captureComposerKeyboardIntent() : undefined;
    const source = draft.appSource === undefined ? typedOf(composerRef) : { appSource: draft.appSource };
    // Only this new gesture may follow Stop. Never include selected rows or
    // steer into the answer that's still being saved.
    const mutation: ConversationInputMutation = afterStop
      ? { kind: "interrupt", afterStop: true, ids: [], draft: { text, ...source } }
      : { kind: "add", ...(terminalDelivery && { terminalDelivery }), mode, text, ...source };
    if (mode === "queue" && !afterStop) {
      const settle = trackQueueDraft(draft.currentSessionId, {
        question: draft.question, appSource: draft.appSource, attachments: draft.attachments,
        releaseAttachments: retainDraftAttachments(draft.attachments),
      });
      let refusal: string | undefined;
      const admission = mutate(mutation, keyboard, error => { refusal = error; return true; });
      // Commit the clear before the next native input can read the old textarea value or draft identity.
      flushSync(() => clearSubmittedDraft(draft, true));
      void admission.then(accepted => settle(accepted, refusal));
      return;
    }
    void mutate(mutation, keyboard).then(accepted => {
      if (accepted) clearSubmittedDraft(draft, true);
      else submittedDrafts.current.delete(draft);
    });
  }, [isSubmitBlocked, isStopping, command, mutate, clearSubmittedDraft, queueIsFull, terminalCommand, terminalMode, composerRef]);

  const submitOtherMode = useCallback(() => {
    if (isSubmitLocked?.()) return;
    const draft = draftRef.current;
    if (submittedDrafts.current.has(draft)) return;
    if (draft.appSource === undefined && interceptSubmit?.(draft.question)) {
      submittedDrafts.current.add(draft);
      clearSubmittedDraft(draft);
    } else enqueue(busyEnterMode === "steer" ? "queue" : "steer");
  }, [isSubmitLocked, enqueue, busyEnterMode, interceptSubmit, clearSubmittedDraft]);

  const handleComposerSend = useCallback((intent: UserKeyboardIntentSnapshot) => {
    if (isSubmitLocked?.()) return;
    const draft = draftRef.current;
    if (submittedDrafts.current.has(draft) || (!draft.question.trim() && draft.attachments.length === 0)) return;
    if (draft.appSource === undefined && interceptSubmit?.(draft.question)) {
      submittedDrafts.current.add(draft);
      clearSubmittedDraft(draft);
      return;
    }
    if (isSubmitBlocked()) return;
    if (stateRef.current?.running) {
      enqueue(busyEnterMode, intent);
    } else if (draft.appSource === undefined) {
      sendDraft(draft, intent);
    } else {
      sendDraft(draft, undefined, { appSource: draft.appSource });
    }
  }, [isSubmitLocked, interceptSubmit, isSubmitBlocked, enqueue, busyEnterMode, sendDraft, clearSubmittedDraft]);

  /** A suggestion card's sentence: the ordinary send, without the composer's draft or attachments. Call it from the click. */
  const sendSuggestion = useCallback(async (text: string): Promise<boolean> => {
    const intent = captureComposerKeyboardIntent();
    if (isSubmitBlocked() || isStopping()) {
      setNotice(queueRefusalMessage("queue-blocked"));
      return false;
    }
    setNotice(undefined);
    if (stateRef.current?.running) return mutate({ kind: "add", mode: busyEnterMode, text });
    let accept: (sent: boolean) => void = () => undefined;
    const outcome = new Promise<boolean>(resolve => { accept = resolve; });
    // The send itself lasts as long as its turn; the outcome is known once the host takes or refuses it.
    void (async () => {
      try {
        await onAsk(text, intent, { preserveComposer: true, onAccepted: () => accept(true), onRefused: () => accept(false) });
      } finally {
        accept(false);
      }
    })();
    return outcome;
  }, [isSubmitBlocked, isStopping, mutate, busyEnterMode, onAsk]);

  const interrupt = useCallback((ids: string[], includeDraft = false) => {
    if (isSubmitLocked?.()) return;
    const draft = draftRef.current;
    const running = stateRef.current?.running === true;
    if (includeDraft && submittedDrafts.current.has(draft)) return;
    if (includeDraft && draft.appSource === undefined
      && !stateRef.current?.snapshot.rows.some(row => ids.includes(row.id) && row.appSource !== undefined) && interceptSubmit?.(draft.question.trim())) {
      submittedDrafts.current.add(draft);
      clearSubmittedDraft(draft);
      return;
    }
    if (isSubmitBlocked()) return;
    if (isStopping()) {
      if (includeDraft && ids.length === 0) enqueue("queue");
      else setNotice(queueRefusalMessage("queue-blocked"));
      return;
    }
    if (includeDraft && ids.length > 0 && draft.attachments.length > 0) {
      setNotice(t("messageQueuePanel.sendAttachmentSeparately"));
      return;
    }
    const text = includeDraft ? draft.question.trim() : "";
    if (ids.length === 0 && (!running || !text || text.startsWith("/") || draft.attachments.length > 0)) {
      if (includeDraft && (text || draft.attachments.length)) sendDraft(draft,
        captureComposerKeyboardIntent(), { injectHint: "interrupt", ...(draft.appSource === undefined ? {} : { appSource: draft.appSource }) });
      return;
    }
    if (text && text.length > CONVERSATION_INPUT_MAX_CHARS) {
      setNotice({ draft });
      return;
    }
    if (text && queueIsFull()) {
      setNotice({ fullAtRows: stateRef.current?.snapshot.rows.length ?? 0 });
      return;
    }
    if (text) submittedDrafts.current.add(draft);
    if (running) onQueueInterrupt?.("requested");
    void mutate({
      kind: "interrupt",
      ids,
      ...(text ? { draft: { text, ...(draft.appSource === undefined ? typedOf(composerRef) : { appSource: draft.appSource }) } } : {}),
    }, captureComposerKeyboardIntent()).then(accepted => {
      if (!accepted && running) onQueueInterrupt?.("refused");
      if (accepted && text) clearSubmittedDraft(draft);
      if (!accepted && text) submittedDrafts.current.delete(draft);
    });
  }, [isSubmitLocked, interceptSubmit, clearSubmittedDraft, isSubmitBlocked, isStopping, enqueue, sendDraft, mutate, onQueueInterrupt, queueIsFull, composerRef, t]);

  const selectedRowIds = useCallback(() => stateRef.current?.snapshot.rows.filter(row => row.selected
    && (row.delivery.state === "pending" || row.delivery.state === "paused")).map(row => row.id) ?? [], []);

  const handleQueueShortcut = useCallback((event: KeyboardEvent): boolean => {
    if (event.isComposing || blockingSurfaceCovers(event.target)) return false;
    if (terminalCommand && matchesShortcut("composer.toggleTerminalInput", event)) {
      event.preventDefault();
      if (!event.repeat) toggleTerminalInput();
      return true;
    }
    if (matchesShortcut("composer.sendNow", event)) {
      event.preventDefault();
      interrupt(selectedRowIds(), true);
      return true;
    }
    if (!matchesShortcut("composer.stop", event) || isSubmitLocked?.()) return false;
    const selected = selectedRowIds();
    if (!selected.length) return false;
    event.preventDefault();
    for (const id of selected) void mutate({ kind: "select", id, selected: false });
    return true;
  }, [interrupt, isSubmitLocked, mutate, selectedRowIds, terminalCommand, toggleTerminalInput]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (composerRef.current?.textarea() !== event.target) return;
      if (handleQueueShortcut(event) || blockingSurfaceCovers(event.target)) return;
      if (stateRef.current?.running && matchesShortcut("composer.stop", event)) {
        event.preventDefault();
        if (!isSubmitBlocked() || (isDepartureLocked?.() && stateRef.current?.held !== true)) void onAbort();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [composerRef, isSubmitBlocked, isDepartureLocked, handleQueueShortcut, onAbort]);

  // While a turn runs, the command menu's key guides it with the draft. Taken before the app's own listener, which would open the menu
  // as well and, by re-rendering, replace a later listener before it runs.
  useEffect(() => {
    if (!guide) return;
    const handleGuideKey = (event: KeyboardEvent) => {
      if (event.isComposing || !stateRef.current?.running || !matchesShortcut("composer.guide", event)) return;
      if (composerRef.current?.textarea() !== event.target || blockingSurfaceCovers(event.target)) return;
      const draft = draftRef.current;
      if (!draft.question.trim() || isSubmitBlocked()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (submittedDrafts.current.has(draft)) return;
      if (isStopping()) {
        setNotice({ draft, error: "queue-blocked" });
        return;
      }
      if (!fitsInText(draft.attachments)) {
        setNotice({ draft, error: "attachment-while-running" });
        return;
      }
      const input = composeOutgoingText(draft.question.trim(), draft.attachments);
      submittedDrafts.current.add(draft);
      setNotice(undefined);
      const attachment = attachmentRef.current;
      void guide.inject(input, draft.appSource === undefined ? withTyped(captureComposerKeyboardIntent()) : undefined, draft.appSource)
        .then(result => {
          if (result.ok) clearSubmittedDraft(draft);
          else {
            submittedDrafts.current.delete(draft);
            if (attachmentRef.current !== attachment) return;
            if (result.error === "too-long") {
              if (draftRef.current === draft) setNotice({ draft, mode: "steer" });
            } else setNotice(queueRefusalMessage(result.error, "steer"));
          }
        }, () => {
          submittedDrafts.current.delete(draft);
          if (attachmentRef.current === attachment) setNotice(queueRefusalMessage(undefined, "steer"));
        });
    };
    window.addEventListener("keydown", handleGuideKey, true);
    return () => window.removeEventListener("keydown", handleGuideKey, true);
  }, [composerRef, guide, isSubmitBlocked, isStopping, clearSubmittedDraft, withTyped]);

  return {
    store,
    hasUnsentQueueInput,
    streaming,
    stopping,
    held,
    // Over the limit, the live-region notice is the fixed refusal, so it is announced once on crossing, not per keystroke;
    // the changing figure is `queueDraftOverLimit.count`, drawn outside the live region.
    notice: queueDraftOverLimit ? queueRefusalMessage("too-long") : (typeof notice === "object"
      ? "fullAtRows" in notice ? queueRefusalMessage("queue-full")
        : (notice.draft === draftRef.current ? queueRefusalMessage(notice.error ?? "too-long", notice.mode) : undefined)
      : notice),
    /** The mid-turn draft is over the row limit: the live count and the disabled actions' reason; else undefined. */
    queueDraftOverLimit,
    refusedDrafts,
    canRestoreDraft,
    restoreRefusedDraft,
    paused: state?.snapshot.paused === true && (!state.afterStopId || rows.some(row => !row.afterStop)),
    handleComposerSend,
    sendSuggestion,
    terminalMode,
    toggleTerminalInput,
    sendOtherMode: submitOtherMode,
    sendNow: (row: MessageQueueItem) => interrupt([row.id]),
    handleQueueShortcut,
    clear: () => { void mutate({ kind: "clear" }); },
    resume: () => { void mutate({ kind: "resume" }); },
  };
}
