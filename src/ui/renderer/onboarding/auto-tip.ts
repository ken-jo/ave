import { useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import type { AutomaticScenarioId, AutoTipRefusal } from "../../../shared/tour-contract.js";

export type AutoTipClaimOutcome = { token: string } | AutoTipRefusal | "failed";

export interface AutoTipControls {
  claim: (scenarioId: AutomaticScenarioId) => Promise<AutoTipClaimOutcome>;
  ackShown: (token: string) => void;
  release: (token: string) => void;
  /** Whether a claim will be granted as far as this window knows. A host that opens on this answer does so in its first
   * paint, and keeps what it opened when the claim is refused after all. */
  expectsGrant?: (scenarioId: AutomaticScenarioId) => boolean;
  /** Advances when a reservation is released or the tips preference changes. */
  revision: number;
}

/** Each candidate host keeps its provisional token until it paints or withdraws the candidate. */
export function useAutoTip<Scenario extends AutomaticScenarioId>(controls: AutoTipControls, schedule: () => void) {
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  const lifecycleRef = useRef<AbortController | null>(null);
  const state = useRef({
    attempt: null as AbortController | null,
    spent: false,
    waitForRevision: -1,
    settled: new Set<Scenario>(),
    reservation: null as { scenarioId: Scenario; token: string; release: AutoTipControls["release"] } | null,
  }).current;

  const tip = useMemo(() => ({
    reservation: () => state.reservation?.scenarioId,
    request(scenarioId: Scenario) {
      const lifecycle = lifecycleRef.current;
      const { claim, revision, release } = controlsRef.current;
      if (!lifecycle || state.attempt || state.spent || state.settled.has(scenarioId)
        || state.waitForRevision === revision || state.reservation) return false;
      const attempt = new AbortController();
      state.attempt = attempt;
      void claim(scenarioId).catch(() => "failed" as const).then((result) => {
        if (lifecycle.signal.aborted) {
          if (typeof result === "object") release(result.token);
          return;
        }
        state.attempt = null;
        if (attempt.signal.aborted) {
          if (typeof result === "object") release(result.token);
          schedule();
          return;
        }
        if (typeof result === "object") state.reservation = { scenarioId, token: result.token, release };
        else if (result === "already-seen") state.settled.add(scenarioId);
        else if (result === "budget-reserved" || result === "tips-disabled") state.waitForRevision = revision;
        else state.spent = true;
        schedule();
      });
      return true;
    },
    abandon() {
      state.attempt?.abort();
      const reservation = state.reservation;
      if (!reservation) return;
      state.reservation = null;
      reservation.release(reservation.token);
    },
    markSeen(scenarioId: Scenario) {
      state.settled.add(scenarioId);
    },
    acknowledge() {
      const reservation = state.reservation;
      if (!reservation) return;
      state.reservation = null;
      state.spent = true;
      controlsRef.current.ackShown(reservation.token);
    },
    spent: () => state.spent,
  }), [schedule, state]);

  useLayoutEffect(() => {
    const lifecycle = new AbortController();
    lifecycleRef.current = lifecycle;
    return () => {
      lifecycle.abort();
      lifecycleRef.current = null;
      tip.abandon();
      state.attempt = null;
    };
  }, [state, tip]);
  return tip;
}

/** Acknowledge at the first rendering opportunity with visible content. */
export function useFirstVisibleFrame(
  opening: number | null,
  content: RefObject<HTMLElement | null>,
  onPresented: () => void,
): void {
  const onPresentedRef = useRef(onPresented);
  onPresentedRef.current = onPresented;
  useLayoutEffect(() => {
    if (opening === null) return;
    let frame: number;
    const waitForVisibleFrame = () => {
      const node = content.current;
      if (!node?.isConnected) return;
      if (document.visibilityState !== "visible"
        || node.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) {
        frame = requestAnimationFrame(waitForVisibleFrame);
        return;
      }
      onPresentedRef.current();
    };
    frame = requestAnimationFrame(waitForVisibleFrame);
    return () => cancelAnimationFrame(frame);
  }, [content, opening]);
}
