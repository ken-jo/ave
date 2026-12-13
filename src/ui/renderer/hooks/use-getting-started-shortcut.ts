import { useEffect, useRef } from "react";
import { BLOCKING_SURFACE_SELECTOR, TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";
import { matchesShortcut } from "./use-shortcuts.js";

/**
 * The guide shortcut (`app.startTour`, rebindable in Shortcuts) opens Getting Started, whether or not its sidebar entry is
 * shown. It stays out of an IME composition and of another modal, approval card or question. While Welcome is open it
 * answers the shortcut itself (finishing into Getting Started), so the window does not open the guide behind it.
 */
const WELCOME_SELECTOR = testIdSelector(TEST_IDS.welcomeDialog);

export function useGettingStartedShortcut(open: () => void): void {
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || !matchesShortcut("app.startTour", event)) return;
      if (document.querySelector(BLOCKING_SURFACE_SELECTOR) || document.querySelector(WELCOME_SELECTOR)) return;
      event.preventDefault();
      openRef.current();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
}
