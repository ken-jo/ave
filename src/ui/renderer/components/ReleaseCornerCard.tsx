/**
 * What's new: a small card in the window's corner that tells a returning user what changed in the release they just
 * updated to.
 *
 * It opens on its own at most once per release, for a user who used Ave before this launch, once Welcome has settled,
 * when tips are on, the window is shown and focused, nothing in the onboarding blocker registry is open, the user is not
 * typing, and the host grants this launch's one automatic opportunity, which it shares with the surface guides. It never
 * takes focus and is recorded seen when first drawn. A first run takes the release as seen without showing it. A card the
 * user asks for (Getting Started) skips all of that, records nothing, and gives focus back when it closes.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { X } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { Button } from "../../../components/ui/button.js";
import { getOnboardingBlockerCount, subscribeOnboardingBlockers } from "../../../components/ui/modal-presence.js";
import { releaseScenarioId, type ReleaseScenarioId, type TourState } from "../../../shared/tour-contract.js";
import { createEditingTracker, windowAttended, type EditingTracker } from "../onboarding/guide-attention.js";
import { RELEASE_NOTES, type ReleaseLaunch, type ReleaseReplayRequest } from "../onboarding/release-notes.js";
import { scenarioSettled, type AutoTipClaimOutcome, type GuideRecord } from "../onboarding/surface-guides.js";

export interface ReleaseCornerCardProps {
  /** The running app's version; undefined while it is read, null when it could not be. */
  version: string | null | undefined;
  /** How this launch relates to the card, null until the host's onboarding decision has been read. */
  launch: ReleaseLaunch | null;
  /** Null until the host state has been read. */
  tourState: TourState | null;
  /** Welcome has settled this launch, or was never due. */
  autoReady: boolean;
  replay: ReleaseReplayRequest | null;
  claim: (scenarioId: ReleaseScenarioId) => Promise<AutoTipClaimOutcome>;
  record: (scenarioId: ReleaseScenarioId, outcome: GuideRecord) => void;
  /** This launch's automatic card has been decided: shown, refused, or not due. Called once. */
  onAutoResolved: () => void;
}

interface OpenCard {
  seq: number;
  scenarioId: ReleaseScenarioId;
  forced: boolean;
  invoker: HTMLElement | null;
}

export function ReleaseCornerCard(props: ReleaseCornerCardProps) {
  const { t } = useTranslation();
  const propsRef = useRef(props);
  propsRef.current = props;
  const [view, setView] = useState<OpenCard | null>(null);
  const [held, setHeld] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const activeRef = useRef<OpenCard | null>(null);
  const seqRef = useRef(0);
  const resolvedRef = useRef(false);
  const claimingRef = useRef(false);
  const trackerRef = useRef<EditingTracker | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const queuedRef = useRef(false);
  const evaluateRef = useRef<() => void>(() => undefined);
  const titleId = useId();

  const schedule = useCallback(() => {
    if (queuedRef.current) return;
    queuedRef.current = true;
    queueMicrotask(() => {
      queuedRef.current = false;
      evaluateRef.current();
    });
  }, []);

  const show = useCallback((next: OpenCard | null) => {
    activeRef.current = next;
    setView(next);
  }, []);

  const resolve = useCallback(() => {
    if (resolvedRef.current) return;
    resolvedRef.current = true;
    propsRef.current.onAutoResolved();
  }, []);

  const close = useCallback((outcome: GuideRecord | null) => {
    const active = activeRef.current;
    if (!active) return;
    if (!active.forced && outcome) propsRef.current.record(active.scenarioId, outcome);
    // Focus goes back only to the control that asked for the card, and only if it still has nowhere better to be.
    const focused = document.activeElement;
    const focusWasHere = focused === null || focused === document.body || cardRef.current?.contains(focused) === true;
    show(null);
    setHeld(false);
    if (active.forced && active.invoker?.isConnected && focusWasHere) active.invoker.focus();
  }, [show]);

  const evaluate = useCallback(() => {
    const { version, launch, tourState, autoReady } = propsRef.current;
    const blocked = getOnboardingBlockerCount() > 0;
    const hidden = document.visibilityState !== "visible";
    const active = activeRef.current;

    if (active) {
      if (active.forced) return;
      if (tourState && !tourState.tipsEnabled) {
        close(null);
        return;
      }
      // A modal, an approval or a hidden window holds the card; it comes back after.
      setHeld(blocked || hidden);
      return;
    }

    if (resolvedRef.current || claimingRef.current) return;
    if (version === undefined || launch === null || tourState === null) return;
    const scenarioId = version === null ? null : releaseScenarioId(version);
    if (scenarioId === null) {
      resolve();
      return;
    }
    if (launch === "first-run") {
      // Someone who starts on this release has nothing to catch up on, now or on a later launch.
      if (!scenarioSettled(tourState, scenarioId)) propsRef.current.record(scenarioId, "seen");
      resolve();
      return;
    }
    if (launch !== "returning" || !tourState.tipsEnabled || scenarioSettled(tourState, scenarioId)) {
      resolve();
      return;
    }
    if (!autoReady || blocked || !windowAttended() || trackerRef.current?.editing(Date.now())) return;
    claimingRef.current = true;
    void propsRef.current.claim(scenarioId).then((outcome) => outcome, () => "failed" as const).then((outcome) => {
      claimingRef.current = false;
      resolve();
      if (outcome !== "granted" || activeRef.current) return;
      seqRef.current += 1;
      show({ seq: seqRef.current, scenarioId, forced: false, invoker: null });
      schedule();
    });
  }, [close, resolve, schedule, show]);
  evaluateRef.current = evaluate;

  // Everything that can change the answer asks again: the blocker registry, the window's visibility and focus, and the end
  // of a burst of typing.
  useEffect(() => {
    const tracker = createEditingTracker(window);
    trackerRef.current = tracker;
    const stops = [subscribeOnboardingBlockers(schedule), tracker.subscribeQuiet(schedule)];
    document.addEventListener("visibilitychange", schedule);
    window.addEventListener("focus", schedule);
    schedule();
    return () => {
      for (const stop of stops) stop();
      document.removeEventListener("visibilitychange", schedule);
      window.removeEventListener("focus", schedule);
      tracker.dispose();
      trackerRef.current = null;
    };
  }, [schedule]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: evaluate reads them through a ref; a change to any can change its answer.
  useEffect(schedule, [props.version, props.launch, props.tourState, props.autoReady, schedule]);

  // A card the user asked for replaces an automatic one and opens at once.
  const replaySeq = props.replay?.seq;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the request is read through a ref; each new request has a new seq.
  useEffect(() => {
    const request = propsRef.current.replay;
    if (!request) return;
    seqRef.current += 1;
    setHeld(false);
    show({ seq: seqRef.current, scenarioId: request.scenarioId, forced: true, invoker: request.invoker });
  }, [replaySeq, show]);

  // Seen when it is first drawn, once per opening. A requested card records nothing.
  const recordedSeqRef = useRef(0);
  const shownNow = view !== null && !held;
  useEffect(() => {
    if (!shownNow || !view) return;
    setAnnouncement(t("releaseNotes.title", { version: RELEASE_NOTES[view.scenarioId].version }));
    if (view.forced || recordedSeqRef.current === view.seq) return;
    recordedSeqRef.current = view.seq;
    propsRef.current.record(view.scenarioId, "seen");
  }, [shownNow, view, t]);

  const notes = view ? RELEASE_NOTES[view.scenarioId] : null;

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" data-testid="release-card:announcer">{announcement}</div>
      {shownNow && notes ? (
        <section
          ref={cardRef}
          aria-labelledby={titleId}
          className="ave-float fixed right-4 bottom-4 z-50 w-80 max-w-[calc(100vw-2rem)] space-y-2 rounded-md border bg-popover p-3 text-popover-foreground shadow-e3"
          data-state="open"
          data-side="top"
          data-testid="release-card"
          data-release={view?.scenarioId}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
            event.stopPropagation();
            close("dismiss");
          }}
        >
          <div className="flex items-start gap-2">
            <h2 id={titleId} className="min-w-0 flex-1 text-body-sm font-medium">
              {t("releaseNotes.title", { version: notes.version })}
            </h2>
            <Button type="button" variant="ghost" size="icon" className="-mr-1 -mt-1 h-6 w-6 shrink-0"
              aria-label={t("releaseNotes.close")} onClick={() => close("dismiss")} data-testid="release-card:close">
              <X className="h-3.5 w-3.5" aria-hidden />
            </Button>
          </div>
          <ul className="space-y-1.5">
            {notes.items.map((item) => (
              <li key={item.titleKey} className="text-body-sm">
                <span className="font-medium">{t(item.titleKey)}</span>
                <span className="block text-muted-foreground">{t(item.bodyKey)}</span>
              </li>
            ))}
          </ul>
          <div className="flex justify-end pt-1">
            <Button type="button" size="sm" onClick={() => close("complete")} data-testid="release-card:done">
              {t("releaseNotes.done")}
            </Button>
          </div>
        </section>
      ) : null}
    </>
  );
}
