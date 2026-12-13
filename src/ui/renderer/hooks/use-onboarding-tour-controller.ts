import { useCallback, useEffect, useRef, useState } from "react";
import type { getApi } from "../api-client.js";
import { useTranslation } from "../../../i18n/react.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../shared/first-boot-tour.js";
import { BLOCKING_SURFACE_SELECTOR, TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";
import { useModalOpen } from "../../../components/ui/modal-presence.js";
import { matchesShortcut } from "./use-shortcuts.js";

type Api = ReturnType<typeof getApi>;

export interface UseOnboardingTourControllerResult {
  onTourComplete: (scenarioId: string) => void;
  onTourClose: (scenarioId: string) => void;
  /** Probes and stores the currently active provider-key state. */
  checkApiKey: () => Promise<boolean>;
  /** Null only while the initial key probe is in progress. */
  effectiveHasApiKey: boolean | null;
  documentEngineOnboardingOpen: boolean;
  dismissDocumentEngineOnboarding: () => void;
}

const PROPOSAL_BLOCKER_SELECTOR = `${BLOCKING_SURFACE_SELECTOR}, ${testIdSelector(TEST_IDS.spotlightTourCard)}`;

export function useOnboardingTourController(
  api: Api,
): UseOnboardingTourControllerResult {
  const { locale } = useTranslation();
  const modalOpen = useModalOpen();
  const [hasApiKey, setHasApiKey] = useState<boolean | null>(null);
  const [canRequestProposals, setCanRequestProposals] = useState(false);
  const [documentEngineOnboardingOpen, setDocumentEngineOnboardingOpen] = useState(false);
  const welcomeRef = useRef<"auto" | "closed" | null>(null);
  const proposalsRequestedRef = useRef(false);

  const checkApiKey = useCallback(async () => {
    const hasKey = await api.hasApiKey();
    setHasApiKey(hasKey);
    return hasKey;
  }, [api]);

  useEffect(() => {
    void checkApiKey().catch(() => undefined);
  }, [checkApiKey]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await api.tour.getState();
        if (cancelled || !result.ok) return;
        if (result.decision.releaseProposals) setCanRequestProposals(true);
        if (!result.decision.autoWelcome || welcomeRef.current !== null) return;

        // The start event can arrive before the invoke resolves.
        welcomeRef.current = "auto";
        const started = await api.tour.start(FIRST_BOOT_SCENARIO_ID);
        if (!started.ok && welcomeRef.current === "auto") welcomeRef.current = null;
      } catch {
        if (welcomeRef.current === "auto") welcomeRef.current = null;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api]);

  const onTourClose = useCallback((scenarioId: string) => {
    if (scenarioId !== FIRST_BOOT_SCENARIO_ID) return;
    welcomeRef.current = "closed";
    setCanRequestProposals(true);
  }, []);

  const onTourComplete = useCallback((scenarioId: string) => {
    if (scenarioId === FIRST_BOOT_SCENARIO_ID && welcomeRef.current === "auto") {
      setDocumentEngineOnboardingOpen(true);
    }
    onTourClose(scenarioId);
  }, [onTourClose]);

  useEffect(() => {
    if (!canRequestProposals || modalOpen || proposalsRequestedRef.current) return;
    const requestWhenClear = () => {
      if (document.querySelector(PROPOSAL_BLOCKER_SELECTOR)) return;
      proposalsRequestedRef.current = true;
      observer.disconnect();
      void api.onboarding.listPending(locale).catch(() => undefined);
    };
    const observer = new MutationObserver(requestWhenClear);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "data-testid", "role"],
    });
    requestWhenClear();
    return () => observer.disconnect();
  }, [api, canRequestProposals, locale, modalOpen]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || !matchesShortcut("app.startTour", event)) return;
      if (
        document.querySelector(
          BLOCKING_SURFACE_SELECTOR,
        )
      ) {
        return;
      }
      event.preventDefault();
      void api.tour.start(FIRST_BOOT_SCENARIO_ID);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [api]);

  const dismissDocumentEngineOnboarding = useCallback(() => setDocumentEngineOnboardingOpen(false), []);

  return {
    onTourComplete,
    onTourClose,
    checkApiKey,
    effectiveHasApiKey: hasApiKey,
    documentEngineOnboardingOpen,
    dismissDocumentEngineOnboarding,
  };
}
