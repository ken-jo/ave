import { useCallback, useEffect, useRef, useState } from "react";
import type { getApi } from "../api-client.js";
import { useTranslation } from "../../../i18n/react.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../shared/first-boot-tour.js";
import {
  releaseScenarioId,
  type AutomaticScenarioId,
  type GuideMilestoneId,
  type ReleaseScenarioId,
  type TourState,
  type TourStateResult,
} from "../../../shared/tour-contract.js";
import type { AutoTipClaimOutcome, AutoTipControls } from "../onboarding/auto-tip.js";
import { getOnboardingBlockerCount, registerPendingSurface, subscribeOnboardingUnblocked } from "../../../components/ui/modal-presence.js";
import {
  isSurfaceGuideId,
  scenarioSettled,
  type GuideRecord,
  type GuideReplayRequest,
  type SurfaceGuideId,
} from "../onboarding/surface-guides.js";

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
  /** The boot read and any automatic start it requested have settled. */
  welcomeStartupSettled: boolean;
  /** Sequence of the most recent Welcome request evaluated by the presentation gate. */
  welcomeGateEvaluatedSeq: number | null;
  recordWelcomeGateEvaluation: (seq: number) => void;
  /** Counts calls made by this renderer, including a start that the host refuses. */
  welcomeStartCount: number;
  markWelcomeSeen: () => void;
  /** Persists the Welcome outcome; false when the host could not save it, so the caller keeps Welcome recoverable. */
  settleWelcome: (outcome: WelcomeOutcome) => Promise<boolean>;
  /** Welcome closed without a saved outcome after a failed save; it yields to proposals all the same. */
  closeWelcomeForNow: () => void;
  replayWelcome: () => void;
  completeMilestone: (id: GuideMilestoneId) => void;
  setGuideHidden: (hidden: boolean) => Promise<boolean>;
  /** Welcome has settled this launch or was never due: automatic guides may open. */
  educationReady: boolean;
  /** The current explicit replay, pending or visible. */
  guideRequest: GuideReplayRequest | null;
  replayGuide: (lesson: SurfaceGuideId, invoker?: HTMLElement) => void;
  autoTip: AutoTipControls;
  closeEducationReplay: (seq: number) => void;
  recordGuide: (scenarioId: SurfaceGuideId, outcome: GuideRecord) => void;
  setTipsEnabled: (enabled: boolean) => Promise<boolean>;
  /** This version's notes, also available with tips turned off. */
  whatsNew: ReleaseScenarioId | null;
  releaseNotice: ReleaseScenarioId | null;
  markReleaseSeen: (scenarioId: ReleaseScenarioId) => void;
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
  const [welcomeStartupSettled, setWelcomeStartupSettled] = useState(false);
  const [welcomeGateEvaluatedSeq, recordWelcomeGateEvaluation] = useState<number | null>(null);
  const [welcomeStartCount, setWelcomeStartCount] = useState(0);
  const [educationReplay, setEducationReplay] = useState<GuideReplayRequest | null>(null);
  const educationReplaySeq = useRef(0);
  const [releaseLaunch, setReleaseLaunch] = useState<"returning" | "first-run" | "other" | null>(null);
  const [seenReleases, setSeenReleases] = useState<ReadonlySet<ReleaseScenarioId>>(() => new Set());
  const firstRunReleaseRecorded = useRef(false);
  const [autoTipRevision, setAutoTipRevision] = useState(0);
  const tipsEnabledRef = useRef<boolean | undefined>(undefined);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  // The control that asked for the guide now on its way to the host.
  const pendingGuideInvokerRef = useRef<HTMLElement | null>(null);
  // Set while this window's own replay is on its way to the host.
  const pendingReplayRef = useRef<HTMLElement | null | undefined>(undefined);
  const pendingWelcomeClaimRef = useRef<string | null>(null);
  const presentingWelcomeClaimRef = useRef<string | null>(null);
  const proposalsRequestedRef = useRef(false);
  // A mutation answers with the newest state; a boot read that lands after it must not roll it back.
  const mutatedRef = useRef(false);
  const tourStateRef = useRef(tourState);
  const milestonesInFlightRef = useRef(new Set<GuideMilestoneId>());
  // Until the boot read returns, milestone events are held rather than written; an unread state writes nothing.
  const bootKnownRef = useRef(false);
  const heldMilestonesRef = useRef(new Set<GuideMilestoneId>());
  const flushHeldMilestonesRef = useRef<() => void>(() => undefined);

  const withCurrentTips = useCallback((state: TourState): TourState => {
    const enabled = tipsEnabledRef.current;
    return enabled === undefined || enabled === state.tipsEnabled ? state : { ...state, tipsEnabled: enabled };
  }, []);

  useEffect(() => {
    const advance = () => setAutoTipRevision((revision) => revision + 1);
    const stopAvailability = api.tour.onAutoTipAvailable(advance);
    // Keep saved release acknowledgements across stale state reads and replies from other mutations.
    const stopReleaseSeen = api.tour.onReleaseSeen((id) => {
      setSeenReleases((seen) => seen.has(id) ? seen : new Set(seen).add(id));
    });
    const stopPreference = api.tour.onTipsEnabledChanged((enabled) => {
      tipsEnabledRef.current = enabled;
      setTourState((state) => state && withCurrentTips(state));
      advance();
    });
    return () => {
      stopAvailability();
      stopPreference();
      stopReleaseSeen();
    };
  }, [api, withCurrentTips]);

  const applyResult = useCallback((result: TourStateResult): boolean => {
    if (!result.ok) return false;
    mutatedRef.current = true;
    const state = withCurrentTips(result.state);
    tourStateRef.current = state;
    setTourState(state);
    return true;
  }, [withCurrentTips]);

  const checkApiKey = useCallback(async () => {
    const hasKey = await api.hasApiKey();
    setHasApiKey(hasKey);
    return hasKey;
  }, [api]);

  useEffect(() => {
    void checkApiKey().catch(() => undefined);
  }, [checkApiKey]);

  const startWelcome = useCallback(() => {
    setWelcomeStartCount((count) => count + 1);
    return api.tour.start(FIRST_BOOT_SCENARIO_ID);
  }, [api]);

  // One automatic tip per launch: a granted one holds it, and the first one shown spends it.
  const autoTipHeld = useRef<string | null>(null);
  const autoTipSpent = useRef(false);
  const release = useCallback((token: string) => {
    if (autoTipHeld.current === token) autoTipHeld.current = null;
    void api.tour.release(token).catch(() => undefined);
  }, [api]);

  const ackShown = useCallback((token: string) => {
    autoTipSpent.current = true;
    void api.tour.ackShown(token).then(applyResult, () => false).then((saved) => {
      if (!saved) console.warn("[ave] could not record the automatic tip as seen");
    });
  }, [api, applyResult]);

  const latestRequestRef = useRef<WelcomeRequest | null>(null);
  useEffect(() => {
    let cancelled = false;
    let autoWelcome = false;
    let openedWelcome = false;
    void (async () => {
      try {
        const result = await api.tour.getState();
        if (cancelled || !result.ok) return;
        if (!mutatedRef.current) {
          const state = withCurrentTips(result.state);
          setTourState(state);
          tourStateRef.current = state;
        }
        bootKnownRef.current = true;
        flushHeldMilestonesRef.current();
        setReleaseLaunch(result.decision.returning ? "returning" : result.decision.autoWelcome ? "first-run" : "other");
        if (result.decision.releaseProposals) setCanRequestProposals(true);
        autoWelcome = result.decision.autoWelcome;
        if (!autoWelcome) return;
        const claim = await api.tour.claimAutoTip(FIRST_BOOT_SCENARIO_ID);
        if (!claim.ok || !claim.granted) return;
        if (cancelled || pendingReplayRef.current !== undefined || latestRequestRef.current) {
          release(claim.token);
          return;
        }
        pendingWelcomeClaimRef.current = claim.token;
        autoTipHeld.current = claim.token;
        try {
          openedWelcome = (await startWelcome()).ok;
        } finally {
          if (!openedWelcome && pendingWelcomeClaimRef.current === claim.token) {
            pendingWelcomeClaimRef.current = null;
            release(claim.token);
          }
        }
      } catch {
        // Welcome can always be opened later from Getting Started.
      } finally {
        if (!cancelled) {
          if (autoWelcome && !openedWelcome) setCanRequestProposals(true);
          setWelcomeStartupSettled(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, release, startWelcome, withCurrentTips]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const info = await api.getAppInfo();
        if (alive) setAppVersion(info.version);
      } catch {
        // Without a version there are no release notes to show; nothing else waits on it.
        if (alive) setAppVersion(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [api]);

  // The latest start, whose token is the only one that can still be outstanding: each start releases the one before it.
  useEffect(() => () => {
    latestRequestRef.current?.releaseHold();
    for (const token of [pendingWelcomeClaimRef.current, presentingWelcomeClaimRef.current]) {
      if (token) release(token);
    }
    pendingWelcomeClaimRef.current = null;
    presentingWelcomeClaimRef.current = null;
  }, [release]);

  useEffect(() => api.tour.onStart(({ scenarioId }) => {
    if (isSurfaceGuideId(scenarioId)) {
      const invoker = pendingGuideInvokerRef.current;
      pendingGuideInvokerRef.current = null;
      const seq = ++educationReplaySeq.current;
      setEducationReplay({ seq, lesson: scenarioId, invoker });
      return;
    }
    if (scenarioId !== FIRST_BOOT_SCENARIO_ID) return;
    // Taken in the same task the start is accepted in: a proposal check that runs before Welcome renders already sees it.
    const releaseHold = registerPendingSurface("welcome-pending");
    const claim = pendingWelcomeClaimRef.current;
    pendingWelcomeClaimRef.current = null;
    const replayInvoker = claim ? undefined : pendingReplayRef.current;
    if (!claim) pendingReplayRef.current = undefined;
    if (presentingWelcomeClaimRef.current) release(presentingWelcomeClaimRef.current);
    presentingWelcomeClaimRef.current = claim;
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
  }), [api, release]);

  const markWelcomeSeen = useCallback(() => {
    const claim = presentingWelcomeClaimRef.current;
    if (claim) {
      presentingWelcomeClaimRef.current = null;
      ackShown(claim);
      return;
    }
    void api.tour.markSeen(FIRST_BOOT_SCENARIO_ID).then(applyResult).then((saved) => {
      if (!saved) console.warn("[ave] could not record that Welcome was shown");
    }, (error: unknown) => console.warn("[ave] could not record that Welcome was shown:", error));
  }, [ackShown, api, applyResult]);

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
    void startWelcome().then((started) => {
      if (!started.ok) pendingReplayRef.current = undefined;
    }, (error: unknown) => {
      pendingReplayRef.current = undefined;
      console.warn("[ave] could not open Welcome:", error);
    });
  }, [startWelcome]);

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

  const replayGuide = useCallback((scenarioId: SurfaceGuideId, invoker?: HTMLElement) => {
    const active = invoker ?? document.activeElement;
    pendingGuideInvokerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    void api.tour.start(scenarioId).then((started) => {
      if (!started.ok) console.warn(`[ave] could not open ${scenarioId}`);
    }, (error: unknown) => console.warn(`[ave] could not open ${scenarioId}:`, error));
  }, [api]);

  const closeEducationReplay = useCallback((seq: number) => {
    setEducationReplay((current) => current?.seq === seq ? null : current);
  }, []);

  const claimAutoTip = useCallback(async (scenarioId: AutomaticScenarioId): Promise<AutoTipClaimOutcome> => {
    try {
      const result = await api.tour.claimAutoTip(scenarioId);
      if (!result.ok) return "failed";
      if (result.granted) autoTipHeld.current = result.token;
      else if (result.reason === "budget-spent") autoTipSpent.current = true;
      return result.granted ? { token: result.token } : result.reason;
    } catch {
      return "failed";
    }
  }, [api]);

  const expectsGrant = useCallback((scenarioId: AutomaticScenarioId) =>
    tourState?.tipsEnabled === true && !autoTipSpent.current && autoTipHeld.current === null
      && !scenarioSettled(tourState, scenarioId), [tourState]);

  const recordGuide = useCallback((scenarioId: SurfaceGuideId, outcome: GuideRecord) => {
    const write = outcome === "seen" ? api.tour.markSeen : outcome === "complete" ? api.tour.markComplete : api.tour.dismiss;
    void write(scenarioId).then(applyResult, () => false).then((saved) => {
      // An unsaved "seen" can show it once more on a later launch; nothing else depends on it.
      if (!saved) console.warn(`[ave] could not record ${scenarioId} as ${outcome}`);
    });
  }, [api, applyResult]);

  const markReleaseSeen = useCallback((id: ReleaseScenarioId) => {
    void api.tour.markSeen(id).then(applyResult, () => false).then((saved) => {
      if (!saved) console.warn(`[ave] could not record ${id} as seen`);
    });
  }, [api, applyResult]);

  const whatsNew = appVersion ? releaseScenarioId(appVersion) : null;
  const releaseUnseen = whatsNew !== null && tourState !== null && !seenReleases.has(whatsNew)
    && !scenarioSettled(tourState, whatsNew);
  useEffect(() => {
    if (releaseLaunch !== "first-run" || !whatsNew || !releaseUnseen || firstRunReleaseRecorded.current) return;
    firstRunReleaseRecorded.current = true;
    markReleaseSeen(whatsNew);
  }, [releaseLaunch, whatsNew, releaseUnseen, markReleaseSeen]);

  const setTipsEnabled = useCallback(async (enabled: boolean) => {
    try {
      return applyResult(await api.tour.setTipsEnabled(enabled));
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
    welcomeStartupSettled,
    welcomeGateEvaluatedSeq,
    recordWelcomeGateEvaluation,
    welcomeStartCount,
    markWelcomeSeen,
    settleWelcome,
    closeWelcomeForNow,
    replayWelcome,
    completeMilestone,
    setGuideHidden,
    // Welcome settled (or was never due) is the same moment proposals are released.
    educationReady: canRequestProposals,
    guideRequest: educationReplay,
    replayGuide,
    autoTip: { claim: claimAutoTip, ackShown, release, expectsGrant, revision: autoTipRevision },
    closeEducationReplay,
    recordGuide,
    setTipsEnabled,
    whatsNew,
    releaseNotice: releaseLaunch === "returning" && tourState?.tipsEnabled && releaseUnseen ? whatsNew : null,
    markReleaseSeen,
  };
}
