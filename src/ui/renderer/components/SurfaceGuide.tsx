/**
 * The surface guides' one host per window: picks the guide that may open, holds it while something else has the user's
 * attention, and draws it as a nonmodal callout beside the chrome it explains.
 *
 * An automatic guide opens once Welcome has settled, for the first surface the user brought up whose guide they have not
 * seen, when the window is shown and focused, nothing in the onboarding blocker registry is open, the user is not typing or
 * composing, its anchor is on screen and the host grants this launch's one automatic opportunity. It never takes focus. A
 * guide the user asks for (Getting Started) skips the budget and the seen state, takes the user to its surface when it is not
 * already on screen, and records nothing, so asking for a guide leaves its automatic history as it was.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { Button } from "../../../components/ui/button.js";
import { Popover, PopoverAnchor, PopoverContent } from "../../../components/ui/popover.js";
import { getOnboardingBlockerCount, subscribeOnboardingBlockers } from "../../../components/ui/modal-presence.js";
import type { TourState } from "../../../shared/tour-contract.js";
import type { GuideDestination } from "../onboarding/getting-started.js";
import { guideHostingBlockerCount, listGuideCues, subscribeGuideCues, type GuideCueEntry } from "../onboarding/GuideCue.js";
import { createEditingTracker, findGuideAnchor, windowAttended, type EditingTracker } from "../onboarding/guide-attention.js";
import {
  GUIDE_ANCHOR_ATTRIBUTE,
  SURFACE_GUIDES,
  scenarioSettled,
  type AutoTipClaimOutcome,
  type GuideRecord,
  type GuideReplayRequest,
  type SurfaceGuideId,
  type SurfaceGuideStep,
} from "../onboarding/surface-guides.js";

/** How long a guide outlives its surface's cue before it is dropped: long enough for a tab moving to another pane. */
export const GUIDE_STALE_GRACE_MS = 300;
/** How long a requested guide waits for its surface to come up. */
const GUIDE_REPLAY_WAIT_MS = 5000;

export interface SurfaceGuideHostProps {
  /** Null until the host state has been read: nothing opens on its own before then. */
  tourState: TourState | null;
  /** Welcome has settled this launch, or was never due. */
  autoReady: boolean;
  replay: GuideReplayRequest | null;
  claim: (lesson: SurfaceGuideId) => Promise<AutoTipClaimOutcome>;
  record: (lesson: SurfaceGuideId, outcome: GuideRecord) => void;
  onOpenDestination: (destination: GuideDestination) => void;
}

interface ActiveGuide {
  seq: number;
  lesson: SurfaceGuideId;
  surfaceKey: string;
  stepIndex: number;
  forced: boolean;
  invoker: HTMLElement | null;
  anchor: HTMLElement | null;
}

interface Located {
  cue: GuideCueEntry;
  stepIndex: number;
  anchor: HTMLElement;
}

/** A step of a lesson; an index outside the lesson is an internal fault, never a step to skip. */
function stepOf(lesson: SurfaceGuideId, index: number): SurfaceGuideStep {
  const step = SURFACE_GUIDES[lesson].steps[index];
  if (!step) throw new Error(`Surface guide ${lesson} has no step ${index}`);
  return step;
}

/** The first step at or after `from` whose anchor is on screen in the cue's surface. */
function locateStep(cue: GuideCueEntry, from: number): Located | null {
  const scope = cue.scope();
  if (!scope) return null;
  for (let index = from; index < SURFACE_GUIDES[cue.lesson].steps.length; index += 1) {
    const anchor = findGuideAnchor(scope, stepOf(cue.lesson, index).anchors);
    if (anchor) return { cue, stepIndex: index, anchor };
  }
  return null;
}

/** The cue for this lesson, preferring the same surface. */
function findCue(lesson: SurfaceGuideId, surfaceKey?: string): GuideCueEntry | null {
  const candidates = listGuideCues().filter((cue) => cue.lesson === lesson);
  return candidates.find((cue) => cue.surfaceKey === surfaceKey) ?? candidates[0] ?? null;
}

function locate(lesson: SurfaceGuideId): Located | null {
  for (const cue of listGuideCues()) {
    if (cue.lesson !== lesson) continue;
    const found = locateStep(cue, 0);
    if (found) return found;
  }
  return null;
}

export function SurfaceGuideHost(props: SurfaceGuideHostProps) {
  const { t } = useTranslation();
  const propsRef = useRef(props);
  propsRef.current = props;
  const [view, setView] = useState<ActiveGuide | null>(null);
  const [held, setHeld] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const activeRef = useRef<ActiveGuide | null>(null);
  const seqRef = useRef(0);
  const pendingReplayRef = useRef<{ lesson: SurfaceGuideId; invoker: HTMLElement | null; until: number } | null>(null);
  // This window's automatic guide has been decided for the launch: shown, refused by the host, or the claim failed.
  const autoDoneRef = useRef(false);
  const grantedRef = useRef<SurfaceGuideId | null>(null);
  const claimingRef = useRef(false);
  const skippedRef = useRef(new Set<SurfaceGuideId>());
  const missingSinceRef = useRef<number | null>(null);
  const trackerRef = useRef<EditingTracker | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const timersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  const queuedRef = useRef(false);
  const evaluateRef = useRef<() => void>(() => undefined);
  const titleId = useId();
  const bodyId = useId();

  const schedule = useCallback(() => {
    if (queuedRef.current) return;
    queuedRef.current = true;
    queueMicrotask(() => {
      queuedRef.current = false;
      evaluateRef.current();
    });
  }, []);

  const scheduleLater = useCallback((ms: number) => {
    const timers = timersRef.current;
    const timer = setTimeout(() => {
      timers.delete(timer);
      evaluateRef.current();
    }, ms);
    timers.add(timer);
  }, []);

  const show = useCallback((next: ActiveGuide | null) => {
    activeRef.current = next;
    setView(next);
  }, []);

  const close = useCallback(() => {
    const active = activeRef.current;
    if (!active) return;
    show(null);
    setHeld(false);
    missingSinceRef.current = null;
    if (!active.forced) autoDoneRef.current = true;
    // Focus goes back only to the control that asked for the guide, and only if it still has nowhere better to be.
    const invoker = active.invoker;
    const focused = document.activeElement;
    if (active.forced && invoker?.isConnected && (focused === null || focused === document.body || contentRef.current?.contains(focused))) {
      invoker.focus();
    }
    schedule();
  }, [schedule, show]);

  const activate = useCallback((found: Located, forced: boolean, invoker: HTMLElement | null) => {
    seqRef.current += 1;
    missingSinceRef.current = null;
    setHeld(false);
    show({
      seq: seqRef.current,
      lesson: found.cue.lesson,
      surfaceKey: found.cue.surfaceKey,
      stepIndex: found.stepIndex,
      forced,
      invoker,
      anchor: found.anchor,
    });
  }, [show]);

  const evaluate = useCallback(() => {
    const { tourState, autoReady } = propsRef.current;
    const now = Date.now();
    // Something other than the cue's own surface is open in the onboarding blocker registry.
    const blockedFor = (cue: GuideCueEntry) =>
      getOnboardingBlockerCount() - (cue.insideBlocker ? guideHostingBlockerCount() : 0) > 0;
    const hidden = document.visibilityState !== "visible";
    const active = activeRef.current;

    if (active) {
      if (!active.forced && tourState && !tourState.tipsEnabled) {
        close();
        return;
      }
      const cue = findCue(active.lesson, active.surfaceKey);
      if (!cue) {
        // The surface left the front, or is moving to another pane; drop the guide unless it comes back at once.
        missingSinceRef.current ??= now;
        if (now - missingSinceRef.current >= GUIDE_STALE_GRACE_MS) close();
        else scheduleLater(GUIDE_STALE_GRACE_MS - (now - missingSinceRef.current));
        setHeld(true);
        return;
      }
      missingSinceRef.current = null;
      const scope = cue.scope();
      const anchor = scope ? findGuideAnchor(scope, stepOf(active.lesson, active.stepIndex).anchors) : null;
      if (anchor !== active.anchor || cue.surfaceKey !== active.surfaceKey) {
        show({ ...active, anchor, surfaceKey: cue.surfaceKey });
      }
      // A detached anchor, a modal, an approval or a hidden window holds the guide where it is; it comes back after.
      setHeld(blockedFor(cue) || hidden || anchor === null);
      return;
    }

    const replay = pendingReplayRef.current;
    if (replay) {
      if (now > replay.until) {
        pendingReplayRef.current = null;
      } else {
        if (hidden) return;
        const found = locate(replay.lesson);
        if (!found || blockedFor(found.cue)) return;
        pendingReplayRef.current = null;
        activate(found, true, replay.invoker);
        return;
      }
    }

    if (!autoReady || tourState === null || !tourState.tipsEnabled || autoDoneRef.current || claimingRef.current) return;
    if (!windowAttended() || trackerRef.current?.editing(now)) return;

    const granted = grantedRef.current;
    if (granted !== null) {
      const found = locate(granted);
      if (found && !blockedFor(found.cue)) activate(found, false, null);
      return;
    }
    for (const cue of listGuideCues()) {
      if (skippedRef.current.has(cue.lesson) || scenarioSettled(tourState, cue.lesson)) continue;
      if (blockedFor(cue) || !locateStep(cue, 0)) continue;
      claimingRef.current = true;
      void propsRef.current.claim(cue.lesson).then((outcome) => outcome, () => "failed" as const).then((outcome) => {
        claimingRef.current = false;
        if (outcome === "granted") grantedRef.current = cue.lesson;
        else if (outcome === "already-seen") skippedRef.current.add(cue.lesson);
        else autoDoneRef.current = true;
        schedule();
      });
      return;
    }
  }, [activate, close, schedule, scheduleLater, show]);
  evaluateRef.current = evaluate;

  // Everything that can change the answer asks again: surfaces coming and going, the blocker registry, the window's
  // visibility and focus, the end of a burst of typing, and anchors appearing, moving or detaching.
  useEffect(() => {
    const tracker = createEditingTracker(window);
    trackerRef.current = tracker;
    const stops = [
      subscribeGuideCues(schedule),
      subscribeOnboardingBlockers(schedule),
      tracker.subscribeQuiet(schedule),
    ];
    document.addEventListener("visibilitychange", schedule);
    window.addEventListener("focus", schedule);
    const observer = new MutationObserver((records) => {
      const own = contentRef.current;
      if (own && records.every((record) => own.contains(record.target))) return;
      schedule();
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["hidden", "inert", "aria-hidden", "class", "style", "data-guide-anchor"],
    });
    schedule();
    return () => {
      for (const stop of stops) stop();
      document.removeEventListener("visibilitychange", schedule);
      window.removeEventListener("focus", schedule);
      observer.disconnect();
      tracker.dispose();
      trackerRef.current = null;
      for (const timer of timersRef.current) clearTimeout(timer);
      timersRef.current.clear();
    };
  }, [schedule]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: evaluate reads both through a ref; a change to either can change its answer.
  useEffect(schedule, [props.tourState, props.autoReady, schedule]);

  // A guide the user asked for replaces whatever is open and takes the user to its surface when it is not on screen.
  const replaySeq = props.replay?.seq;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the request is read through a ref; each new request has a new seq.
  useEffect(() => {
    const request = propsRef.current.replay;
    if (!request) return;
    if (activeRef.current) {
      const wasAutomatic = !activeRef.current.forced;
      show(null);
      if (wasAutomatic) autoDoneRef.current = true;
    }
    pendingReplayRef.current = { lesson: request.lesson, invoker: request.invoker, until: Date.now() + GUIDE_REPLAY_WAIT_MS };
    if (!locate(request.lesson)) propsRef.current.onOpenDestination(SURFACE_GUIDES[request.lesson].destination);
    schedule();
    scheduleLater(GUIDE_REPLAY_WAIT_MS + 1);
  }, [replaySeq, schedule, scheduleLater, show]);

  // Seen when it is first drawn, once per opening. A requested guide records nothing.
  const recordedSeqRef = useRef(0);
  const shownNow = view !== null && !held && view.anchor !== null;
  useEffect(() => {
    if (!shownNow || !view) return;
    setAnnouncement(t(stepOf(view.lesson, view.stepIndex).titleKey));
    if (view.forced || recordedSeqRef.current === view.seq) return;
    recordedSeqRef.current = view.seq;
    propsRef.current.record(view.lesson, "seen");
  }, [shownNow, view, t]);

  const anchorRef = useMemo(() => ({ current: null as HTMLElement | null }), []);
  anchorRef.current = view?.anchor ?? null;

  const finish = useCallback(() => {
    const active = activeRef.current;
    if (!active) return;
    if (!active.forced) propsRef.current.record(active.lesson, "complete");
    close();
  }, [close]);

  const dismiss = useCallback(() => {
    const active = activeRef.current;
    if (!active) return;
    if (!active.forced) propsRef.current.record(active.lesson, "dismiss");
    close();
  }, [close]);

  const nextStep = view ? (() => {
    const cue = findCue(view.lesson, view.surfaceKey);
    return cue ? locateStep(cue, view.stepIndex + 1) : null;
  })() : null;

  const advance = useCallback(() => {
    const active = activeRef.current;
    if (!active) return;
    const cue = findCue(active.lesson, active.surfaceKey);
    const found = cue ? locateStep(cue, active.stepIndex + 1) : null;
    if (!found) {
      finish();
      return;
    }
    show({ ...active, stepIndex: found.stepIndex, anchor: found.anchor, surfaceKey: found.cue.surfaceKey });
  }, [finish, show]);

  const guide = view ? SURFACE_GUIDES[view.lesson] : null;
  const step = view ? stepOf(view.lesson, view.stepIndex) : null;

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" data-testid="surface-guide:announcer">{announcement}</div>
      {view && guide && step ? (
        <Popover open={shownNow} onOpenChange={(open) => { if (!open) dismiss(); }}>
          <PopoverAnchor virtualRef={anchorRef} />
          <PopoverContent
            ref={contentRef}
            side={step.side}
            align="start"
            collisionPadding={8}
            className="w-80 space-y-2 p-3"
            aria-labelledby={titleId}
            aria-describedby={bodyId}
            data-testid="surface-guide"
            data-guide-lesson={view.lesson}
            data-guide-step={view.stepIndex}
            data-guide-target={view.anchor?.getAttribute(GUIDE_ANCHOR_ATTRIBUTE) ?? undefined}
            // Passive: it never takes focus, a click elsewhere leaves it open, and Escape waits for an IME to finish.
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onInteractOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => {
              if (event.isComposing) event.preventDefault();
            }}
          >
            <div className="flex items-start gap-2">
              <p id={titleId} className="min-w-0 flex-1 text-body-sm font-medium">{t(step.titleKey)}</p>
              <Button type="button" variant="ghost" size="icon" className="-mr-1 -mt-1 h-6 w-6 shrink-0"
                aria-label={t("surfaceGuides.close")} onClick={dismiss} data-testid="surface-guide:close">
                <X className="h-3.5 w-3.5" aria-hidden />
              </Button>
            </div>
            <p id={bodyId} className="text-body-sm text-muted-foreground">{t(step.bodyKey)}</p>
            <div className="flex items-center gap-2 pt-1">
              {guide.steps.length > 1 ? (
                <span className="mr-auto text-micro tabular-nums text-muted-foreground" data-testid="surface-guide:progress">
                  {t("surfaceGuides.progress", { current: String(view.stepIndex + 1), total: String(guide.steps.length) })}
                </span>
              ) : <span className="mr-auto" />}
              <Button type="button" size="sm" onClick={nextStep ? advance : finish} data-testid="surface-guide:next">
                {t(nextStep ? "surfaceGuides.next" : "surfaceGuides.done")}
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </>
  );
}
