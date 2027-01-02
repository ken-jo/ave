import { BLOCK_UNITS } from "../../../shared/transcript-blocks.js";
import { markMatch, ProgressiveContent, useContentMatch } from "./ProgressiveContent.js";
import { useLayoutEffect, useMemo, useRef } from "react";
import { ScrollArea } from "../../../components/ui/scroll-area.js";
import { formatToolPayloadValue, shouldConstrainToolPayload } from "../utils/tool-payload-format.js";

/** Pretty, bounded code block for tool input/output. */
export function ToolPayloadBlock({ value, isError = false, result = false, source }: {
  value: unknown; isError?: boolean; result?: boolean; source?: object;
}) {
  const formatted = useMemo(() => formatToolPayloadValue(value), [value]);
  const progressive = formatted.length > BLOCK_UNITS;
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
  const scrollable = useMemo(() => shouldConstrainToolPayload(formatted), [formatted]);
  const pre = (
    <pre
      ref={code}
      className={`max-w-full whitespace-pre-wrap break-words px-2 py-1.5 font-mono text-tiny leading-[1.35rem] [overflow-wrap:anywhere] ${
        isError ? "ave-mark-destructive" : "text-muted-foreground"
      }`}
      data-testid="tool-payload"
    >
      {progressive ? <ProgressiveContent source={source} text={formatted} searchable={result} />
        : markMatch(formatted, 0, formatted.length, match)}
    </pre>
  );
  return (
    <div className="min-w-0 max-w-full rounded bg-muted/(--opacity-stronger) ring-1 ring-border/(--opacity-half)">
      {scrollable ? <ScrollArea className="h-[6.9rem]">{pre}</ScrollArea> : pre}
    </div>
  );
}
