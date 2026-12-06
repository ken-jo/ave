/**
 * One line of text that may not fit: it ends in an ellipsis and carries the whole text as its tooltip. Text never scrolls
 * on its own — a moving line is a loop, and loops are reserved for "working now" (docs/DESIGN.md, Motion R6).
 */
export function TruncatedText({
  text,
  className,
  "data-testid": testId,
}: {
  text: string;
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <span className={["block min-w-0 truncate", className].filter(Boolean).join(" ")} title={text} data-testid={testId}>
      {text}
    </span>
  );
}
