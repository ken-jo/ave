import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { flushSync } from "react-dom";
import type { getApi } from "../api-client.js";
import type { RoutineFiredPayload } from "../../../shared/routines-types.js";
import type { AlertCardClosedReason } from "../../../shared/alerts-types.js";
import {
  proposalMessage,
  routeToSuggestionsSession,
  type OverlayContextValue,
  type OverlayItem,
} from "../context/OverlayContext.js";
import {
  tileHoldingSession,
  type ChatGroupSessionRegistry,
} from "../components/chat-group-session-registry.js";
import type { TranslateFn } from "../../../i18n/translate.js";
import { errorMessage } from "../../../shared/error-message.js";
import { reasonText } from "./use-work-board-run.js";
import { isSuggestionsSession } from "../../../shared/suggestions-session.js";
import { parseSettingsPath, type SettingsPath } from "../../../shared/settings-tabs.js";
import { parseStagedEnvelopePayload } from "../../../shared/staged-origins.js";
import type { OnboardingProposalDisposition } from "../../../main/onboarding-proposal-store.js";
import { getOnboardingBlockerCount, subscribeOnboardingUnblocked } from "../../../components/ui/modal-presence.js";

type Api = ReturnType<typeof getApi>;

export interface UseRoutineOverlayResult {
  /** Populated by OverlayContextProvider DURING its render so the routine/overlay IPC subscriptions here can call addFire()
   * from outside the React tree. App threads this straight into OverlayContextProvider. */
  addFireRef: MutableRefObject<OverlayContextValue["addFire"] | null>;
  /** The same for dismiss(), so main can withdraw a card it staged. */
  dismissRef: MutableRefObject<OverlayContextValue["dismiss"] | null>;
  /** In-flight LLM routine sessions; OverlayContextProvider derives running flags. */
  runningRoutines: Set<string>;
  handlePluginPrimaryAction: (overlayItemId: string, chatGroupId: string) => Promise<void>;
  /** Run an insertion card's prompt as the first turn of a new conversation instead. */
  handleContinueInNewConversation: (overlayItemId: string, chatGroupId: string) => Promise<void>;
  /** The user closed an alert card without accepting it; main closes its identity. */
  handleAlertDismiss: (overlayItemId: string) => void;
  handleRoutineAcknowledge: (routineId: string, firedAt: string) => void;
  handleProposalAnswer: (
    overlayItemId: string,
    disposition: OnboardingProposalDisposition,
    chatGroupId: string,
  ) => Promise<void>;
}

/** Resolve primary actions through the card-owning tile registry at action time rather than a subscription-time
 * conversation callback. */
export function useRoutineOverlay({
  api,
  t,
  locale,
  registry,
  onNavigateToSettings,
  onSuggestionStaged,
  getFocusedChatGroupId,
}: {
  api: Api;
  t: TranslateFn;
  /** The locale an accepted proposal's follow-up list is resolved in. */
  locale: string;
  registry: ChatGroupSessionRegistry;
  /** Move the settings view onto a destination. A proposal's `settings` action names a tab and optionally a section within
   * it, and the window owns navigation, so it supplies the move. */
  onNavigateToSettings: (path: SettingsPath) => void;
  /** A card addressed to the dedicated Suggestions conversation arrived. Main made that conversation exist (or moved it up)
   * before sending, so the window re-reads its list: the row has to be listed for the card to mark it. */
  onSuggestionStaged: () => void;
  getFocusedChatGroupId?: () => string;
}): UseRoutineOverlayResult {
  // runningRoutines tracks in-flight LLM sessions.
  const [runningRoutines, setRunningRoutines] = useState<Set<string>>(new Set());

  // addFire ref is populated by OverlayContextProvider during render so the IPC subscription below can call it without
  // prop-drilling
  const addFireRef = useRef<OverlayContextValue["addFire"] | null>(null);
  const dismissRef = useRef<OverlayContextValue["dismiss"] | null>(null);
  const focusedGroupReaderRef = useRef(getFocusedChatGroupId);
  focusedGroupReaderRef.current = getFocusedChatGroupId;
  const onSuggestionStagedRef = useRef(onSuggestionStaged);
  useEffect(() => {
    onSuggestionStagedRef.current = onSuggestionStaged;
  }, [onSuggestionStaged]);

  /** The one way a card enters the queue: routed first, so a card the user did not ask for is addressed to the Suggestions
   * conversation and never to the focused one. Returns the card as queued. */
  const stage = useCallback((incoming: OverlayItem): OverlayItem => {
    const item = routeToSuggestionsSession(incoming);
    addFireRef.current?.(item);
    if (isSuggestionsSession(item.originSessionId)) onSuggestionStagedRef.current();
    return item;
  }, []);

  const pushRoutineResult = useCallback((evt: RoutineFiredPayload) => {
    stage({
      id: `${evt.id}-${evt.firedAt}`,
      source: { kind: "routine", routineId: evt.id, firedAt: evt.firedAt },
      title: evt.title,
      summary: evt.summary,
      running: false,
      createdAt: evt.firedAt,
      routineSessionId: evt.routineSessionId,
    });
  }, [stage]);

  // Single subscription for routine IPC events. runningStarted pushes a
  // running OverlayItem immediately (running:true); fired replaces it with the
  // completed item (running:false + summary). runningRoutines Set is kept in
  // sync for OverlayContextProvider to derive running flags on queue items.
  useEffect(() => {
    const unsubStarted = api.onRoutineRunningStarted((payload) => {
      const { routineId, firedAt, title } = payload;
      setRunningRoutines((prev) => new Set([...prev, routineId]));
      stage({
        id: `${routineId}-running`,
        source: { kind: "routine", routineId, firedAt },
        title,
        summary: "",
        running: true,
        createdAt: firedAt,
      });
    });

    const unsubFinished = api.onRoutineRunningFinished((routineId) => {
      setRunningRoutines((prev) => {
        const next = new Set(prev);
        next.delete(routineId);
        return next;
      });
    });

    // Replace failed running overlays with error summaries through the stale-replacement path.
    const unsubFailed = api.onRoutineFailed((evt) => {
      setRunningRoutines((prev) => {
        const next = new Set(prev);
        next.delete(evt.routineId);
        return next;
      });
      const failedAt = new Date().toISOString();
      stage({
        id: `${evt.routineId}-running`,
        source: { kind: "routine", routineId: evt.routineId, firedAt: failedAt },
        title: t("app.routineFailedTitle"),
        summary: t("app.routineFailedSummary", { error: reasonText(evt.error) ?? evt.error }),
        running: false,
        createdAt: failedAt,
      });
    });

    void (async () => {
      try {
        const pending = await api.listPendingRoutineResults();
        for (const result of pending) pushRoutineResult(result);
      } catch (err) {
        console.warn("[ave] listPendingRoutineResults failed:", errorMessage(err));
      }
    })();

    // Fired payload uses explicit allowlist fields only (no ...routine spread)
    const unsubFired = api.onRoutineFired(pushRoutineResult);

    return () => { unsubStarted(); unsubFinished(); unsubFailed(); unsubFired(); };
  }, [api, pushRoutineResult, stage, t]);

  // Overlay items ref tracks all items pushed via onOverlayShow so handlePluginPrimaryAction can look up pendingPrompt by id
  // without needing to reach into OverlayContext (App.tsx is the parent of OverlayContextProvider).
  const overlayItemsRef = useRef<Map<string, OverlayItem>>(new Map());
  /** Ids changed while the initial alert snapshot is pending. */
  const alertSnapshotChangesRef = useRef<Set<string> | null>(null);

  // Overlay IPC subscriptions: main pushes plugin OverlayItems via OVERLAY_V1.show.
  useEffect(() => {
    if (typeof api.onOverlayShow !== "function") return;
    const deferredProposals = new Map<string, OverlayItem>();
    const stageCard = (incoming: OverlayItem) => {
      const item = stage(incoming);
      overlayItemsRef.current.set(item.id, item);
    };
    const stageDeferredProposals = () => {
      if (getOnboardingBlockerCount() !== 0) return;
      for (const item of deferredProposals.values()) stageCard(item);
      deferredProposals.clear();
    };
    const show = (incoming: OverlayItem): void => {
      if (incoming.source.kind === "app" && incoming.composerDraft === true) {
        const groupId = focusedGroupReaderRef.current?.();
        const tile = groupId ? registry.read(groupId) : undefined;
        const envelope = incoming.pendingPrompt && parseStagedEnvelopePayload(incoming.pendingPrompt);
        if (!tile || !envelope || envelope.kind.inputOrigin !== "app-emitted") {
          console.warn("[ave] app draft has no valid composer target");
          return;
        }
        // Also while its conversation is still loading: the composer keeps what is there for the one that arrives.
        tile.stageAppMessage(envelope.body, envelope.source);
        return;
      }
      // The lookup handlePluginPrimaryAction reads by id; the queue takes the same (routed) object, so the confirm resolves the
      // same conversation the card is drawn in.
      if (incoming.source.kind === "proposal") {
        deferredProposals.set(incoming.id, incoming);
        stageDeferredProposals();
      } else {
        stageCard(incoming);
      }
    };
    const changedDuringPull = new Set<string>();
    const stopObserving = subscribeOnboardingUnblocked(stageDeferredProposals);
    alertSnapshotChangesRef.current = changedDuringPull;
    const finishPull = () => {
      if (alertSnapshotChangesRef.current === changedDuringPull) alertSnapshotChangesRef.current = null;
    };
    const unsubShow = api.onOverlayShow((item) => {
      alertSnapshotChangesRef.current?.add(item.id);
      show(item);
    });
    // Alert cards staged before this window was listening — at boot, or before a reload. Subscribe to both changes first. A
    // snapshot response can arrive after a newer push or user action, so those ids take precedence.
    let pulled = true;
    const unsubDismiss = typeof api.onOverlayDismiss === "function"
      ? api.onOverlayDismiss((id) => {
          // Main withdrew the card: it leaves the queue as well as the lookup, so no one can confirm a card whose prompt main no
          // longer stands by.
          alertSnapshotChangesRef.current?.add(id);
          deferredProposals.delete(id);
          overlayItemsRef.current.delete(id);
          dismissRef.current?.(id);
        })
      : () => {};
    if (api.alerts) {
      void api.alerts.listOpen().then((cards) => {
        if (pulled) for (const card of cards) {
          if (!changedDuringPull.has(card.id)) show(card);
        }
      }).catch((err) => {
        console.warn("[ave] alerts listOpen failed:", errorMessage(err));
      }).finally(finishPull);
    } else {
      finishPull();
    }
    return () => { pulled = false; finishPull(); unsubShow(); unsubDismiss(); stopObserving(); };
  }, [api, stage, registry]);

  // User confirmation gates staged plugin and app prompts; preserve envelope provenance and retain the item lookup after
  // queue dismissal.
  const reportAlertClosed = useCallback(
    (alertId: string, reason: AlertCardClosedReason) => {
      void api.alerts?.cardClosed(alertId, reason).catch((err) => {
        console.warn("[ave] alerts cardClosed failed:", errorMessage(err));
      });
    },
    [api],
  );

  /** Resolve insertion by origin conversation at click time; a closed tile must not redirect its staged prompt into another
   * conversation. */
  const resolveInsertion = useCallback((overlayItemId: string, chatGroupId: string) => {
    const item = overlayItemsRef.current.get(overlayItemId);
    if (!item) return null;
    const { source, pendingPrompt } = item;
    // Only the INSERTION sources reach here. A routine has its own primary
    // action, and a proposal answers rather than inserts — see
    // `handleProposalAnswer`. An alert is a plugin's insertion card rendered
    // by the host: same staged origin, same confirm.
    if (source.kind !== "plugin" && source.kind !== "app" && source.kind !== "alert") return null;
    if (!pendingPrompt) return null;
    const targetGroupId = item.originSessionId === undefined
      ? chatGroupId
      : tileHoldingSession(registry.readTiles(), item.originSessionId)?.chatGroupId;
    const tile = targetGroupId === undefined ? undefined : registry.read(targetGroupId);
    if (!tile) {
      console.warn("[ave] overlay confirm dropped: origin conversation is no longer open");
      return null;
    }
    return { item, source, pendingPrompt, tile };
  }, [registry]);

  /** Start `tile`'s turn with the staged prompt; the card is then spent. */
  const runInsertion = useCallback((
    overlayItemId: string,
    { source, pendingPrompt, tile }: NonNullable<ReturnType<typeof resolveInsertion>>,
  ) => {
    alertSnapshotChangesRef.current?.add(overlayItemId);
    overlayItemsRef.current.delete(overlayItemId);

    // Start THAT tile's turn (user-in-the-loop confirm → auto-process). Both modes skip the user-bubble append: the transcript
    // shows the staged prompt as an imported_trigger card once the host accepts the turn (architecture §9 plugin provenance
    // contract; same rule for apps), so a refused send leaves no card behind.
    void tile.ask(
      pendingPrompt,
      source.kind === "app" ? "app-message" : "trigger-import",
    );
    if (source.kind === "alert") reportAlertClosed(source.alertId, "accepted");
  }, [reportAlertClosed]);

  const handlePluginPrimaryAction = useCallback(
    async (overlayItemId: string, chatGroupId: string) => {
      const target = resolveInsertion(overlayItemId, chatGroupId);
      if (target) runInsertion(overlayItemId, target);
    },
    [resolveInsertion, runInsertion],
  );

  // The card's other answer: run the suggestion in a FRESH conversation rather
  // than the one the card belongs to. The tile that showed the card starts it,
  // and the staged prompt is its first turn, with the same provenance. When no
  // new conversation starts (that tile is mid-turn, or main refused), nothing
  // ran, so the card goes back in the queue.
  const handleContinueInNewConversation = useCallback(
    async (overlayItemId: string, chatGroupId: string) => {
      const target = resolveInsertion(overlayItemId, chatGroupId);
      if (!target) return;
      const { item, source, pendingPrompt, tile } = target;
      const restoreCard = () => {
        if (overlayItemsRef.current.get(overlayItemId) === item) addFireRef.current?.(item);
      };
      const started = await tile.startNewChat(undefined, {
        insertion: {
          prompt: pendingPrompt,
          mode: source.kind === "app" ? "app-message" : "trigger-import",
          onAccepted: () => {
            alertSnapshotChangesRef.current?.add(overlayItemId);
            overlayItemsRef.current.delete(overlayItemId);
            if (source.kind === "alert") reportAlertClosed(source.alertId, "accepted");
          },
          onRefused: restoreCard,
        },
      });
      if (!started) restoreCard();
    },
    [resolveInsertion, reportAlertClosed],
  );

  // The user closed an alert card without accepting it. Main keeps the identity closed for the card's lifetime, so a
  // re-raise does not bring it back.
  const handleAlertDismiss = useCallback(
    (overlayItemId: string) => {
      const item = overlayItemsRef.current.get(overlayItemId);
      alertSnapshotChangesRef.current?.add(overlayItemId);
      overlayItemsRef.current.delete(overlayItemId);
      if (item?.source.kind === "alert") reportAlertClosed(item.source.alertId, "dismissed");
    },
    [reportAlertClosed],
  );

  const handleRoutineAcknowledge = useCallback(
    (routineId: string, firedAt: string) => {
      void api.acknowledgeRoutineResult(routineId, firedAt).catch((err) => {
        console.warn("[ave] acknowledgeRoutineResult failed:", errorMessage(err));
      });
    },
    [api],
  );

  // Accepting sends the sentence the card shows, or navigates settings. A sentence that was not sent leaves its card
  // unanswered; every other answer is recorded.
  const proposalSendsRef = useRef(new Map<string, Promise<boolean>>());
  const handleProposalAnswer = useCallback(
    async (
      overlayItemId: string,
      disposition: OnboardingProposalDisposition,
      chatGroupId: string,
    ) => {
      const sending = proposalSendsRef.current.get(overlayItemId);
      if (sending && (disposition === "accepted" || await sending)) return;
      const item = overlayItemsRef.current.get(overlayItemId);
      if (!item || item.source.kind !== "proposal") return;
      const { pluginId, proposalId, action } = item.source;

      if (disposition === "accepted") {
        const message = proposalMessage(action);
        if (message !== undefined) {
          // The pane whose region showed the card — the focused one, where the user is — the same rule an insertion card inserts by.
          const tile = registry.read(chatGroupId);
          if (!tile) {
            console.warn("[ave] onboarding proposal not sent: its conversation is no longer open");
            return;
          }
          const send = tile.sendSuggestion(message).catch((err: unknown) => {
            console.warn("[ave] onboarding proposal send failed:", errorMessage(err));
            return false;
          });
          proposalSendsRef.current.set(overlayItemId, send);
          const sent = await send;
          proposalSendsRef.current.delete(overlayItemId);
          if (!sent) return;
          dismissRef.current?.(overlayItemId);
        } else if (action.kind === "settings") {
          // Fail-closed rather than landing on the default tab: manifest
          // validation already rejected a path this build cannot reach, so a
          // null here means the declared destination is gone, and sending the
          // user somewhere else would answer their "yes" with the wrong page.
          const path = parseSettingsPath(action.path);
          // Commit the Settings pane before answering, since main can push the next card during the invoke.
          if (path) flushSync(() => onNavigateToSettings(path));
        }
      }
      overlayItemsRef.current.delete(overlayItemId);

      try {
        await api.onboarding.answer(`${pluginId}:${proposalId}`, disposition, locale);
      } catch (err) {
        console.warn("[ave] onboarding proposal answer failed:", errorMessage(err));
      }
    },
    [api, locale, onNavigateToSettings, registry],
  );

  return {
    addFireRef,
    dismissRef,
    runningRoutines,
    handlePluginPrimaryAction,
    handleContinueInNewConversation,
    handleAlertDismiss,
    handleRoutineAcknowledge,
    handleProposalAnswer,
  };
}
