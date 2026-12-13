import { useCallback, useEffect, useRef, useState } from "react";
import type { getApi } from "../api-client.js";
import { useTranslation } from "../../../i18n/react.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../shared/first-boot-tour.js";
import type { GuideMilestoneId, TourState, TourStateResult } from "../../../shared/tour-contract.js";
import { getOnboardingBlockerCount, registerPendingSurface, subscribeOnboardingUnblocked } from "../../../components/ui/modal-presence.js";

type Api = ReturnType<typeof getApi>;

export type WelcomeOutcome = "complete" | "dismiss";

/**
 * One Welcome start this window received. `automatic` is the first-run start the host decided on; `replay` is the user asking
 * for it again here, with the control they used, which gets focus back when Welcome closes.
 */
export interface WelcomeRequest {
  seq: number;
  kind: "automatic" | "replay";
  invoker: HTMLElement | null;
  /**
   * Releases this start's own pending-surface token in the onboarding registry, taken when the start was accepted so nothing
   * queued behind onboarding (proposals) slips in before Welcome takes the request. Welcome releases it once it has taken the
   * request and holds its own entry; the controller releases it when a newer start replaces this one before that, and when
   * the window's onboarding unmounts. Idempotent.
   */
  releaseHold: () => void;
}

export interface UseOnboardingTourControllerResult {
  /** Probes and stores the currently active provider-key state. */
  checkApiKey: () => Promise<boolean>;
  /** Null only while the initial key probe is in progress. */
  effectiveHasApiKey: boolean | null;
  /** The host's onboarding state, null until the first successful read or write. */
  tourState: TourState | null;
  /** The latest Welcome start this window received, null before the first. */
  welcomeRequest: WelcomeRequest | null;
  /**
   * What this window's startup did about Welcome: `pending` until the boot read returns, then whether the host's decision
   * had it request the automatic start. Drawn on the app shell so a check can tell a start that was never asked for from
   * one that has not arrived yet.
   */
  startupWelcome: "pending" | "requested" | "not-requested";
  markWelcomeSeen: () => void;
  /** Persists the Welcome outcome; false when the host could not save it, so the caller keeps Welcome recoverable. */
  settleWelcome: (outcome: WelcomeOutcome) => Promise<boolean>;
  /** Welcome closed without a saved outcome after a failed save; it yields to proposals all the same. */
  closeWelcomeForNow: () => void;
  replayWelcome: () => void;
  completeMilestone: (id: GuideMilestoneId) => void;
  setGuideHidden: (hidden: boolean) => Promise<boolean>;
}

/**
 * Owns the host onboarding state in this window. The host's decision says whether Welcome starts on its own and whether
 * extension proposals are released at boot; this window adds the Welcome outcome, the Getting Started milestones and guide
 * visibility, and requests proposals once per launch, when they are released and nothing else has the screen. An unread
 * state starts nothing and releases nothing.
 */
export function useOnboardingTourController(
  api: Api,
): UseOnboardingTourControllerResult {
  const { locale } = useTranslation();
  const [hasApiKey, setHasApiKey] = useState<boolean | null>(null);
  const [canRequestProposals, setCanRequestProposals] = useState(false);
  const [tourState, setTourState] = useState<TourState | null>(null);
  const [welcomeRequest, setWelcomeRequest] = useState<WelcomeRequest | null>(null);
  const [startupWelcome, setStartupWelcome] = useState<UseOnboardingTourControllerResult["startupWelcome"]>("pending");
  // Set while this window's own replay is on its way to the host; undefined means the next start is the automatic one.
  const pendingReplayRef = useRef<HTMLElement | null | undefined>(undefined);
  const proposalsRequestedRef = useRef(false);
  // A mutation answers with the newest state; a boot read that lands after it must not roll it back.
  const mutatedRef = useRef(false);
  const tourStateRef = useRef(tourState);
  tourStateRef.current = tourState;
  const milestonesInFlightRef = useRef(new Set<GuideMilestoneId>());
  // Until the boot read returns, milestone events are held rather than written; an unread state writes nothing.
  const bootKnownRef = useRef(false);
  const heldMilestonesRef = useRef(new Set<GuideMilestoneId>());
  const flushHeldMilestonesRef = useRef<() => void>(() => undefined);

  const applyResult = useCallback((result: TourStateResult): boolean => {
    if (!result.ok) return false;
    mutatedRef.current = true;
    setTourState(result.state);
    return true;
  }, []);

  const checkApiKey = useCallback(async () => {
    const hasKey = await api.hasApiKey();
    setHasApiKey(hasKey);
    return hasKey;
  }, [api]);

  useEffect(() => {
    void checkApiKey().catch(() => undefined);
  }, [checkApiKey]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await api.tour.getState();
        if (cancelled || !result.ok) return;
        if (!mutatedRef.current) {
          setTourState(result.state);
          tourStateRef.current = result.state;
        }
        bootKnownRef.current = true;
        flushHeldMilestonesRef.current();
        if (result.decision.releaseProposals) setCanRequestProposals(true);
        setStartupWelcome(result.decision.autoWelcome ? "requested" : "not-requested");
        if (result.decision.autoWelcome) await api.tour.start(FIRST_BOOT_SCENARIO_ID);
      } catch {
        // Welcome can always be opened later from Getting Started.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api]);

  // The latest start, whose token is the only one that can still be outstanding: each start releases the one before it.
  const latestRequestRef = useRef<WelcomeRequest | null>(null);
  useEffect(() => () => latestRequestRef.current?.releaseHold(), []);

  useEffect(() => api.tour.onStart(({ scenarioId }) => {
    if (scenarioId !== FIRST_BOOT_SCENARIO_ID) return;
    // Taken in the same task the start is accepted in: a proposal check that runs before Welcome renders already sees it.
    const releaseHold = registerPendingSurface("welcome-pending");
    const replayInvoker = pendingReplayRef.current;
    pendingReplayRef.current = undefined;
    const previous = latestRequestRef.current;
    const request: WelcomeRequest = {
      seq: (previous?.seq ?? 0) + 1,
      kind: replayInvoker === undefined ? "automatic" : "replay",
      invoker: replayInvoker ?? null,
      releaseHold,
    };
    latestRequestRef.current = request;
    // A start Welcome has not taken yet is superseded by this one, token and all.
    previous?.releaseHold();
    setWelcomeRequest(request);
  }), [api]);

  const markWelcomeSeen = useCallback(() => {
    void api.tour.markSeen(FIRST_BOOT_SCENARIO_ID).then(applyResult).then((saved) => {
      if (!saved) console.warn("[ave] could not record that Welcome was shown");
    }, (error: unknown) => console.warn("[ave] could not record that Welcome was shown:", error));
  }, [api, applyResult]);

  const settleWelcome = useCallback(async (outcome: WelcomeOutcome) => {
    let saved = false;
    try {
      const result = outcome === "complete"
        ? await api.tour.markComplete(FIRST_BOOT_SCENARIO_ID)
        : await api.tour.dismiss(FIRST_BOOT_SCENARIO_ID);
      saved = applyResult(result);
    } catch {
      // A rejected invoke is the same failure as a write the host refused.
    }
    if (saved) setCanRequestProposals(true);
    return saved;
  }, [api, applyResult]);

  const closeWelcomeForNow = useCallback(() => setCanRequestProposals(true), []);

  const replayWelcome = useCallback(() => {
    const active = document.activeElement;
    pendingReplayRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    void api.tour.start(FIRST_BOOT_SCENARIO_ID).then((started) => {
      if (!started.ok) pendingReplayRef.current = undefined;
    }, (error: unknown) => {
      pendingReplayRef.current = undefined;
      console.warn("[ave] could not open Welcome:", error);
    });
  }, [api]);

  const completeMilestone = useCallback((id: GuideMilestoneId) => {
    if (!bootKnownRef.current) {
      heldMilestonesRef.current.add(id);
      return;
    }
    const inFlight = milestonesInFlightRef.current;
    if (tourStateRef.current?.guideMilestones[id] || inFlight.has(id)) return;
    inFlight.add(id);
    void api.tour.completeMilestone(id).then(applyResult, () => false).then((saved) => {
      inFlight.delete(id);
      // The next real event retries an unsaved milestone.
      if (!saved) console.warn(`[ave] could not save Getting Started milestone ${id}`);
    });
  }, [api, applyResult]);

  flushHeldMilestonesRef.current = () => {
    const held = [...heldMilestonesRef.current];
    heldMilestonesRef.current.clear();
    for (const id of held) completeMilestone(id);
  };

  const setGuideHidden = useCallback(async (hidden: boolean) => {
    try {
      return applyResult(await api.tour.setGuideHidden(hidden));
    } catch {
      return false;
    }
  }, [api, applyResult]);

  useEffect(() => {
    if (!canRequestProposals || proposalsRequestedRef.current) return;
    // One clearance check (the onboarding blocker registry) decides both this request and each proposal's delivery.
    const requestWhenClear = () => {
      if (getOnboardingBlockerCount() !== 0) return;
      proposalsRequestedRef.current = true;
      stopObserving();
      // Onboarding proposals are optional guidance; a failed request leaves the workspace as it is and the next launch asks again.
      void api.onboarding.listPending(locale).catch(() => undefined);
    };
    const stopObserving = subscribeOnboardingUnblocked(requestWhenClear);
    requestWhenClear();
    return stopObserving;
  }, [api, canRequestProposals, locale]);

  return {
    checkApiKey,
    effectiveHasApiKey: hasApiKey,
    tourState,
    welcomeRequest,
    startupWelcome,
    markWelcomeSeen,
    settleWelcome,
    closeWelcomeForNow,
    replayWelcome,
    completeMilestone,
    setGuideHidden,
  };
}
