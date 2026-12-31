import { useLayoutEffect, useState, type ReactElement, type RefObject } from "react";

/** From this length on an answer is split into sections, and one that finishes keeps them. */
export const LONG_ANSWER_CHARS = 4_096;
/** Blocks given back to normal layout in one frame. */
const BLOCKS_PER_FRAME = 40;

interface Block { name: string; height: number }
/** What a card has drawn of its answer. */
export interface KeptAnswer {
  text: string;
  sections: readonly { text: string; element: ReactElement }[];
  /** The answer was drawn by the card of its running turn, which this one replaces. */
  taken: boolean;
  /** How tall that card's blocks were on the page. */
  blocks?: readonly Block[];
}
/** Answers that are being written now. One leaves as soon as its card is gone, after the card that replaces it is on the page. */
const running = new Set<KeptAnswer>();

const blocksOf = (body: HTMLElement) => Array.from(body.children) as HTMLElement[];

function takeRunning(text: string): KeptAnswer | undefined {
  if (text.length < LONG_ANSWER_CHARS) return undefined;
  for (const answer of running) if (answer.text.length >= LONG_ANSWER_CHARS && text.startsWith(answer.text)) return answer;
  return undefined;
}

function edgeOf(block: HTMLElement): number {
  const css = getComputedStyle(block);
  return [css.paddingTop, css.paddingBottom, css.borderTopWidth, css.borderBottomWidth].reduce((sum, edge) => sum + (parseFloat(edge) || 0), 0);
}

/** Name and content height of each block. Only for a page that is laid out: on a new one this would lay out the whole answer. */
function measureBlocks(body: HTMLElement): Block[] {
  const edges = new Map<string, number>();
  return blocksOf(body).map((block) => {
    const kind = `${block.nodeName} ${block.className}`;
    const edge = edges.get(kind) ?? edgeOf(block);
    edges.set(kind, edge);
    return { name: block.nodeName, height: Math.max(0, block.getBoundingClientRect().height - edge) };
  });
}

/** Let the browser skip the blocks off screen in the first layout, at the height they had, and give them back over the next frames. */
function skipOffScreen(body: HTMLElement, known: readonly Block[]): () => void {
  // The last text can have come with the finish: the blocks before it are as tall as they were.
  const all = blocksOf(body);
  const end = all.findIndex((block, i) => i >= known.length - 1 || block.nodeName !== known[i].name);
  const blocks = end < 0 ? all : all.slice(0, end);
  blocks.forEach((block, i) => {
    block.style.containIntrinsicBlockSize = `${known[i].height}px`;
    block.style.contentVisibility = "auto";
  });
  let left = blocks.length;
  let frame = 0;
  const release = (count: number) => {
    for (const block of blocks.slice(Math.max(0, left - count), left)) {
      block.style.removeProperty("content-visibility");
      block.style.removeProperty("contain-intrinsic-block-size");
      if (!block.getAttribute("style")) block.removeAttribute("style");
    }
    left = Math.max(0, left - count);
  };
  const next = () => {
    release(BLOCKS_PER_FRAME);
    if (left > 0) frame = requestAnimationFrame(next);
  };
  frame = requestAnimationFrame(next);
  return () => {
    cancelAnimationFrame(frame);
    release(left);
  };
}

/** An answer that finishes moves out of the work group into a row of its own, which React builds anew. The new card takes over
 * what the old one drew, so a long text is not parsed and laid out as a whole again in the frame that ends the turn. */
export function useKeptAnswer(text: string, streaming: boolean, body: RefObject<HTMLElement | null>): KeptAnswer {
  const [from] = useState(() => (streaming ? undefined : takeRunning(text)));
  const [own] = useState<KeptAnswer>(() => ({ text, sections: from?.sections ?? [], taken: from !== undefined }));
  useLayoutEffect(() => {
    own.text = text;
    if (streaming) running.add(own);
    else running.delete(own);
  }, [own, text, streaming]);
  useLayoutEffect(() => () => {
    if (!running.has(own)) return;
    // The page still shows this card, laid out, so the heights cost no layout.
    if (body.current && own.text.length >= LONG_ANSWER_CHARS) own.blocks = measureBlocks(body.current);
    queueMicrotask(() => running.delete(own));
  }, [own, body]);
  useLayoutEffect(() => {
    if (!from?.blocks || !body.current) return undefined;
    const release = skipOffScreen(body.current, from.blocks);
    from.blocks = undefined;
    return release;
  }, [from, body]);
  return own;
}
