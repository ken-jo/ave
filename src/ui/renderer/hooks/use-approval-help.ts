import { useCallback, useContext, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import {
  ownsOnlyOnboardingBlocker,
  subscribeOnboardingBlockers,
} from "../../../components/ui/modal-presence.js";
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

/** Each card keeps its own unopened reservation and only spends it when the reason can be read. */
export function useApprovalHelp(
  requestId: string | null,
  blockerOwner: symbol | undefined,
  cardScrollRef?: RefObject<HTMLElement | null>,
) {
  const controls = useContext(ApprovalHelpContext);
  const [, schedule] = useReducer((revision: number) => revision + 1, 0);
  const tip = useAutoTip(controls ?? INACTIVE_TIP, schedule);
  const onlyOwnBlocker = () => blockerOwner !== undefined && ownsOnlyOnboardingBlocker(blockerOwner);
  const clear = useSyncExternalStore(subscribeOnboardingBlockers, onlyOwnBlocker, () => false);
  const pageActive = useRef(true);
  const eligible = controls !== null && requestId !== null && clear && pageActive.current && windowAttended();
  const candidate = useRef<{ requestId: string; owner: symbol | undefined } | null>(null);
  const manuallyHandled = useRef<string | null>(null);
  const shown = useRef<string | null>(null);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const scrollRef = useRef<HTMLElement>(null);
  const reasonRef = useRef<HTMLParagraphElement>(null);
  const [reasonVisible, setReasonVisible] = useState(false);

  const withdraw = useCallback(() => {
    const current = candidate.current;
    candidate.current = null;
    tip.abandon();
    if (current && manuallyHandled.current !== current.requestId && shown.current !== current.requestId) {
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
    }
  });

  const observedRequestId = eligible && openFor === requestId && tip.reservation() !== undefined ? requestId : null;
  useLayoutEffect(() => {
    setReasonVisible(false);
    const body = scrollRef.current;
    const reason = reasonRef.current;
    if (observedRequestId === null || !body || !reason) return;

    // A narrow floating card lets its evidence body grow to its full height.
    // In that layout the outer card owns the overflow.
    const card = cardScrollRef?.current;
    const scrollport = card && card.scrollHeight > card.clientHeight && body.scrollHeight <= body.clientHeight
      ? card
      : body;

    // Move only the card's scrollport. Scrolling the reason into view through
    // its ancestors could also move the conversation or window.
    const reasonBounds = reason.getBoundingClientRect();
    const scrollTopEdge = scrollport.getBoundingClientRect().top + scrollport.clientTop;
    const scrollBottomEdge = scrollTopEdge + scrollport.clientHeight;
    if (reasonBounds.top < scrollTopEdge || reasonBounds.height > scrollport.clientHeight) {
      scrollport.scrollTop += reasonBounds.top - scrollTopEdge;
    } else if (reasonBounds.bottom > scrollBottomEdge) {
      scrollport.scrollTop += reasonBounds.bottom - scrollBottomEdge;
    }

    const threshold = 0.5;
    let insideScrollport = false;
    let insideWindow = false;
    const intersects = (entries: IntersectionObserverEntry[]) => {
      const entry = entries.at(-1);
      return entry?.isIntersecting === true && entry.intersectionRatio >= threshold;
    };
    const scrollObserver = new IntersectionObserver((entries) => {
      insideScrollport = intersects(entries);
      setReasonVisible(insideScrollport && insideWindow);
    }, { root: scrollport, threshold });
    const windowObserver = new IntersectionObserver((entries) => {
      insideWindow = intersects(entries);
      setReasonVisible(insideScrollport && insideWindow);
    }, { threshold });
    scrollObserver.observe(reason);
    windowObserver.observe(reason);
    return () => {
      scrollObserver.disconnect();
      windowObserver.disconnect();
    };
  }, [observedRequestId, cardScrollRef]);

  useFirstVisibleFrame(observedRequestId !== null && reasonVisible ? 0 : null, reasonRef, () => {
    const current = candidate.current;
    if (!eligible || !reasonVisible || !current || current.requestId !== requestId || current.owner !== blockerOwner ||
      !onlyOwnBlocker() || !pageActive.current || !windowAttended()) return;
    candidate.current = null;
    shown.current = requestId;
    tip.acknowledge();
    schedule();
  });

  return {
    open: requestId !== null && openFor === requestId,
    setOpen(open: boolean) {
      manuallyHandled.current = requestId;
      candidate.current = null;
      tip.abandon();
      setOpenFor(open ? requestId : null);
    },
    scrollRef,
    reasonRef,
  };
}
