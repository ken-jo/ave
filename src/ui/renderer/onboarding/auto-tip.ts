import { useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import type { AutomaticScenarioId, AutoTipRefusal } from "../../../shared/tour-contract.js";

export type AutoTipClaimOutcome = { token: string } | AutoTipRefusal | "failed";

export interface AutoTipControls {
  claim: (scenarioId: AutomaticScenarioId) => Promise<AutoTipClaimOutcome>;
  ackShown: (token: string) => void;
  release: (token: string) => void;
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
    reservation: null as { scenarioId: Scenario; token: string } | null,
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
        if (typeof result === "object") state.reservation = { scenarioId, token: result.token };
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
      controlsRef.current.release(reservation.token);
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

/** Wait for a frame with visible content, then acknowledge after the browser has had a chance to paint it. */
export function useFirstVisibleFrame(
  opening: number | null,
  content: RefObject<HTMLElement | null>,
  onPresented: () => void,
): void {
  const onPresentedRef = useRef(onPresented);
  onPresentedRef.current = onPresented;
  useEffect(() => {
    if (opening === null) return;
    let frame: number;
    const waitForVisibleFrame = () => {
      const node = content.current;
      if (!node?.isConnected) return;
      if (node.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) {
        frame = requestAnimationFrame(waitForVisibleFrame);
        return;
      }
      frame = requestAnimationFrame(() => {
        if (node === content.current && node.isConnected && document.visibilityState === "visible") {
          onPresentedRef.current();
        }
      });
    };
    frame = requestAnimationFrame(waitForVisibleFrame);
    return () => cancelAnimationFrame(frame);
  }, [content, opening]);
}
