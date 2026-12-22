import { BLOCK_UNITS } from "../../../shared/transcript-blocks.js";
import { ProgressiveContent, useContentMatch } from "./LargeContentDialog.js";
import { useLayoutEffect, useMemo, useRef } from "react";
import { ScrollArea } from "../../../components/ui/scroll-area.js";
import { formatToolPayloadValue } from "../utils/tool-payload-format.js";

/** Pretty, bounded code block for tool input/output. */
export function ToolPayloadBlock({ value, isError = false, result = false, source }: {
  value: unknown; isError?: boolean; result?: boolean; source?: object;
}) {
  const formatted = useMemo(() => formatToolPayloadValue(value), [value]);
  const progressive = formatted.length > BLOCK_UNITS && window.ave?.env?.transcriptWindow;
  const match = useContentMatch(formatted, result);
  const code = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    if (!match) return;
    const node = code.current?.querySelector("[data-transcript-hit]");
    const viewport = node?.closest<HTMLElement>("[data-radix-scroll-area-viewport]");
    if (node && viewport?.closest('[role="log"]')) {
      viewport.scrollTop += node.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    }
  }, [match]);
  const scrollable = shouldConstrainPayload(formatted);
  const pre = (
    <pre
      ref={code}
      className={`max-w-full whitespace-pre-wrap break-words px-2 py-1.5 font-mono text-tiny leading-[1.35rem] [overflow-wrap:anywhere] ${
        isError ? "text-destructive" : "text-muted-foreground"
      }`}
      data-testid="tool-payload"
    >
      {progressive ? <ProgressiveContent source={source} text={formatted} searchable={result} />
        : match ? <>{formatted.slice(0, match.start)}<mark data-transcript-hit="">{formatted.slice(match.start, match.end)}</mark>{formatted.slice(match.end)}</> : formatted}
    </pre>
  );
  return (
    <div className="min-w-0 max-w-full rounded bg-muted/(--opacity-stronger) ring-1 ring-border/(--opacity-half)">
      {scrollable ? <ScrollArea className="h-[6.9rem]">{pre}</ScrollArea> : pre}
    </div>
  );
}

function shouldConstrainPayload(value: string): boolean {
  const lines = value.split("\n");
  // Long JSON/XML/RSS strings often wrap visually into many rows without containing newline characters. Approximate wrapped
  // rows so every tool input/output follows the same "about 5 visible lines" rule.
  const estimatedVisualLines = lines.reduce(
    (sum, line) => sum + Math.max(1, Math.ceil(line.length / 96)),
    0,
  );
  return estimatedVisualLines > 5;
}
