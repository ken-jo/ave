import { useCallback, useEffect, useId, useRef, useState } from "react";
import { X } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { Button } from "../../../components/ui/button.js";
import { getOnboardingBlockerCount, subscribeOnboardingBlockers } from "../../../components/ui/modal-presence.js";
import { releaseScenarioId, type ReleaseScenarioId, type TourState } from "../../../shared/tour-contract.js";
import { createEditingTracker, windowAttended, type EditingTracker } from "../onboarding/guide-attention.js";
import { RELEASE_NOTES, type ReleaseLaunch, type ReleaseReplayRequest } from "../onboarding/release-notes.js";
import { scenarioSettled, type GuideRecord } from "../onboarding/surface-guides.js";

import { useAutoTip, useFirstVisibleFrame, type AutoTipControls } from "../onboarding/auto-tip.js";
import { guideHostingScopeFor, isGuideHostingScopeActive } from "../onboarding/GuideCue.js";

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
  autoTip: AutoTipControls;
  otherReplay?: boolean;
  onReplayClosed?: (seq: number) => void;
  record: (scenarioId: ReleaseScenarioId, outcome: GuideRecord) => void;
}

interface OpenCard {
  seq: number;
  scenarioId: ReleaseScenarioId;
  replaySeq: number | null;
  settingsScope: Element | null;
  invoker: HTMLElement | null;
}

export function ReleaseCornerCard(props: ReleaseCornerCardProps) {
  const { t } = useTranslation();
  const propsRef = useRef(props);
  propsRef.current = props;
  const [view, setView] = useState<OpenCard | null>(null);
  const [held, setHeld] = useState(false);
  const heldRef = useRef(false);
  const presentedSeq = useRef(0);
  const [announcement, setAnnouncement] = useState("");
  const activeRef = useRef<OpenCard | null>(null);
  const seqRef = useRef(0);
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
      if (trackerRef.current) evaluateRef.current();
    });
  }, []);

  const autoTip = useAutoTip<ReleaseScenarioId>(props.autoTip, schedule);
  const hold = useCallback((next: boolean) => {
    heldRef.current = next;
    setHeld(next);
  }, []);

  const show = useCallback((next: OpenCard | null) => {
    activeRef.current = next;
    setView(next);
  }, []);

  const close = useCallback((outcome: GuideRecord | null, restoreFocus = true) => {
    const active = activeRef.current;
    if (!active) return;
    autoTip.abandon();
    if (active.replaySeq === null && outcome && autoTip.spent()) propsRef.current.record(active.scenarioId, outcome);
    const focused = document.activeElement;
    const focusWasHere = focused === null || focused === document.body || cardRef.current?.contains(focused) === true;
    show(null);
    hold(false);
    if (active.replaySeq !== null) propsRef.current.onReplayClosed?.(active.replaySeq);
    if (restoreFocus && active.invoker?.isConnected && focusWasHere) active.invoker.focus();
    schedule();
  }, [autoTip, hold, schedule, show]);

  const firstRunRecorded = useRef(false);
  const evaluate = useCallback(() => {
    const { version, launch, tourState, autoReady, otherReplay } = propsRef.current;
    const active = activeRef.current;
    const editing = trackerRef.current?.editing();
    const blockers = getOnboardingBlockerCount();

    if (otherReplay) {
      autoTip.abandon();
      close(null, false);
      return;
    }
    if (active) {
      if (active.replaySeq !== null) autoTip.abandon();
      const waitingForPaint = presentedSeq.current !== active.seq;
      if (active.replaySeq === null && (!tourState?.tipsEnabled || (waitingForPaint && !windowAttended()))) {
        close(null);
        return;
      }
      const exempt = isGuideHostingScopeActive(active.settingsScope) ? 1 : 0;
      hold(blockers > exempt || document.visibilityState !== "visible"
        || Boolean((waitingForPaint || heldRef.current) && editing));
      return;
    }

    const scenarioId = version ? releaseScenarioId(version) : null;
    if (!scenarioId || !tourState) return;
    if (launch === "first-run" && !firstRunRecorded.current) {
      firstRunRecorded.current = true;
      if (!scenarioSettled(tourState, scenarioId)) propsRef.current.record(scenarioId, "seen");
    }
    if (launch !== "returning" || !tourState.tipsEnabled || scenarioSettled(tourState, scenarioId)
      || !autoReady || !windowAttended()) {
      autoTip.abandon();
      return;
    }
    if (blockers > 0 || editing) return;
    if (autoTip.reservation() === scenarioId) {
      seqRef.current += 1;
      show({ seq: seqRef.current, scenarioId, replaySeq: null, invoker: null, settingsScope: null });
      return;
    }
    autoTip.request(scenarioId);
  }, [autoTip, close, hold, show]);
  evaluateRef.current = evaluate;

  // Everything that can change the answer asks again: the blocker registry, the window's visibility and focus, and the end
  // of a burst of typing.
  useEffect(() => {
    const tracker = createEditingTracker(window);
    trackerRef.current = tracker;
    const stops = [subscribeOnboardingBlockers(schedule), tracker.subscribe(schedule)];
    document.addEventListener("visibilitychange", schedule);
    window.addEventListener("focus", schedule);
    window.addEventListener("blur", schedule);
    schedule();
    return () => {
      for (const stop of stops) stop();
      document.removeEventListener("visibilitychange", schedule);
      window.removeEventListener("focus", schedule);
      window.removeEventListener("blur", schedule);
      tracker.dispose();
      trackerRef.current = null;
    };
  }, [schedule]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: evaluate reads them through a ref; a change to any can change its answer.
  useEffect(schedule, [props.version, props.launch, props.tourState, props.autoReady, props.otherReplay, props.autoTip.revision, schedule]);

  const replaySeq = props.replay?.seq;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the request is read through a ref; each new request has a new seq.
  useEffect(() => {
    const request = propsRef.current.replay;
    if (!request) return;
    close(null, false);
    autoTip.abandon();
    seqRef.current += 1;
    hold(true);
    show({
      seq: seqRef.current,
      scenarioId: request.scenarioId,
      replaySeq: request.seq,
      invoker: request.invoker,
      settingsScope: guideHostingScopeFor(request.invoker),
    });
    schedule();
  }, [autoTip, close, hold, replaySeq, schedule, show]);

  const shownNow = view !== null && !held && !props.otherReplay
    && (!props.replay || props.replay.seq === view.replaySeq)
    && (view.replaySeq !== null || props.tourState?.tipsEnabled === true);
  useFirstVisibleFrame(shownNow && presentedSeq.current !== view.seq ? view.seq : null, cardRef, () => {
    if (!view || activeRef.current?.seq !== view.seq) return;
    presentedSeq.current = view.seq;
    setAnnouncement(t("releaseNotes.title", { version: RELEASE_NOTES[view.scenarioId].version }));
    if (view.replaySeq === null) autoTip.acknowledge();
  });

  const notes = view ? RELEASE_NOTES[view.scenarioId] : null;

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" data-testid="release-card:announcer">{announcement}</div>
      {shownNow && notes ? (
        <section
          ref={cardRef}
          aria-labelledby={titleId}
          className="ave-float m-2 ml-auto max-h-[40%] w-80 max-w-[calc(100%-1rem)] shrink-0 space-y-2 overflow-y-auto rounded-md border bg-popover p-3 text-popover-foreground shadow-e3"
          data-state="open"
          data-side="bottom"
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
