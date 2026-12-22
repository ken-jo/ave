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
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { Button } from "../../../components/ui/button.js";
import { Anchor, Content, Root } from "@radix-ui/react-popper";
import { createPortal } from "react-dom";
import { countOnboardingBlockers, subscribeOnboardingBlockers } from "../../../components/ui/modal-presence.js";
import { useAutoTip, useFirstVisibleFrame, type AutoTipControls } from "../onboarding/auto-tip.js";
import type { TourState } from "../../../shared/tour-contract.js";
import type { BrowserTabControlState } from "../../../shared/browser-surface.js";
import { useBrowserControlState } from "../preview/agent-browser-bridge.js";
import type { GuideDestination } from "../onboarding/getting-started.js";
import { listGuideCues, subscribeGuideCues, type GuideCueEntry } from "../onboarding/GuideCue.js";
import { createEditingTracker, findGuideAnchor, isGuideAnchorVisible, windowAttended, type EditingTracker } from "../onboarding/guide-attention.js";
import {
  GUIDE_ANCHOR_ATTRIBUTE,
  GUIDE_DOCK_ATTRIBUTE,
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
/** Page height a docked card leaves below itself when the pane is short; the card scrolls instead. */
const DOCK_PAGE_RESERVE = 120;
const DOCK_CARD_MIN_HEIGHT = 96;
/** The dock row's bottom padding (`pb-2`). */
const DOCK_PADDING_BOTTOM = 8;

/** The chrome row a docked lesson's card is laid out in: the first in the cue's surface whose chrome is on screen. */
function findGuideDock(scope: ParentNode, lesson: SurfaceGuideId): HTMLElement | null {
  const dock = SURFACE_GUIDES[lesson].dock;
  if (!dock) return null;
  for (const element of scope.querySelectorAll<HTMLElement>(`[${GUIDE_DOCK_ATTRIBUTE}="${dock}"]`)) {
    if (element.parentElement && isGuideAnchorVisible(element.parentElement)) return element;
  }
  return null;
}

type ControlTab = BrowserTabControlState["tabs"][number];

/** The browser tab whose chrome holds the dock. */
function dockTab(control: BrowserTabControlState, dock: HTMLElement | null): ControlTab | undefined {
  const tabId = dock?.getAttribute("data-tab-id");
  return tabId ? control.tabs.find((tab) => tab.rendererTabId === tabId) : undefined;
}

/** An agent action holds the tab: the page must not move under it, the rule the observation strip keeps too. */
function actionHolds(tab: ControlTab | undefined): boolean {
  return tab !== undefined && (tab.lease !== null || tab.mode === "agent-active");
}

/** Pin a dock at its current height, with or without its card, so nothing below it moves. */
function freezeDock(dock: HTMLElement): void {
  const height = dock.getBoundingClientRect().height;
  dock.style.display = "block";
  dock.style.height = `${height}px`;
  dock.style.overflowY = "auto";
}

function releaseDock(dock: HTMLElement): void {
  for (const property of ["display", "height", "overflow-y"]) dock.style.removeProperty(property);
}

/** The tab stop before a docked card: the first control in the chrome row above its dock. */
function controlBeforeDock(card: HTMLElement | null): HTMLElement | null {
  const dock = card?.parentElement;
  const row = dock?.hasAttribute(GUIDE_DOCK_ATTRIBUTE) ? dock.previousElementSibling : null;
  return row?.querySelector<HTMLElement>(
    "button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex='-1'])",
  ) ?? null;
}

/** The tallest a docked card may be: what its pane has below the dock, less the page chrome under it and a strip the page keeps. */
function useDockCap(dock: HTMLElement | null): number | null {
  const [cap, setCap] = useState<number | null>(null);
  useLayoutEffect(() => {
    const pane = dock?.parentElement?.parentElement;
    if (!dock || !pane) {
      setCap(null);
      return;
    }
    const root = dock.parentElement;
    // Page chrome below the dock, outermost only: chrome nested in other chrome, or in the dock's own tools (the Library), is
    // already inside a counted or uncounted box.
    const chromeBelow = () => [...pane.querySelectorAll<HTMLElement>("[data-native-page-chrome]")].filter((chrome) =>
      !chrome.contains(dock) && !root?.contains(chrome) && !pane.contains(chrome.parentElement?.closest("[data-native-page-chrome]") ?? null));
    const measure = () => {
      const top = dock.getBoundingClientRect().top;
      let below = 0;
      for (const chrome of chromeBelow()) {
        const rect = chrome.getBoundingClientRect();
        if (rect.top >= top) below += rect.height;
      }
      const free = pane.getBoundingClientRect().bottom - top - DOCK_PADDING_BOTTOM - below - DOCK_PAGE_RESERVE;
      setCap(Math.max(DOCK_CARD_MIN_HEIGHT, Math.floor(free)));
    };
    // The address row, the tools and an observation strip move the dock or take page height without resizing the pane.
    let frame: number | null = null;
    const sizes = new ResizeObserver(() => later());
    let watched = new Set<Element>();
    const watch = () => {
      frame = null;
      const next = new Set<Element>([pane, ...pane.children, ...chromeBelow()]);
      for (const box of watched) if (!next.has(box)) sizes.unobserve(box);
      for (const box of next) if (!watched.has(box)) sizes.observe(box);
      watched = next;
      measure();
    };
    // At most once a frame, however many rows render or resize in it.
    const later = () => {
      frame ??= requestAnimationFrame(watch);
    };
    watch();
    const mounts = new MutationObserver(later);
    mounts.observe(pane, { childList: true, subtree: true });
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      mounts.disconnect();
      sizes.disconnect();
    };
  }, [dock]);
  return cap;
}

/** The step's anchor on screen in `scope`; a docked lesson's step also needs its dock, or it has nowhere to go. */
function stepAnchor(scope: ParentNode, lesson: SurfaceGuideId, index: number): HTMLElement | null {
  if (SURFACE_GUIDES[lesson].dock && !findGuideDock(scope, lesson)) return null;
  return findGuideAnchor(scope, stepOf(lesson, index).anchors);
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
    const anchor = stepAnchor(scope, cue.lesson, index);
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
  const control = useBrowserControlState();
  const controlRef = useRef(control);
  controlRef.current = control;
  // The dock pinned for an agent action, if any.
  const frozenRef = useRef<HTMLElement | null>(null);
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
  const contentRef = useRef<HTMLElement | null>(null);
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
    const target = active.invoker?.isConnected ? active.invoker : controlBeforeDock(contentRef.current);
    const focused = document.activeElement;
    if (restoreFocus && target && (focused === null || focused === document.body || contentRef.current?.contains(focused))) {
      target.focus();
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
    // A docked guide never opens where it would move a page an agent is using: not on a tab an agent owns, unless the user
    // asked for it, and never while an action holds the tab.
    const dockOf = (cue: GuideCueEntry) => {
      const scope = cue.scope();
      return scope && SURFACE_GUIDES[cue.lesson].dock ? findGuideDock(scope, cue.lesson) : null;
    };
    const agentHeld = (cue: GuideCueEntry, automatic: boolean) => {
      const dock = dockOf(cue);
      if (!dock) return false;
      const tab = dockTab(controlRef.current, dock);
      // Until the host lists a tab, only an agent's own opening says whose it may be. The listing asks again.
      return actionHolds(tab) || (automatic && (tab ? tab.owner != null : dock.hasAttribute("data-agent-opened")));
    };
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
      const anchor = scope ? stepAnchor(scope, active.lesson, active.stepIndex) : null;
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
      if (automatic && waitingForPaint && (blockedFor(cue) || agentHeld(cue, true))) {
        close();
        return;
      }
      if (anchor !== active.anchor || cue.surfaceKey !== active.surfaceKey) {
        show({ ...active, anchor, surfaceKey: cue.surfaceKey });
      }
      // A drawn docked card stays through an agent action, its dock pinned, rather than leaving and moving the page. One not
      // on screen (unpainted, or held by a blocker, a hidden window or a missing anchor) waits for the action to end, unless
      // its dock is already pinned and it can come back inside the pinned height.
      const offScreen = waitingForPaint || heldRef.current;
      hold(blockedFor(cue) || hidden || anchor === null || (offScreen && agentHeld(cue, false) && frozenRef.current !== dockOf(cue))
        || Boolean(offScreen && editing));
      return;
    }

    const replay = pendingReplayRef.current;
    if (replay) {
      autoTip.abandon();
      const found = locate(replay.lesson);
      if (found) {
        if (hidden || editing || blockedFor(found.cue) || agentHeld(found.cue, false)) return;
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
      if (!found || scenarioSettled(tourState, reserved) || blockedFor(found.cue) || agentHeld(found.cue, true)) autoTip.abandon();
      else if (!editing) activate(found, null);
      return;
    }
    if (editing) return;
    for (const cue of listGuideCues()) {
      if (scenarioSettled(tourState, cue.lesson) || blockedFor(cue) || agentHeld(cue, true) || !locateStep(cue, 0)) continue;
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: evaluate reads these through refs; a change to any can change its answer.
  useEffect(schedule, [props.tourState, props.autoReady, props.autoTip.revision, control, schedule]);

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
  const guide = view ? SURFACE_GUIDES[view.lesson] : null;
  const dockScope = view && guide?.dock ? findCue(view.lesson, view.surfaceKey)?.scope() : null;
  const dock = dockScope && view ? findGuideDock(dockScope, view.lesson) : null;
  useFirstVisibleFrame(shownNow && (placed || dock !== null) && presentedSeq.current !== view.seq ? view.seq : null, contentRef, () => {
    if (!view || activeRef.current?.seq !== view.seq) return;
    presentedSeq.current = view.seq;
    setAnnouncement(t(stepOf(view.lesson, view.stepIndex).titleKey));
    if (view.replaySeq === null) autoTip.acknowledge();
  });

  const dockCap = useDockCap(shownNow ? dock : null);
  // While an agent action holds the tab, the dock keeps its height whatever the card does, closing included. A card closed
  // or held mid-action leaves that height blank until the action ends: collapsing it sooner would move the page the agent
  // is acting on. A held card comes back into it.
  useLayoutEffect(() => {
    const frozen = frozenRef.current;
    if (frozen && (!frozen.isConnected || !actionHolds(dockTab(control, frozen)))) {
      releaseDock(frozen);
      frozenRef.current = null;
    }
    if (!frozenRef.current && shownNow && dock && actionHolds(dockTab(control, dock))) {
      freezeDock(dock);
      frozenRef.current = dock;
    }
  });
  useEffect(() => () => {
    if (frozenRef.current) releaseDock(frozenRef.current);
  }, []);

  const anchorRef = useMemo(() => ({ current: null as HTMLElement | null }), []);
  anchorRef.current = view?.anchor ?? null;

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
      {shownNow && guide && step ? (() => {
        const card = {
          "data-state": "open",
          "aria-labelledby": titleId,
          "aria-describedby": bodyId,
          "data-testid": "surface-guide",
          "data-guide-lesson": view.lesson,
          "data-guide-step": view.stepIndex,
          "data-guide-target": view.anchor?.getAttribute(GUIDE_ANCHOR_ATTRIBUTE) ?? undefined,
          onKeyDown: (event: ReactKeyboardEvent) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
            event.stopPropagation();
            finish("dismiss");
          },
        } as const;
        const body: ReactNode = (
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
        );
        // A docked card is part of its surface's chrome: the content below (a live page) gives up its height, so the card
        // never covers it, whichever way a native page stacks against the document. A docked lesson never floats: with no
        // dock on screen it draws nothing.
        if (guide.dock) {
          return dock ? createPortal(
            <section ref={contentRef} {...card}
              className="w-full max-w-2xl overflow-y-auto rounded-md border bg-muted/(--opacity-medium) text-foreground"
              style={dockCap === null ? undefined : { maxHeight: dockCap }}>
              {body}
            </section>, dock) : null;
        }
        return (
          <Root>
            <Anchor virtualRef={anchorRef} />
            {createPortal(
            <div className="pointer-events-none">
              <Content
                ref={(node) => { contentRef.current = node; }}
                {...card}
                role="dialog"
                side={step.side}
                align="start"
                collisionPadding={COLLISION_PADDING}
                sideOffset={SIDE_OFFSET}
                className="ave-float pointer-events-auto z-50 w-80 max-w-[calc(100vw-1rem)] origin-(--radix-popper-transform-origin) rounded-md border bg-popover text-popover-foreground shadow-e3"
                onPlaced={() => setPlaced(true)}
              >
                {body}
              </Content>
            </div>, document.body)}
          </Root>
        );
      })() : null}
    </>
  );
}
