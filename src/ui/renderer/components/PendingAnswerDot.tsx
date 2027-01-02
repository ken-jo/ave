import { useTranslation } from "../../../i18n/react.js";

/** Where a status dot sits. `control`: the top-right corner of the button it marks. `mark`: the top-right corner of an
 * identity mark's square (the agent status slot). `inline`: in the flow, after what it marks. */
export type StatusDotPlacement = "control" | "mark" | "inline";

const PLACEMENT_CLASS: Record<StatusDotPlacement, string> = {
  control: "pointer-events-none absolute right-0.5 top-0.5",
  // Never takes the pointer: it overhangs the square, and a row's hover control (the sidebar's pin) lives under that corner.
  // The slot's square carries the state as its tooltip instead.
  mark: "pointer-events-none absolute -right-1 -top-1",
  inline: "",
};

/** "Needs you" (docs/DESIGN.md, Signal): the signal graphic with its dot ring, a soft wash and never a ring edge, so the
 * dot cannot read as the focus outline. The fill is the graphic colour, which glass swaps for its own 3:1 magenta. */
const SIGNAL_DOT_CLASS = "bg-signal-fill shadow-(--signal-dot-ring)";
/** Every other state: its semantic tone, cut out of what it overhangs by a ring of the surface colour. */
const STATUS_DOT_RING = "ring-2 ring-card";

/** What a signal dot says it needs; the label names the same need in words. */
export type SignalNeed = "answer" | "terminal";

/** The one dot every attention and status badge draws: one size, one semantic tone. What it means is the caller's — the
 * tone and the label naming it travel together. `signal` is "needs you" and only that; it carries `data-signal`. */
export function StatusDot({
  tone,
  label,
  title = label,
  testId,
  placement,
}: {
  /** `{ signal }` for an item that needs you, or a background utility on a semantic token (`bg-destructive-fill`, ...). */
  tone: { signal: SignalNeed } | `bg-${string}`;
  /** The state's name, read by assistive tech. */
  label: string;
  /** The tooltip; the label unless the caller has more to say (a terminal's notification text). */
  title?: string;
  testId: string;
  placement: StatusDotPlacement;
}) {
  const signal = typeof tone === "object" ? tone.signal : undefined;
  return (
    <span
      role="img"
      aria-label={label}
      title={title}
      data-testid={testId}
      data-signal={signal}
      className={[
        "block h-[9px] w-[9px] shrink-0 rounded-full",
        typeof tone === "object" ? SIGNAL_DOT_CLASS : `${tone} ${STATUS_DOT_RING}`,
        PLACEMENT_CLASS[placement],
      ]
        .filter(Boolean)
        .join(" ")}
    />
  );
}

/** pendingAnswers decides attention ownership; this component only draws the shared "needs you" dot. */
export function PendingAnswerDot({
  testId,
  inline = false,
  placement,
}: {
  testId: string;
  inline?: boolean;
  /** Overrides `inline`; the agent status slot passes `mark`. */
  placement?: StatusDotPlacement;
}) {
  const { t } = useTranslation();
  return (
    <StatusDot
      tone={{ signal: "answer" }}
      label={t("pendingAnswerDot.label")}
      testId={testId}
      placement={placement ?? (inline ? "inline" : "control")}
    />
  );
}
