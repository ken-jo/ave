import { isModalOpen, subscribeModalPresence } from "../../../components/ui/modal-presence.js";
import { BLOCKING_SURFACE_SELECTOR, TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";

const PROPOSAL_BLOCKER_SELECTOR = [
  BLOCKING_SURFACE_SELECTOR,
  testIdSelector(TEST_IDS.approvalLaneCard),
  testIdSelector(TEST_IDS.spotlightTourCard),
  `${testIdSelector(TEST_IDS.mainPaneShell)}[data-view="settings"]`,
].join(", ");

export function isProposalUiClear(): boolean {
  return !isModalOpen() && document.querySelector(PROPOSAL_BLOCKER_SELECTOR) === null;
}

export function observeProposalUiChanges(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-state", "data-testid", "data-view", "role"],
  });
  let observing = true;
  const unsubscribe = subscribeModalPresence(() => queueMicrotask(() => {
    if (observing) onChange();
  }));
  return () => {
    observing = false;
    observer.disconnect();
    unsubscribe();
  };
}
