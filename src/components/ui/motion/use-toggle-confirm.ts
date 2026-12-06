import { useState } from "react";

/**
 * The confirm pulse for a toggle the user flipped (star, pin, thumbs, copy check): true while `on` holds after it changed
 * during this owner's life. A value that is already on when the owner mounts (a restored star, a pinned session) is state,
 * not a toggle, so it never pulses (docs/DESIGN.md, Motion R2).
 */
export function useToggleConfirm(on: boolean): boolean {
  const [initial] = useState(on);
  const [toggled, setToggled] = useState(false);
  if (!toggled && on !== initial) setToggled(true);
  return on && (toggled || on !== initial);
}

/** The class that plays the confirm pulse; it is gated on the motion-ready root and off under reduced motion. */
export const CONFIRM_CLASS = "ave-anim-confirm";
