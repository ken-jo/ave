import { createContext, Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { blockEnd } from "../../../shared/transcript-blocks.js";
import { contentMatch } from "../state/transcript-find.js";
import { unshownText } from "../state/transcript-selection.js";

// Only the number of revealed blocks survives eviction. Weak keys keep
// replaced entries and payloads out of the view's retained state.
export const ProgressiveBlocksContext = createContext<WeakMap<object, number> | undefined>(undefined);

export const ContentSearchContext = createContext<{ query?: string; sensitive?: boolean } | undefined>(undefined);

// Match against the entire display text. Searching each progressive block
// separately would lose matches across block edges.
export function useContentMatch(text: string, enabled = true) {
  const search = useContext(ContentSearchContext);
  const query = enabled ? search?.query : undefined;
  const sensitive = search?.sensitive;
  return useMemo(() => query ? contentMatch(text, query, sensitive) : undefined, [query, sensitive, text]);
}

export function markMatch(text: string, start: number, end: number, match?: { start: number; end: number }) {
  if (!match || match.end <= start || match.start >= end) return text.slice(start, end);
  const from = Math.max(start, match.start);
  const to = Math.min(end, match.end);
  return <>{text.slice(start, from)}<mark data-transcript-hit="">{text.slice(from, to)}</mark>{text.slice(to, end)}</>;
}

// Render source as source. Independent Markdown parsers cannot share a list,
// footnote definition or fence across arbitrary block boundaries.
export function ProgressiveContent({ text, source, searchable = false }: {
  text: string;
  source?: object;
  searchable?: boolean;
}) {
  const match = useContentMatch(text, searchable);
  const progress = useContext(ProgressiveBlocksContext);
  const [localBlocks, setLocalBlocks] = useState(1);
  const blocks = source && progress ? progress.get(source) ?? 1 : localBlocks;
  const showBlocks = useCallback((count: number) => {
    if (source) progress?.set(source, count);
    setLocalBlocks(count);
  }, [source, progress]);
  const edges = useMemo(() => {
    const ends = [0];
    for (let end = 0; end < text.length && (ends.length <= blocks || end < (match?.end ?? 0));) {
      end = blockEnd(text, end);
      ends.push(end);
    }
    return ends;
  }, [text, blocks, match]);
  const shown = edges.length - 1;
  const end = edges[shown];
  const more = end < text.length;
  // What a find match opened stays open when find closes, so the reading position holds.
  useLayoutEffect(() => { if (shown > blocks) showBlocks(shown); }, [shown, blocks, showBlocks]);
  const sentinel = useRef<HTMLSpanElement>(null);
  const rest = useRef<HTMLSpanElement>(null);
  // An observer reports a sentinel that stays in view only once, so every block gets a new one.
  useEffect(() => {
    const node = sentinel.current;
    if (!more || !node) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      showBlocks(shown + 1);
    }, { root: node.closest("[data-radix-scroll-area-viewport],.overflow-y-auto"), rootMargin: "600px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [more, shown, showBlocks]);
  // A selection across the result covers its whole text, so a copy puts in what is not shown yet.
  useLayoutEffect(() => {
    const node = rest.current;
    if (!more || !node) return;
    unshownText.set(node, text.slice(end));
    const clear = () => { node.textContent = ""; };
    const fill = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.containsNode(node, true)) return;
      node.textContent = text.slice(end);
      setTimeout(clear, 0);
    };
    window.addEventListener("copy", fill, true);
    return () => { window.removeEventListener("copy", fill, true); clear(); };
  }, [more, text, end]);
  return <>
    <span className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
      {/* One text node per block: growing a shared node would drop a selection inside it. */}
      {edges.slice(1).map((to, i) => <Fragment key={edges[i]}>{markMatch(text, edges[i], to, match)}</Fragment>)}
      {more && <span ref={rest} aria-hidden="true" />}
    </span>
    {more && <span ref={sentinel} data-transcript-more="" aria-hidden="true" className="block h-px" />}
  </>;
}
