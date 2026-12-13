import type { TourApi } from "../../../shared/tour-contract.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import {
  DEFAULT_TOUR_SCENARIOS,
  getTourScenario,
  type CompletionTrigger,
  type TourScenario,
  type TourStep,
} from "../onboarding/default-tour-scenarios.js";
import { BLOCKING_SURFACE_SELECTOR, TEST_IDS } from "../../../shared/test-ids.js";
import { usePrefersReducedMotion } from "../hooks/use-prefers-reduced-motion.js";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "../../../components/ui/popover.js";
import { matchesShortcut, shortcutHint } from "../hooks/use-shortcuts.js";
import { Kbd } from "../../../components/ui/kbd.js";
import { registerPendingSurface, useModalOpen, useOnboardingBlocker } from "../../../components/ui/modal-presence.js";

export interface SpotlightTourApi {
  tour: Pick<TourApi, "onStart" | "markComplete" | "dismiss">;
}

export interface SpotlightTourProps {
  api: SpotlightTourApi;
  /** Override the scenario registry — used by tests to inject a fixture without depending on the production default. Defaults
   * to `DEFAULT_TOUR_SCENARIOS`. */
  scenarios?: Readonly<Record<string, TourScenario>>;
  /** Tests can open a scenario immediately without waiting for tour.onStart; production leaves the override undefined. */
  initialScenarioId?: string;
  onComplete?: (scenarioId: string) => void;
  onDismiss?: (scenarioId: string) => void;
  onCloseForNow?: (scenarioId: string) => void;
}

/**
 * The mark a step puts on the element it is about. It is the semantic record
 * of which node the step targets — read by tests and by anything asking what
 * the tour is pointing at. It draws nothing: the ring is a portaled layer of
 * its own (see `.ave-tour-ring` in `styles.css` for why it cannot live on
 * the element).
 */
const TOUR_HIGHLIGHT_ATTR = "data-tour-highlight";

/** How far outside the anchor's own box the ring is drawn. The ring is its own layer, so without this gap it would trace
 * the anchor's edge exactly and read as a border on the control rather than a highlight around it. */
const RING_INSET_PX = 3;
const COMPOSER_SELECTOR = '[data-tour-anchor="composer-input"]';

/** Resolve visible tour anchors by nonzero rect and visibility; offsetParent is null for fixed-position controls too. */
function firstVisibleMatch(selector: string): HTMLElement | null {
  if (typeof document === "undefined") return null;
  for (const el of document.querySelectorAll<HTMLElement>(selector)) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (typeof window !== "undefined") {
      if (window.getComputedStyle(el).visibility === "hidden") continue;
    }
    return el;
  }
  return null;
}

/**
 * U6 — Detect whether another modal Dialog / AlertDialog is currently
 * mounted. If true, the SpotlightTour must NOT paint its backdrop on
 * top because the user would see the violet ring float above a still-
 * visible Radix Dialog (the bug from the 2026-05-19 screenshot).
 */
function anyBlockingSurfaceOpen(): boolean {
  if (typeof document === "undefined") return false;
  return Array.from(document.querySelectorAll(BLOCKING_SURFACE_SELECTOR))
    .some((surface) => !surface.closest('[hidden], [aria-hidden="true"], .hidden'));
}

export function SpotlightTour({
  api,
  scenarios = DEFAULT_TOUR_SCENARIOS,
  initialScenarioId,
  onComplete,
  onDismiss,
  onCloseForNow,
}: SpotlightTourProps) {
  const { t } = useTranslation();
  const [activeScenarioId, setActiveScenarioId] = useState<string | null>(
    initialScenarioId ?? null,
  );
  const [stepIndex, setStepIndex] = useState(0);
  const savingRef = useRef(false);
  const closeForNowButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const captureRecoveryButton = useCallback((button: HTMLButtonElement | null) => {
    closeForNowButtonRef.current = button;
    button?.focus();
  }, []);
  const [failedSaveScenarioId, setFailedSaveScenarioId] = useState<string | null>(null);

  const scenario: TourScenario | null = useMemo(() => {
    if (!activeScenarioId) return null;
    return scenarios[activeScenarioId] ?? getTourScenario(activeScenarioId) ?? null;
  }, [activeScenarioId, scenarios]);

  const currentStep: TourStep | null = scenario?.steps[stepIndex] ?? null;

  // A modal dialog owns the person's attention and focus, so the tour holds while one is open — one that was already open
  // when the tour was asked to start, and one that opens after it (an extension's background-effects card on first run) —
  // and comes back at the same step once it closes. Held is not dismissed: nothing is persisted and Escape belongs to the
  // dialog. DESIGN.md holds notices behind a modal the same way.
  const modalOpen = useModalOpen();
  useOnboardingBlocker(currentStep !== null && !modalOpen);
  useLayoutEffect(() => {
    if (scenario) {
      if (!modalOpen && previousFocusRef.current === null) {
        const focused = document.activeElement;
        previousFocusRef.current = focused instanceof HTMLElement ? focused : document.body;
      }
      return;
    }
    const previousFocus = previousFocusRef.current;
    if (!previousFocus) return;
    previousFocusRef.current = null;
    if (previousFocus.isConnected && previousFocus !== document.body) {
      previousFocus.focus();
      if (document.activeElement === previousFocus) return;
    }
    document.querySelector<HTMLElement>(COMPOSER_SELECTOR)?.focus();
  }, [scenario, modalOpen]);

  const modalOpenRef = useRef(modalOpen);
  useLayoutEffect(() => {
    modalOpenRef.current = modalOpen;
  }, [modalOpen]);

  const activeScenarioIdRef = useRef(activeScenarioId);
  useLayoutEffect(() => {
    activeScenarioIdRef.current = activeScenarioId;
  }, [activeScenarioId]);
  const pendingStartRef = useRef<{ scenarioId: string; queued: boolean; release: () => void } | null>(null);
  const dropPendingStart = useCallback(() => {
    pendingStartRef.current?.release();
    pendingStartRef.current = null;
  }, []);
  useLayoutEffect(() => dropPendingStart, [dropPendingStart]);
  useLayoutEffect(() => {
    const pending = pendingStartRef.current;
    if (!pending || pending.queued || pending.scenarioId !== activeScenarioId) return;
    // The visible step registers in the layout effect above before the pending hold is released.
    if (!scenario?.steps.length || (currentStep && !modalOpen)) dropPendingStart();
  }, [activeScenarioId, currentStep, dropPendingStart, modalOpen, scenario]);

  const activatePendingStart = useCallback(() => {
    const pending = pendingStartRef.current;
    if (!pending?.queued || modalOpenRef.current || anyBlockingSurfaceOpen()) return;
    if (activeScenarioIdRef.current === pending.scenarioId) {
      dropPendingStart();
      return;
    }
    pending.queued = false;
    setStepIndex(0);
    setFailedSaveScenarioId(null);
    setActiveScenarioId(pending.scenarioId);
  }, [dropPendingStart]);

  useEffect(() => {
    return api.tour.onStart(({ scenarioId }) => {
      if (!Object.hasOwn(scenarios, scenarioId) && !Object.hasOwn(DEFAULT_TOUR_SCENARIOS, scenarioId)) return;
      if (activeScenarioIdRef.current === scenarioId || pendingStartRef.current?.scenarioId === scenarioId) return;
      const release = pendingStartRef.current?.release ?? registerPendingSurface();
      pendingStartRef.current = { scenarioId, queued: true, release };
      activatePendingStart();
    });
  }, [activatePendingStart, api, scenarios]);

  // Watch modal closure and anchor liveness; re-resolve detached anchors so portaled rings cannot remain over empty space.
  const anchorElRef = useRef<HTMLElement | null>(null);
  const [anchorEpoch, setAnchorEpoch] = useState(0);
  useEffect(() => {
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") {
      return;
    }
    const observer = new MutationObserver(() => {
      const anchored = anchorElRef.current;
      if (anchored && !anchored.isConnected) {
        anchorElRef.current = null;
        setAnchorEpoch((n) => n + 1);
      }
      activatePendingStart();
    });
    observer.observe(document.body, {
      attributes: true,
      childList: true,
      subtree: true,
      attributeFilter: ["data-state", "hidden", "aria-hidden", "class"],
    });
    return () => observer.disconnect();
  }, [activatePendingStart]);

  // Release a queued start when the last modal closes; the observer above covers the other blocking surfaces.
  useEffect(() => {
    if (!modalOpen) activatePendingStart();
  }, [activatePendingStart, modalOpen]);

  // Anchor the ring and card to the live node so layout shifts track automatically; cleanup must unmark the original node,
  // not a newly resolved target.
  const anchorSelector = currentStep?.anchorSelector ?? null;
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    const el = anchorSelector ? firstVisibleMatch(anchorSelector) : null;
    anchorElRef.current = el;
    setAnchorEl(el);
    if (!el) return;
    el.setAttribute(TOUR_HIGHLIGHT_ATTR, "true");
    return () => el.removeAttribute(TOUR_HIGHLIGHT_ATTR);
  }, [anchorSelector, stepIndex, scenario, anchorEpoch]);

  // The ring is drawn on a layer of its own, so it needs the anchor's size —
  // and only its size. Where the layer goes stays the popper's job against the
  // live node, so nothing here holds a coordinate that could go stale; a
  // control that grows (the composer gaining a line) re-sizes the ring through
  // the observer while the popper re-places it.
  const [anchorSize, setAnchorSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    if (!anchorEl) {
      setAnchorSize(null);
      return;
    }
    const measure = () => {
      const rect = anchorEl.getBoundingClientRect();
      setAnchorSize((prev) =>
        prev && prev.width === rect.width && prev.height === rect.height
          ? prev
          : { width: rect.width, height: rect.height },
      );
    };
    measure();
    const ResizeObserverCtor =
      typeof window === "undefined" ? undefined : window.ResizeObserver;
    if (typeof ResizeObserverCtor !== "function") return;
    const observer = new ResizeObserverCtor(measure);
    observer.observe(anchorEl);
    return () => observer.disconnect();
  }, [anchorEl]);

  const saveOutcome = useCallback(
    async (id: string, outcome: "complete" | "dismiss") => {
      if (savingRef.current) return;
      savingRef.current = true;
      let saved = false;
      try {
        const result = await (outcome === "complete" ? api.tour.markComplete(id) : api.tour.dismiss(id));
        saved = result.ok;
      } catch {
        // A rejected invoke uses the same notice and retry path as a write failure.
      } finally {
        savingRef.current = false;
      }
      if (!saved) {
        if (activeScenarioIdRef.current === id) closeForNowButtonRef.current?.focus();
        setFailedSaveScenarioId(id);
        return;
      }
      setActiveScenarioId((current) => current === id ? null : current);
      const notify = outcome === "complete" ? onComplete : onDismiss;
      try {
        notify?.(id);
      } catch {
        // Completion is durable even if a consumer callback fails.
      }
    },
    [api, onComplete, onDismiss],
  );
  const closeAfterDismissal = useCallback((id: string) => {
    void saveOutcome(id, "dismiss");
  }, [saveOutcome]);

  const handleNext = useCallback(() => {
    if (!scenario || savingRef.current) return;
    const lastIndex = scenario.steps.length - 1;
    if (stepIndex >= lastIndex) {
      void saveOutcome(scenario.id, "complete");
    } else {
      setStepIndex((n) => n + 1);
    }
  }, [scenario, stepIndex, saveOutcome]);

  const handlePrev = useCallback(() => {
    if (!savingRef.current) setStepIndex((n) => Math.max(0, n - 1));
  }, []);

  // Keyboard wiring — only active while a scenario is shown, not while a modal holds it.
  useEffect(() => {
    if (!scenario || modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && e.target === closeForNowButtonRef.current) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeAfterDismissal(scenario.id);
        return;
      }
      if (e.key === "ArrowRight" || e.key === "Enter") {
        e.preventDefault();
        handleNext();
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        handlePrev();
        return;
      }
      // Numeric jump 1..9 — keyboard-only power-user shortcut. Out-of-range keystrokes (e.g. "5" on a 3-step scenario) are
      // ignored rather than clamped so the tour can't desync from the visible dots.
      if (/^[1-9]$/.test(e.key)) {
        const target = Number.parseInt(e.key, 10) - 1;
        if (!savingRef.current && target >= 0 && target < scenario.steps.length) {
          e.preventDefault();
          setStepIndex(target);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [scenario, modalOpen, handleNext, handlePrev, closeAfterDismissal]);

  // U8 — Interactive auto-advance. When the current step declares a `completionTrigger`, attach a listener that fires
  // `handleNext` the moment the user performs the matching action. This is what makes

  const triggerForStep: CompletionTrigger | undefined =
    scenario?.steps[stepIndex]?.completionTrigger;
  useEffect(() => {
    // A held tour (a modal dialog is over it) must not advance on the user's work in that dialog; the listener is
    // re-attached for the same step when the dialog closes.
    if (!scenario || modalOpen) return;
    if (!triggerForStep || triggerForStep.kind === "manual") return;

    let cleanup: (() => void) | null = null;

    if (triggerForStep.kind === "keypress") {
      const shortcutId = triggerForStep.shortcutId;
      const onKey = (e: KeyboardEvent) => {
        if (e.isComposing) return;
        if (matchesShortcut(shortcutId, e)) handleNext();
      };
      window.addEventListener("keydown", onKey);
      cleanup = () => window.removeEventListener("keydown", onKey);
    } else if (triggerForStep.kind === "input") {
      // Same resolver as the anchor: a trigger selector and an anchor selector name the same control, so two resolvers
      // disagreeing about which tile it lives in would ring one composer and wait on another.
      const selector = triggerForStep.selector;
      const target = firstVisibleMatch(selector);
      if (!target) return;
      const onInput = () => handleNext();
      target.addEventListener("input", onInput);
      cleanup = () => target.removeEventListener("input", onInput);
    } else if (triggerForStep.kind === "click") {
      const selector = triggerForStep.selector;
      const target = firstVisibleMatch(selector);
      if (!target) return;
      const onClick = () => handleNext();
      target.addEventListener("click", onClick);
      cleanup = () => target.removeEventListener("click", onClick);
    }

    return () => {
      if (cleanup) cleanup();
    };
  }, [scenario, stepIndex, triggerForStep, handleNext, modalOpen]);

  const reduceMotion = usePrefersReducedMotion();
  if (!scenario || !currentStep || modalOpen) return null;

  const total = scenario.steps.length;
  const isLast = stepIndex >= total - 1;

  // The ring both rings the anchor and carries the dim, so one value answers
  // for both: until there is a node AND a measurement there is no hole, and the
  // backdrop has to keep painting the dim or the window would flash undimmed
  // for the frame between resolving the anchor and measuring it.
  const ringTarget =
    anchorEl !== null && anchorSize !== null
      ? { el: anchorEl, size: anchorSize }
      : null;

  const titleId = `ave-tour-title-${scenario.id}-${stepIndex}`;
  const bodyId = `ave-tour-body-${scenario.id}-${stepIndex}`;

  const cardChrome: React.CSSProperties = {
    background: "hsl(var(--popover))",
    color: "hsl(var(--popover-foreground))",
    border: "1px solid hsl(var(--primary) / var(--opacity-half))",
    borderRadius: "var(--radius-lg)",
    padding: 20,
    // F5 — under `prefers-reduced-motion: reduce`, drop the soft
    // drop-shadow that "floats" the card; a vestibular-sensitive user
    // still sees the card via the primary border + filled backdrop.
    // Elevation now rides the bundle depth ladder (--shadow-e4) instead
    // of a theme-blind `rgba(0,0,0,.6)` so it re-tints per bundle.
    boxShadow: reduceMotion ? "none" : "var(--shadow-e4)",
  };

  const cardAria = {
    role: "dialog" as const,
    "aria-modal": true,
    "aria-labelledby": titleId,
    "aria-describedby": bodyId,
    "data-testid": TEST_IDS.spotlightTourCard,
    "data-step-index": stepIndex,
  };

  const cardBody = (
    <>
      <div
        className="text-dense"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          color: "hsl(var(--muted-foreground))",
        }}
      >
        <span
          data-testid="spotlight-tour:step-badge"
          className="text-tiny font-bold"
          style={{
            display: "inline-flex",
            width: 18,
            height: 18,
            borderRadius: "9999px",
            alignItems: "center",
            justifyContent: "center",
            background: "hsl(var(--primary))",
            color: "hsl(var(--primary-foreground))",
          }}
        >
          {stepIndex + 1}
        </span>
        <span>
          {stepIndex + 1} / {total} {t("spotlightTour.stepUnit")}
        </span>
      </div>
      <h3
        id={titleId}
        className="mt-2 text-body-sm font-semibold"
        style={{
          letterSpacing: "-0.01em",
        }}
      >
        {currentStep.title}
      </h3>
      <p
        id={bodyId}
        className="mt-1.5 min-h-0 overflow-y-auto text-body-sm leading-relaxed"
        style={{
          color: "hsl(var(--muted-foreground))",
        }}
      >
        {currentStep.body}
      </p>
      {currentStep.keyHint && currentStep.keyHint.length > 0 ? (
        <div
          data-testid="spotlight-tour:key-hints"
          className="mt-2"
          style={{ display: "flex", gap: 6, flexWrap: "wrap" }}
        >
          {currentStep.keyHint.map((id) => shortcutHint(id)).filter((label): label is string => label !== null).map((label) => (
            <Kbd key={label} size="md" aria-label={t("spotlightTour.shortcutAriaLabel", { label })}>
              {label}
            </Kbd>
          ))}
        </div>
      ) : null}
      {failedSaveScenarioId === scenario.id && (
        <div className="mt-4 text-body-sm">
          <p role="alert">{t("spotlightTour.saveFailed")}</p>
          <button
            type="button"
            ref={captureRecoveryButton}
            data-testid="spotlight-tour:close-for-now"
            className="mt-2 underline"
            onClick={() => {
              if (savingRef.current) return;
              dropPendingStart();
              setActiveScenarioId(null);
              onCloseForNow?.(scenario.id);
            }}
          >
            {t("spotlightTour.closeForNow")}
          </button>
        </div>
      )}
      <div
        className="mt-4"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
        }}
      >
        <div
          data-testid="spotlight-tour:dots"
          style={{ display: "flex", gap: 6 }}
        >
          {scenario.steps.map((_, i) => (
            <span
              key={i}
              aria-hidden="true"
              style={{
                display: "inline-block",
                width: 6,
                height: 6,
                borderRadius: "9999px",
                background:
                  i === stepIndex
                    ? "hsl(var(--primary))"
                    : "hsl(var(--muted))",
              }}
            />
          ))}
        </div>
        <button
          type="button"
          data-testid="spotlight-tour:skip"
          onClick={() => closeAfterDismissal(scenario.id)}
          className="ml-auto text-dense"
          style={{
            background: "transparent",
            border: "none",
            color: "hsl(var(--muted-foreground))",
            cursor: "pointer",
          }}
        >
          {t("spotlightTour.skip")}
        </button>
        <button
          type="button"
          data-testid="spotlight-tour:next"
          onClick={handleNext}
          className="text-body-sm"
          style={{
            borderRadius: "var(--radius-md)",
            padding: "6px 12px",
            color: "hsl(var(--primary-foreground))",
            background: "hsl(var(--primary))",
            border: "none",
            cursor: "pointer",
          }}
        >
          {isLast ? t("spotlightTour.complete") : t("spotlightTour.next")}
        </button>
      </div>
    </>
  );

  return (
    <div
      data-testid="spotlight-tour"
      data-scenario-id={scenario.id}
      data-reduce-motion={reduceMotion ? "true" : "false"}
    >
      {/* Backdrop — what catches the dismiss click, over the whole window.

          It paints the dim only when the step has no anchor. With an anchor the
          ring carries the dim in its own outermost shadow layer, which leaves a
          hole exactly over the anchor; painting the same tone here as well would
          double it and dim the anchor back down. The element stays either way,
          because it is the click target and the ring is pointer-transparent.

          The layers sit in the shared `z-50` floating band, ordered by
          mount order like every other overlay there: the tour mounts after the
          whole shell, so it covers the shell, and a dialog portal that opens
          during the tour mounts after the tour and stays reachable above it. */}
      <div
        data-testid="spotlight-tour:backdrop"
        data-dimming={ringTarget ? "false" : "true"}
        onClick={() => closeAfterDismissal(scenario.id)}
        className="z-50"
        style={{
          position: "fixed",
          inset: 0,
          // Matches the shared Dialog overlay ladder (bundle --overlay tone).
          background: ringTarget
            ? "transparent"
            : "hsl(var(--overlay) / var(--opacity-emphatic))",
        }}
      />
      {ringTarget ? (
        /** Portal the ring past overflow and stacking isolation; anchor it to the live target and observe target size without
         * collision nudging. */
        <Popover open>
          <PopoverAnchor virtualRef={{ current: ringTarget.el }} />
          <PopoverContent
            data-testid="spotlight-tour:ring"
            // Decorative: it is the mark made visible, and the marked element is already in the accessibility tree in its own right.
            // `dialog` is what Radix would give it, which would put a phantom blocking surface on screen for the whole tour.
            role="presentation"
            aria-hidden
            key={`ring-${scenario.id}-${stepIndex}`}
            className="ave-tour-ring w-auto border-0 bg-transparent p-0"
            side="bottom"
            align="start"
            avoidCollisions={false}
            sideOffset={-(ringTarget.size.height + RING_INSET_PX)}
            alignOffset={-RING_INSET_PX}
            style={{
              width: ringTarget.size.width + RING_INSET_PX * 2,
              height: ringTarget.size.height + RING_INSET_PX * 2,
            }}
            // A press on the lit anchor hands it the focus rather than
            // dismissing the tour. The ring covers the anchor exactly and the
            // popper keeps it there, so this is the anchor's own hit area
            // without the tour computing a rectangle for it. Focus is all that
            // is forwarded: firing the control underneath — the model picker,
            // the settings entry — would be a side effect of reading the tour,
            // and step 1 needs nothing but the caret in the box.
            onPointerDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              ringTarget.el.focus();
            }}
            // The layer takes no focus of its own and dismisses nothing: Escape and presses outside the anchor belong to the tour's
            // own handlers and to the backdrop, so it declines all four rather than competing for them.
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
            onEscapeKeyDown={(e) => e.preventDefault()}
            onPointerDownOutside={(e) => e.preventDefault()}
            onFocusOutside={(e) => e.preventDefault()}
            onInteractOutside={(e) => e.preventDefault()}
          />
        </Popover>
      ) : null}
      {anchorEl ? (
        <Popover open>
          {/* The anchor is the live element, handed to Radix as a measurable.
              Radix owns side flipping and collision padding from here, so a
              step whose translated copy makes the card taller than the room
              below the anchor flips above it instead of covering it. */}
          <PopoverAnchor virtualRef={{ current: anchorEl }} />
          <PopoverContent
            {...cardAria}
            // Y2 — slide-up + fade entrance keyframe smooths the hand-off
            // into the SpotlightTour so the
            // tour card doesn't pop into place. The shared `ave-anim-slide-up`
            // utility collapses to opacity-only fade under
            // prefers-reduced-motion (styles.css §290).
            className="ave-tour-card ave-anim-slide-up w-auto max-w-[480px]"
            // Step transitions inside the same scenario also benefit from a light re-mount fade — keying the card on the step index
            // gives React a unique key so the animation re-runs on advance.
            key={`${scenario.id}-${stepIndex}`}
            side="bottom"
            align="center"
            sideOffset={12}
            collisionPadding={16}
            // The tour drives its own focus story: a step may ask the user to type into the anchor, so the card must neither take
            // focus when it mounts nor throw focus somewhere on step change.
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
            style={{
              ...cardChrome,
              // Copy long enough to outgrow the room beside the anchor scrolls
              // inside the body instead of running the card off the window
              // edge and taking Skip / Next with it. Radix publishes the room
              // it had to place the card in; the column keeps the step counter
              // and the footer pinned while only the body gives way.
              display: "flex",
              flexDirection: "column",
              maxHeight: "var(--radix-popover-content-available-height)",
              overflow: "hidden",
            }}
          >
            {cardBody}
          </PopoverContent>
        </Popover>
      ) : (
        // No anchor — the selector matched nothing, or the element it names is not rendered in this build. The card centres itself
        // so the narrative stays legible and the tour is never stuck.
        <div
          {...cardAria}
          className="ave-anim-slide-up z-50"
          key={`${scenario.id}-${stepIndex}`}
          style={{
            position: "fixed",
            left: 24,
            right: 24,
            bottom:
              typeof window === "undefined"
                ? 24
                : Math.max(24, Math.floor(window.innerHeight * 0.18)),
            maxWidth: 480,
            marginLeft: "auto",
            marginRight: "auto",
            ...cardChrome,
          }}
        >
          {cardBody}
        </div>
      )}
    </div>
  );
}
