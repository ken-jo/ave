/**
 * A progress ring drawn at icon size: a muted track and a filled arc from twelve o'clock. Decorative; the control that
 * shows it carries the accessible name and the numbers.
 */
export function ProgressRingGlyph({ pct, stroke, className = "h-3.5 w-3.5" }: { pct: number; stroke: string; className?: string }) {
  // In the 26-unit view box drawn at icon size (h-3.5): about the stroke weight of the lucide icons beside it.
  const radius = 10;
  const strokeWidth = 2.5;
  const size = 26;
  const cx = size / 2;
  const circumference = 2 * Math.PI * radius;
  const fillOffset = circumference * (1 - Math.min(100, Math.max(0, pct)) / 100);
  return (
    <svg className={className} data-own-size="" viewBox={`0 0 ${size} ${size}`} style={{ transform: "rotate(-90deg)" }} aria-hidden>
      <circle
        cx={cx}
        cy={cx}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        className="text-muted-foreground/(--opacity-muted)"
      />
      <circle
        cx={cx}
        cy={cx}
        r={radius}
        fill="none"
        stroke={stroke}
        strokeWidth={strokeWidth}
        strokeDasharray={circumference}
        strokeDashoffset={fillOffset}
        strokeLinecap="round"
        style={{ transition: "stroke-dashoffset var(--motion-slow) var(--motion-ease-standard)" }}
      />
    </svg>
  );
}
