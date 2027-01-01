import { useCallback, useContext, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import {
  ownsOnlyOnboardingBlocker,
  subscribeOnboardingBlockers,
} from "../../../components/ui/modal-presence.js";
import { TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";
import { APPROVAL_HELP_SCENARIO_ID } from "../../../shared/tour-contract.js";
import { ApprovalHelpContext } from "../onboarding/approval-help-context.js";
import { useAutoTip, useFirstVisibleFrame, type AutoTipControls } from "../onboarding/auto-tip.js";
import { windowAttended } from "../onboarding/guide-attention.js";

const INACTIVE_TIP: AutoTipControls = {
  claim: async () => "tips-disabled",
  ackShown: () => {},
  release: () => {},
  revision: 0,
};
const SCROLL_GESTURES = ["wheel", "keydown", "pointerdown"] as const;

function clipsVertically(element: HTMLElement): boolean {
  return /^(auto|scroll|hidden|clip|overlay)$/.test(getComputedStyle(element).overflowY);
}

function verticalScrollBounds(element: HTMLElement) {
  const top = element.getBoundingClientRect().top + element.clientTop;
  return { top, bottom: top + element.clientHeight };
}

/** Each card keeps its own unopened reservation and only spends it when the reason can be read. */
export function useApprovalHelp(
  requestId: string | null,
  blockerOwner: symbol | undefined,
  cardScrollRef?: RefObject<HTMLElement | null>,
) {
  const controls = useContext(ApprovalHelpContext);
  const [, schedule] = useReducer((revision: number) => revision + 1, 0);
  const finishReveal = useRef<((restore: boolean) => void) | undefined>(undefined);
  // Restore the provisional offset before the reservation's unmount cleanup releases it.
  useLayoutEffect(() => () => finishReveal.current?.(true), []);
  const tip = useAutoTip(controls ?? INACTIVE_TIP, schedule);
  const onlyOwnBlocker = () => blockerOwner !== undefined && ownsOnlyOnboardingBlocker(blockerOwner);
  const clear = useSyncExternalStore(subscribeOnboardingBlockers, onlyOwnBlocker, () => false);
  const pageActive = useRef(true);
  const eligible = controls !== null && requestId !== null && clear && pageActive.current && windowAttended();
  const candidate = useRef<{ requestId: string; owner: symbol | undefined } | null>(null);
  const manuallyHandled = useRef<string | null>(null);
  const shown = useRef<string | null>(null);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [scrollDock, setScrollDock] = useState(false);
  const scrollRef = useRef<HTMLElement>(null);
  const footerRef = useRef<HTMLElement>(null);
  const commandRef = useRef<HTMLPreElement>(null);
  const reasonRef = useRef<HTMLParagraphElement>(null);
  const [reasonVisible, setReasonVisible] = useState(false);
  const visibilityConfirmed = useRef(false);
  const userScrolledFor = useRef<string | null>(null);
  const remeasureBeforeAck = useRef<(() => void) | undefined>(undefined);

  const withdraw = useCallback(() => {
    const current = candidate.current;
    candidate.current = null;
    finishReveal.current?.(true);
    tip.abandon();
    if (current && manuallyHandled.current !== current.requestId && shown.current !== current.requestId) {
      setScrollDock(false);
      setOpenFor((open) => open === current.requestId ? null : open);
    }
  }, [tip]);

  useLayoutEffect(() => {
    const refreshAttention = () => {
      if (!windowAttended()) withdraw();
      schedule();
    };
    const handlePageHide = () => {
      pageActive.current = false;
      withdraw();
    };
    const handlePageShow = () => {
      pageActive.current = true;
      refreshAttention();
    };
    document.addEventListener("visibilitychange", refreshAttention);
    window.addEventListener("focus", refreshAttention);
    window.addEventListener("blur", refreshAttention);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);
    return () => {
      document.removeEventListener("visibilitychange", refreshAttention);
      window.removeEventListener("focus", refreshAttention);
      window.removeEventListener("blur", refreshAttention);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, [withdraw]);

  useLayoutEffect(() => {
    const current = candidate.current;
    if (current && (!eligible || current.requestId !== requestId || current.owner !== blockerOwner ||
      manuallyHandled.current === current.requestId)) {
      withdraw();
    }
    if (!eligible || manuallyHandled.current === requestId || shown.current === requestId) return;
    if (tip.reservation() !== undefined) {
      // This layout runs again after the asynchronous claim, against the current request, owner and eligibility.
      setOpenFor(requestId);
    } else if (tip.request(APPROVAL_HELP_SCENARIO_ID)) {
      candidate.current = { requestId, owner: blockerOwner };
      // The answer to the claim comes after the first paint. Opening only then would push the card's content down.
      if (controls?.expectsGrant?.(APPROVAL_HELP_SCENARIO_ID)) setOpenFor(requestId);
    }
  });

  const observedRequestId = eligible && openFor === requestId && tip.reservation() !== undefined ? requestId : null;
  useLayoutEffect(() => {
    visibilityConfirmed.current = false;
    setReasonVisible(false);
    const body = scrollRef.current;
    const command = commandRef.current;
    const reason = reasonRef.current;
    if (observedRequestId === null || !body || !reason) return;

    const card = cardScrollRef?.current;
    const dock = body.closest<HTMLElement>(testIdSelector(TEST_IDS.approvalDock));
    const stickyFooter = scrollDock ? footerRef.current : null;
    const approvalSurface = card ?? dock ?? body;
    const threshold = 0.5;
    const intersects = (entries: IntersectionObserverEntry[]) => {
      const entry = entries.at(-1);
      return entry?.isIntersecting === true && entry.intersectionRatio >= threshold;
    };
    let previous: {
      scrollport: HTMLElement;
      top: number;
      bottom: number;
      reasonTop: number;
      reasonHeight: number;
      commandTop: number | undefined;
      commandBottom: number | undefined;
      maxScrollTop: number;
      userScrollTop: number | undefined;
    } | undefined;
    let revealScroll: { scrollport: HTMLElement; before: number } | undefined;
    let revealInvalidated = false;
    let canAcknowledge = true;
    let disconnectVisibility: (() => void) | undefined;
    const scrollPositions = new Map<HTMLElement, number>();
    const giveUpRevealScroll = () => {
      userScrolledFor.current = observedRequestId;
      clearRevealScroll(false);
    };
    const handleScrollGesture = (event: Event) => {
      const target = event.target;
      // A shared clipping ancestor can also receive events from the composer.
      if ((target instanceof HTMLElement && scrollPositions.has(target)) ||
        (target instanceof Node && approvalSurface.contains(target))) {
        giveUpRevealScroll();
      }
    };
    const handleScroll = (event: Event) => {
      const element = event.currentTarget;
      if (element instanceof HTMLElement && event.target === element && element.scrollTop !== scrollPositions.get(element)) {
        giveUpRevealScroll();
      }
    };
    const removeScrollListeners = (element: HTMLElement) => {
      for (const event of SCROLL_GESTURES) element.removeEventListener(event, handleScrollGesture, true);
      element.removeEventListener("scroll", handleScroll);
      scrollPositions.delete(element);
    };
    const clearRevealScroll = (restore: boolean) => {
      const scroll = revealScroll;
      const unchanged = [...scrollPositions].every(([element, top]) => element.scrollTop === top);
      if (restore && !unchanged) userScrolledFor.current = observedRequestId;
      revealScroll = undefined;
      for (const element of scrollPositions.keys()) removeScrollListeners(element);
      if (restore && unchanged && scroll) scroll.scrollport.scrollTop = scroll.before;
    };
    finishReveal.current = clearRevealScroll;
    const syncScrollListeners = (chain: Set<HTMLElement>) => {
      for (const element of scrollPositions.keys()) {
        if (!chain.has(element)) removeScrollListeners(element);
      }
      for (const element of chain) {
        if (scrollPositions.has(element)) continue;
        scrollPositions.set(element, element.scrollTop);
        for (const event of SCROLL_GESTURES) {
          element.addEventListener(event, handleScrollGesture, { capture: true, passive: true });
        }
        element.addEventListener("scroll", handleScroll, { passive: true });
      }
    };
    const refreshReveal = () => {
      // The evidence body grows to full height in narrow lanes, so overflow can move to the outer card.
      const scrollport = dock && scrollDock ? dock :
        card && card.scrollHeight > card.clientHeight && body.scrollHeight <= body.clientHeight ? card : body;
      if ([...scrollPositions].some(([element, top]) => element.scrollTop !== top)) giveUpRevealScroll();
      if (revealScroll && revealScroll.scrollport !== scrollport) clearRevealScroll(true);
      const bounds = verticalScrollBounds(scrollport);
      let top = Math.max(0, bounds.top);
      let bottom = Math.min(window.innerHeight, bounds.bottom);
      const chain = new Set([body]);
      let aboveScrollport = body === scrollport;
      for (let ancestor = body.parentElement; ancestor && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
        const clips = clipsVertically(ancestor);
        if (clips || ancestor === approvalSurface || ancestor === scrollport) chain.add(ancestor);
        if (ancestor === scrollport) {
          aboveScrollport = true;
          continue;
        }
        if (!aboveScrollport || !clips) continue;
        const clip = verticalScrollBounds(ancestor);
        top = Math.max(top, clip.top);
        bottom = Math.min(bottom, clip.bottom);
      }
      if (stickyFooter) bottom = Math.min(bottom, stickyFooter.getBoundingClientRect().top);
      const reasonBounds = reason.getBoundingClientRect();
      const commandBounds = command?.getBoundingClientRect();
      const { scrollTop } = scrollport;
      const invariantHolds = (!commandBounds || (commandBounds.top >= top && commandBounds.bottom <= bottom)) &&
        Math.min(bottom, reasonBounds.bottom) - Math.max(top, reasonBounds.top) >= reasonBounds.height * threshold;
      if (revealScroll && !invariantHolds) {
        clearRevealScroll(true);
        revealInvalidated = true;
      }
      const userScrolled = userScrolledFor.current === observedRequestId;
      if (!revealInvalidated && !userScrolled) {
        // Scrolling the body cannot change the distance between the command and the reason.
        // Give the dock the overflow if its viewport can hold that span.
        if (dock && scrollport === body && commandBounds && !revealScroll) {
          const requiredHeight = reasonBounds.top + reasonBounds.height * threshold - commandBounds.top;
          if (requiredHeight > body.clientHeight &&
            Math.max(requiredHeight, commandBounds.height) <= Math.min(dock.clientHeight, window.innerHeight)) {
            setScrollDock(true);
            return;
          }
        }
        syncScrollListeners(chain);
      }
      canAcknowledge = !revealInvalidated && invariantHolds;
      if (!canAcknowledge) {
        visibilityConfirmed.current = false;
        setReasonVisible(false);
      }
      const maxScrollTop = Math.max(0, scrollport.scrollHeight - scrollport.clientHeight);
      // Measure in scroll coordinates so a resize notification after our own reveal does not restart it.
      const reasonTop = reasonBounds.top + scrollTop;
      const commandTop = commandBounds && commandBounds.top + scrollTop;
      const commandBottom = commandBounds && commandBounds.bottom + scrollTop;
      const userScrollTop = userScrolled ? scrollTop : undefined;
      if (previous?.scrollport === scrollport && previous.top === top && previous.bottom === bottom &&
        previous.reasonTop === reasonTop && previous.reasonHeight === reasonBounds.height &&
        previous.commandTop === commandTop && previous.commandBottom === commandBottom &&
        previous.maxScrollTop === maxScrollTop && previous.userScrollTop === userScrollTop) return;
      previous = { scrollport, top, bottom, reasonTop, reasonHeight: reasonBounds.height, commandTop, commandBottom, maxScrollTop, userScrollTop };

      disconnectVisibility?.();
      visibilityConfirmed.current = false;
      setReasonVisible(false);
      // Limit the reveal to scroll positions that keep the full command in view.
      const minOffset = Math.ceil(Math.max(-scrollTop, commandBounds ? commandBounds.bottom - bottom : -Infinity));
      const maxOffset = Math.floor(Math.min(maxScrollTop - scrollTop,
        commandBounds ? commandBounds.top - top : Infinity));
      if (!revealScroll && !revealInvalidated && !userScrolled && bottom > top && maxOffset >= minOffset) {
        const preferredOffset = reasonBounds.top < top || reasonBounds.height > bottom - top
          ? reasonBounds.top - top
          : Math.max(0, reasonBounds.bottom - bottom);
        const offset = Math.max(minOffset, Math.min(Math.round(preferredOffset), maxOffset));
        const visibleHeight = Math.min(bottom, reasonBounds.bottom - offset) - Math.max(top, reasonBounds.top - offset);
        if (offset !== 0 && visibleHeight >= reasonBounds.height * threshold) {
          scrollport.scrollTop = scrollTop + offset;
          revealScroll = { scrollport, before: scrollTop };
          scrollPositions.set(scrollport, scrollport.scrollTop);
        }
      }

      let insideScrollport = false;
      let insideWindow = false;
      let observing = true;
      const updateVisibility = () => {
        if (observing) refreshReveal();
        if (!observing) return;
        visibilityConfirmed.current = canAcknowledge && insideScrollport && insideWindow;
        setReasonVisible(visibilityConfirmed.current);
      };
      const scrollObserver = new IntersectionObserver((entries) => {
        insideScrollport = intersects(entries);
        updateVisibility();
      }, { root: scrollport, threshold });
      const windowObserver = new IntersectionObserver((entries) => {
        insideWindow = intersects(entries);
        updateVisibility();
      }, { threshold });
      // A clip can move without resizing. Remeasure when it crosses a visibility boundary.
      const commandObserver = command && new IntersectionObserver(updateVisibility, { threshold: 1 });
      if (command) commandObserver?.observe(command);
      scrollObserver.observe(reason);
      windowObserver.observe(reason);
      disconnectVisibility = () => {
        observing = false;
        scrollObserver.disconnect();
        windowObserver.disconnect();
        commandObserver?.disconnect();
      };
    };

    refreshReveal();
    remeasureBeforeAck.current = refreshReveal;
    const resizeObserver = new ResizeObserver(refreshReveal);
    resizeObserver.observe(body);
    if (command) resizeObserver.observe(command);
    resizeObserver.observe(reason);
    if (stickyFooter) resizeObserver.observe(stickyFooter);
    for (let ancestor = body.parentElement; ancestor && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
      if (ancestor === card || clipsVertically(ancestor)) resizeObserver.observe(ancestor);
    }
    window.addEventListener("resize", refreshReveal);
    return () => {
      remeasureBeforeAck.current = undefined;
      resizeObserver.disconnect();
      window.removeEventListener("resize", refreshReveal);
      disconnectVisibility?.();
      clearRevealScroll(shown.current !== observedRequestId);
      finishReveal.current = undefined;
      visibilityConfirmed.current = false;
    };
  }, [observedRequestId, cardScrollRef, scrollDock]);

  useFirstVisibleFrame(observedRequestId !== null && reasonVisible ? 0 : null, reasonRef, () => {
    remeasureBeforeAck.current?.();
    const current = candidate.current;
    if (!eligible || !visibilityConfirmed.current || !current || current.requestId !== requestId || current.owner !== blockerOwner ||
      !onlyOwnBlocker() || !pageActive.current || !windowAttended()) return;
    candidate.current = null;
    shown.current = requestId;
    finishReveal.current?.(false);
    tip.acknowledge();
    schedule();
  });

  return {
    open: requestId !== null && openFor === requestId,
    setOpen(open: boolean) {
      manuallyHandled.current = requestId;
      candidate.current = null;
      finishReveal.current?.(true);
      tip.abandon();
      setScrollDock(false);
      setOpenFor(open ? requestId : null);
    },
    scrollDock,
    scrollRef,
    footerRef,
    commandRef,
    reasonRef,
  };
}
