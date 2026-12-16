/**
 * The surface guides' one host per window: picks the guide that may open, holds it while something else has the user's
 * attention, and draws it as a nonmodal callout beside the chrome it explains.
 *
 * An automatic guide opens once Welcome has settled, for the first surface the user brought up whose guide they have not
 * seen, when the window is shown and focused, nothing in the onboarding blocker registry is open, the user is not typing or
 * composing, its anchor is on screen and the host grants this launch's one automatic opportunity. It never takes focus. A
 * guide the user asks for (Getting Started) skips the budget and the seen state, takes the user to its surface when it is not
 * already on screen, and records the lesson as seen when the user closes or completes it.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ComponentProps } from "react";
import { X } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { Button } from "../../../components/ui/button.js";
import { Anchor, Content, Root } from "@radix-ui/react-popper";
import { createPortal } from "react-dom";
import { countOnboardingBlockers, subscribeOnboardingBlockers } from "../../../components/ui/modal-presence.js";
import { useAutoTip, useFirstVisibleFrame, type AutoTipControls } from "../onboarding/auto-tip.js";
import type { TourState } from "../../../shared/tour-contract.js";
import type { GuideDestination } from "../onboarding/getting-started.js";
import { listGuideCues, subscribeGuideCues, type GuideCueEntry } from "../onboarding/GuideCue.js";
import { createEditingTracker, findGuideAnchor, windowAttended, type EditingTracker } from "../onboarding/guide-attention.js";
import {
  GUIDE_ANCHOR_ATTRIBUTE,
  SURFACE_GUIDES,
  scenarioSettled,
  type GuideRecord,
  type GuideReplayRequest,
  type SurfaceGuideId,
  type SurfaceGuideStep,
} from "../onboarding/surface-guides.js";

/** How long a guide outlives its surface's cue before it is dropped: long enough for a tab moving to another pane. */
export const GUIDE_STALE_GRACE_MS = 300;
/** How long a requested guide waits for its surface to come up. */
const GUIDE_REPLAY_WAIT_MS = 5000;
const COLLISION_PADDING = 8;
const SIDE_OFFSET = 4;
const MIN_SCROLL_HEIGHT = 44;

type GuideAnchor = NonNullable<ComponentProps<typeof Anchor>["virtualRef"]>["current"];

function useBrowserPlacement(chrome: HTMLElement | null): GuideAnchor {
  const [revision, setRevision] = useState(0);
  const pane = chrome?.parentElement;
  const toolbar = chrome && findGuideAnchor(chrome, ["browser-tools"]);
  useEffect(() => {
    if (!chrome || !pane || !toolbar) return;
    const observer = new ResizeObserver(() => setRevision((current) => current + 1));
    observer.observe(pane);
    observer.observe(chrome);
    observer.observe(toolbar);
    return () => observer.disconnect();
  }, [chrome, pane, toolbar]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new anchor asks the popper to position itself again after a resize.
  return useMemo(() => chrome && pane && toolbar ? {
    contextElement: chrome,
    getBoundingClientRect: () => {
      const bounds = chrome.getBoundingClientRect();
      const bottom = Math.min(pane.getBoundingClientRect().bottom, window.innerHeight);
      // Reserve a scrollable strip over the Library when it fills the pane.
      const top = Math.max(toolbar.getBoundingClientRect().bottom,
        Math.min(bounds.bottom, bottom - COLLISION_PADDING - SIDE_OFFSET - MIN_SCROLL_HEIGHT));
      return new DOMRect(bounds.x, top, bounds.width, 0);
    },
  } : null, [chrome, pane, toolbar, revision]);
}

export interface SurfaceGuideHostProps {
  /** Null until the host state has been read: nothing opens on its own before then. */
  tourState: TourState | null;
  /** Welcome has settled this launch, or was never due. */
  autoReady: boolean;
  replay: GuideReplayRequest | null;
  autoTip: AutoTipControls;
  onReplayClosed?: (seq: number) => void;
  record: (lesson: SurfaceGuideId, outcome: GuideRecord) => void;
  onOpenDestination: (destination: GuideDestination) => void;
}

interface ActiveGuide {
  seq: number;
  lesson: SurfaceGuideId;
  surfaceKey: string;
  stepIndex: number;
  replaySeq: number | null;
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
  const heldRef = useRef(false);
  const [placed, setPlaced] = useState(false);
  const presentedSeq = useRef(0);
  const [announcement, setAnnouncement] = useState("");
  const activeRef = useRef<ActiveGuide | null>(null);
  const seqRef = useRef(0);
  const pendingReplayRef = useRef<(GuideReplayRequest & { until: number }) | null>(null);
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
      if (trackerRef.current) evaluateRef.current();
    });
  }, []);

  const autoTip = useAutoTip<SurfaceGuideId>(props.autoTip, schedule);
  const hold = useCallback((next: boolean) => {
    heldRef.current = next;
    setHeld(next);
    if (next) setPlaced(false);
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

  const close = useCallback((restoreFocus = true) => {
    const active = activeRef.current;
    if (!active) return;
    autoTip.abandon();
    show(null);
    hold(false);
    setPlaced(false);
    missingSinceRef.current = null;
    if (active.replaySeq !== null) {
      if (presentedSeq.current === active.seq) {
        autoTip.markSeen(active.lesson);
        propsRef.current.record(active.lesson, "seen");
      }
      propsRef.current.onReplayClosed?.(active.replaySeq);
    }
    const invoker = active.invoker;
    const focused = document.activeElement;
    if (restoreFocus && invoker?.isConnected && (focused === null || focused === document.body || contentRef.current?.contains(focused))) {
      invoker.focus();
    }
    schedule();
  }, [autoTip, hold, schedule, show]);

  const activate = useCallback((found: Located, replay: GuideReplayRequest | null) => {
    seqRef.current += 1;
    missingSinceRef.current = null;
    hold(false);
    setPlaced(false);
    show({
      seq: seqRef.current,
      lesson: found.cue.lesson,
      surfaceKey: found.cue.surfaceKey,
      stepIndex: found.stepIndex,
      replaySeq: replay?.seq ?? null,
      invoker: replay?.invoker ?? null,
      anchor: found.anchor,
    });
  }, [hold, show]);

  const evaluate = useCallback(() => {
    const { tourState, autoReady } = propsRef.current;
    const now = Date.now();
    const editing = trackerRef.current?.editing(now);
    const blockedFor = (cue: GuideCueEntry) =>
      countOnboardingBlockers(cue.insideBlocker ? ["settings"] : []) > 0;
    const hidden = document.visibilityState !== "visible";
    const active = activeRef.current;
    if (active) {
      const automatic = active.replaySeq === null;
      if (!automatic) autoTip.abandon();
      const waitingForPaint = presentedSeq.current !== active.seq;
      if (automatic && (!tourState?.tipsEnabled || (waitingForPaint && !windowAttended()))) {
        close();
        return;
      }
      const cue = findCue(active.lesson, active.surfaceKey);
      const scope = cue?.scope();
      const anchor = scope ? findGuideAnchor(scope, stepOf(active.lesson, active.stepIndex).anchors) : null;
      if (!cue || (!anchor && (waitingForPaint || !automatic))) {
        // Let a tab move between panes before releasing its unpainted reservation or closing its callout.
        missingSinceRef.current ??= now;
        if (now - missingSinceRef.current >= GUIDE_STALE_GRACE_MS) close();
        else {
          hold(true);
          scheduleLater(GUIDE_STALE_GRACE_MS - (now - missingSinceRef.current));
        }
        return;
      }
      missingSinceRef.current = null;
      if (automatic && waitingForPaint && blockedFor(cue)) {
        close();
        return;
      }
      if (anchor !== active.anchor || cue.surfaceKey !== active.surfaceKey) {
        show({ ...active, anchor, surfaceKey: cue.surfaceKey });
      }
      hold(blockedFor(cue) || hidden || anchor === null || Boolean((waitingForPaint || heldRef.current) && editing));
      return;
    }

    const replay = pendingReplayRef.current;
    if (replay) {
      autoTip.abandon();
      const found = locate(replay.lesson);
      if (found) {
        if (hidden || editing || blockedFor(found.cue)) return;
        pendingReplayRef.current = null;
        activate(found, replay);
        return;
      }
      if (now <= replay.until) return;
      pendingReplayRef.current = null;
      propsRef.current.onReplayClosed?.(replay.seq);
    }
    if (!autoReady || !tourState?.tipsEnabled || !windowAttended()) {
      autoTip.abandon();
      return;
    }
    const reserved = autoTip.reservation();
    if (reserved) {
      const found = locate(reserved);
      if (!found || scenarioSettled(tourState, reserved) || blockedFor(found.cue)) autoTip.abandon();
      else if (!editing) activate(found, null);
      return;
    }
    if (editing) return;
    for (const cue of listGuideCues()) {
      if (scenarioSettled(tourState, cue.lesson) || blockedFor(cue) || !locateStep(cue, 0)) continue;
      if (autoTip.request(cue.lesson)) return;
    }
  }, [activate, autoTip, close, hold, scheduleLater, show]);
  evaluateRef.current = evaluate;

  // Everything that can change the answer asks again: surfaces coming and going, the blocker registry, the window's
  // visibility and focus, the end of a burst of typing, and anchors appearing, moving or detaching.
  useEffect(() => {
    const tracker = createEditingTracker(window);
    trackerRef.current = tracker;
    const stops = [
      subscribeGuideCues(schedule),
      subscribeOnboardingBlockers(schedule),
      tracker.subscribe(schedule),
    ];
    document.addEventListener("visibilitychange", schedule);
    window.addEventListener("focus", schedule);
    window.addEventListener("blur", schedule);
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
      window.removeEventListener("blur", schedule);
      observer.disconnect();
      tracker.dispose();
      trackerRef.current = null;
      for (const timer of timersRef.current) clearTimeout(timer);
      timersRef.current.clear();
    };
  }, [schedule]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: evaluate reads both through a ref; a change to either can change its answer.
  useEffect(schedule, [props.tourState, props.autoReady, props.autoTip.revision, schedule]);

  // An explicit replay replaces the active guide and navigates to its destination if needed.
  const replaySeq = props.replay?.seq;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the request is read through a ref; each new request has a new seq.
  useEffect(() => {
    const request = propsRef.current.replay;
    if (!request) return;
    close(false);
    autoTip.abandon();
    pendingReplayRef.current = { ...request, until: Date.now() + GUIDE_REPLAY_WAIT_MS };
    if (!locate(request.lesson)) propsRef.current.onOpenDestination(SURFACE_GUIDES[request.lesson].destination);
    schedule();
    scheduleLater(GUIDE_REPLAY_WAIT_MS + 1);
  }, [autoTip, close, replaySeq, schedule, scheduleLater]);

  const shownNow = view !== null && !held && view.anchor !== null
    && (!props.replay || props.replay.seq === view.replaySeq)
    && (view.replaySeq !== null || props.tourState?.tipsEnabled === true);
  useFirstVisibleFrame(shownNow && placed && presentedSeq.current !== view.seq ? view.seq : null, contentRef, () => {
    if (!view || activeRef.current?.seq !== view.seq) return;
    presentedSeq.current = view.seq;
    setAnnouncement(t(stepOf(view.lesson, view.stepIndex).titleKey));
    if (view.replaySeq === null) autoTip.acknowledge();
  });

  const guide = view ? SURFACE_GUIDES[view.lesson] : null;
  const placementScope = view && guide?.placementAnchor ? findCue(view.lesson, view.surfaceKey)?.scope() : null;
  const placementAnchor = placementScope && guide?.placementAnchor
    ? findGuideAnchor(placementScope, [guide.placementAnchor])
    : null;
  const browserAnchor = useBrowserPlacement(shownNow ? placementAnchor : null);
  const anchorRef = useMemo(() => ({ current: null as GuideAnchor }), []);
  anchorRef.current = browserAnchor ?? placementAnchor ?? view?.anchor ?? null;

  const finish = useCallback((outcome: "complete" | "dismiss") => {
    const active = activeRef.current;
    if (!active) return;
    if (active.replaySeq === null && autoTip.spent()) {
      propsRef.current.record(active.lesson, outcome);
    }
    close();
  }, [autoTip, close]);

  const browserGuideShown = shownNow && view.lesson === "browser-tab-v1";
  useEffect(() => {
    if (!browserGuideShown) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || heldRef.current || countOnboardingBlockers([]) > 0) return;
      finish("dismiss");
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [browserGuideShown, finish]);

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
      finish("complete");
      return;
    }
    show({ ...active, stepIndex: found.stepIndex, anchor: found.anchor, surfaceKey: found.cue.surfaceKey });
  }, [finish, show]);

  const step = view ? stepOf(view.lesson, view.stepIndex) : null;

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" data-testid="surface-guide:announcer">{announcement}</div>
      {shownNow && guide && step ? (
        <Root>
          <Anchor virtualRef={anchorRef} />
          {createPortal(
          <div className="pointer-events-none">
            <Content
              ref={contentRef}
              side={step.side}
              align="start"
              alignOffset={placementAnchor ? COLLISION_PADDING : 0}
              avoidCollisions={!placementAnchor}
              collisionPadding={COLLISION_PADDING}
              collisionBoundary={placementAnchor?.parentElement ?? []}
              sideOffset={SIDE_OFFSET}
              className={`ave-float pointer-events-auto z-50 w-80 origin-(--radix-popper-transform-origin) rounded-md border bg-popover text-popover-foreground shadow-e3 ${
                placementAnchor ? "max-h-(--radix-popper-available-height) max-w-(--radix-popper-available-width) overflow-y-auto" : "max-w-[calc(100vw-1rem)]"
              }`}
              role="dialog"
              data-state="open"
              onPlaced={() => setPlaced(true)}
              aria-labelledby={titleId}
              aria-describedby={bodyId}
              data-testid="surface-guide"
              data-guide-lesson={view.lesson}
              data-guide-step={view.stepIndex}
              data-guide-target={view.anchor?.getAttribute(GUIDE_ANCHOR_ATTRIBUTE) ?? undefined}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
                event.stopPropagation();
                finish("dismiss");
              }}
            >
              <div className="space-y-2 p-3">
                <div className="flex items-start gap-2">
                  <p id={titleId} className="min-w-0 flex-1 text-body-sm font-medium">{t(step.titleKey)}</p>
                  <Button type="button" variant="ghost" size="icon" className="-mr-1 -mt-1 h-6 w-6 shrink-0"
                    aria-label={t("surfaceGuides.close")} onClick={() => finish("dismiss")} data-testid="surface-guide:close">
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
                  <Button type="button" size="sm" onClick={nextStep ? advance : () => finish("complete")} data-testid="surface-guide:next">
                    {t(nextStep ? "surfaceGuides.next" : "surfaceGuides.done")}
                  </Button>
                </div>
              </div>
            </Content>
          </div>, document.body)}
        </Root>
      ) : null}
    </>
  );
}
