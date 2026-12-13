import { useEffect, useRef } from "react";
import { BLOCKING_SURFACE_SELECTOR } from "../../../shared/test-ids.js";
import { matchesShortcut } from "./use-shortcuts.js";

/**
 * The guide shortcut (`app.startTour`, rebindable in Shortcuts) opens Getting Started, whether or not its sidebar entry is
 * shown. It stays out of an IME composition and of another modal, approval card or question.
 */
export function useGettingStartedShortcut(open: () => void): void {
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || !matchesShortcut("app.startTour", event)) return;
      if (document.querySelector(BLOCKING_SURFACE_SELECTOR)) return;
      event.preventDefault();
      openRef.current();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
}
