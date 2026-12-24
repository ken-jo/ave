import { refusedFromAfar } from "../utils/main-window-role.js";
import { useEffect, useRef } from "react";
import { countOnboardingBlockers } from "../../../components/ui/modal-presence.js";
import { matchesShortcut } from "./use-shortcuts.js";

/**
 * The guide shortcut (`app.startTour`, rebindable in Shortcuts) opens Getting Started, whether or not its sidebar entry is
 * shown. It stays out of an IME composition and of any drawn decision (a modal, an approval card, a question, a browser
 * prompt) as the onboarding registry counts them, so a card kept in a hidden pane does not hold it. It opens over a drawn
 * Settings view (the guide is a Settings page) and past a Welcome that is waiting off screen. While Welcome's own dialog
 * is up, Welcome answers the shortcut itself (finishing into Getting Started), so the window does not.
 */
export function useGettingStartedShortcut(open: () => void): void {
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || !matchesShortcut("app.startTour", event)) return;
      if (countOnboardingBlockers(["settings", "welcome-pending"]) > 0) return;
      event.preventDefault();
      if (!refusedFromAfar()) openRef.current();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
}
