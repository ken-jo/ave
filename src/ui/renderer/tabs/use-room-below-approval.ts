import { useLayoutEffect, useRef, useState } from "react";
import { TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";

const GAP = 8;

/**
 * How much room a list needs above it so that it starts below the approval card floating over the page; 0 without one. The card may cover
 * the page, but what ends a connection or a job must stay in reach while it waits. The ref goes on an element of this height above the list:
 * a growing neighbour, unlike padding, lets the browser keep the position of a scrolled list. The page also scrolls a control that takes
 * the focus to below the card, not under it.
 */
export function useRoomBelowApproval() {
  const ref = useRef<HTMLDivElement | null>(null);
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    const spacer = ref.current;
    const scope = spacer?.closest<HTMLElement>("[data-approval-scope]");
    if (!spacer || !scope) return undefined;
    const page = spacer.closest<HTMLElement>(".ave-settings-scroll");
    let watched: Element | null = null;
    const measure = () => {
      const card = scope.querySelector<HTMLElement>(testIdSelector(TEST_IDS.approvalLaneCard));
      if (card !== watched) {
        if (watched) resizes?.unobserve(watched);
        if (card) resizes?.observe(card);
        watched = card;
      }
      const cardBottom = card?.getBoundingClientRect().bottom ?? 0;
      const scrolled = page?.scrollTop ?? 0;
      if (page) page.style.scrollPaddingTop = card ? `${Math.max(0, Math.ceil(cardBottom + GAP - page.getBoundingClientRect().top))}px` : "";
      setRoom(card ? Math.max(0, Math.ceil(cardBottom + GAP - spacer.getBoundingClientRect().top - scrolled)) : 0);
    };
    const resizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    const mutations = new MutationObserver(measure);
    mutations.observe(scope, { childList: true, subtree: true });
    resizes?.observe(scope);
    measure();
    return () => {
      mutations.disconnect();
      resizes?.disconnect();
      if (page) page.style.scrollPaddingTop = "";
    };
  }, []);
  return { ref, room };
}
