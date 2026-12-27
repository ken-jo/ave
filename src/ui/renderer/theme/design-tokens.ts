/**
 * Motion steps in milliseconds, the one numeric source for CSS and JS. `instant` is for what must never animate (focus,
 * selection state); `fast` for hover, press-down, small fades and exits; `base` for component enter and short moves;
 * `slow` for panels, promotion, long moves and fills; `stagger` is the per-item delay in a group (at most 4 steps);
 * `loop` is the period of a "working now" loop. Reduced motion collapses every step but `loop` (styles.css).
 */
export const MOTION_MS = { instant: 0, fast: 120, base: 200, slow: 320, stagger: 24, loop: 1200 } as const;

/**
 * Motion curves. `standard` moves on-screen to on-screen and carries every effect (colour, shadow, opacity); `enter` is a
 * strong decelerate for arrivals and press-down; `exit` accelerates out. `spring` is a damped oscillator (zeta 0.8, about
 * 1.5% overshoot, settled within 0.2%) sampled into `linear()`, and is for transforms only: an effect must never overshoot.
 */
export const MOTION_EASE = {
  standard: "cubic-bezier(0.2, 0, 0, 1)",
  enter: "cubic-bezier(0.05, 0.7, 0.1, 1)",
  exit: "cubic-bezier(0.3, 0, 0.8, 0.15)",
  spring: "linear(0, 0.0403, 0.1365, 0.2595, 0.3898, 0.5149, 0.6273, 0.7238, 0.8032, 0.8664, 0.9149, 0.9508, 0.9765, "
    + "0.9938, 1.0049, 1.0113, 1.0144, 1.0152, 1.0145, 1.013, 1.0112, 1.0092, 1.0073, 1.0056, 1.0041, 1.003, 1)",
} as const;

/** How much of a scheme's selection colour `::selection` lays over the ground; the selected text's colour is solved on that wash. */
export const SELECTION_WASH_ALPHA = 0.5;

/** Shared shape, typography and motion values applied before paint and projected to embedded views. */
export const STATIC_DESIGN_TOKENS = {
  "--radius": "0.6rem", "--shape-radius-xs": "0.15rem", "--shape-radius-sm": "0.25rem",
  "--shape-radius-lg": "0.75rem", "--shape-radius-xl": "1rem", "--shape-radius-full": "9999px",
  "--type-size-12": "0.75rem", "--type-size-14": "0.875rem", "--type-size-16": "1rem",
  "--type-size-18": "1.125rem", "--type-size-20": "1.25rem", "--type-size-24": "1.5rem",
  "--type-size-30": "1.875rem", "--type-size-36": "2.25rem",
  "--type-leading-16": "1rem", "--type-leading-18": "1.125rem", "--type-leading-20": "1.25rem",
  "--type-leading-24": "1.5rem", "--type-leading-28": "1.75rem", "--type-leading-32": "2rem",
  "--type-leading-36": "2.25rem", "--type-leading-40": "2.5rem",
  // Dense steps are sized for the default 14px root (1rem = 14px), so they render 10px and 11px there
  // with the 1.5 line height those labels always had, and still follow the user's font-size scale.
  "--type-size-tiny": "0.7142857rem", "--type-leading-tiny": "1.0714286rem",
  "--type-size-dense": "0.7857143rem", "--type-leading-dense": "1.1785714rem",
  "--type-tracking-normal": "0em", "--type-tracking-wide": "0.015em",
  "--type-weight-normal": "400", "--type-weight-medium": "500", "--type-weight-semibold": "600", "--type-weight-bold": "700",
  "--space-1": "0.25rem", "--space-2": "0.5rem", "--space-3": "0.75rem", "--space-4": "1rem",
  "--motion-instant": `${MOTION_MS.instant}ms`, "--motion-fast": `${MOTION_MS.fast}ms`, "--motion-base": `${MOTION_MS.base}ms`,
  "--motion-slow": `${MOTION_MS.slow}ms`, "--motion-stagger": `${MOTION_MS.stagger}ms`, "--motion-loop": `${MOTION_MS.loop}ms`,
  "--motion-ease-standard": MOTION_EASE.standard, "--motion-ease-out": MOTION_EASE.enter,
  "--motion-ease-in": MOTION_EASE.exit, "--motion-ease-spring": MOTION_EASE.spring,
  "--border-width": "1px", "--selection-wash-alpha": String(SELECTION_WASH_ALPHA),
  "--shadow-sm-offsets": "0 1px 2px", "--shadow-md-offsets": "0 4px 12px",
  "--shadow-lg-offsets": "0 8px 24px", "--shadow-xl-offsets": "0 16px 48px",
} as const;
