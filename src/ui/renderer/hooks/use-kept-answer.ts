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
  const release = (some: readonly HTMLElement[]) => {
    for (const block of some) {
      block.style.removeProperty("content-visibility");
      block.style.removeProperty("contain-intrinsic-block-size");
      if (!block.getAttribute("style")) block.removeAttribute("style");
    }
  };
  // Containment keeps the margins of a list or quote inside it. The blocks around the ones on screen get their final layout before the first paint.
  const scroller = body.closest("[data-radix-scroll-area-viewport]");
  const view = scroller?.getBoundingClientRect();
  const near = view ? blocks.filter((block) => {
    const { top, bottom } = block.getBoundingClientRect();
    return bottom > view.top - view.height && top < view.bottom + view.height;
  }) : [];
  release(near);
  const settled = new Set(near);
  const left = blocks.filter((block) => !settled.has(block));
  let frame = 0;
  const selected = () => window.getSelection()?.isCollapsed === false;
  const giveBack = (count: number) => {
    // The row is a little wider than the group: a text above that wraps differently must not move the line being read.
    const edge = scroller?.getBoundingClientRect().top ?? 0;
    // A selection draws the blocks it covers while they are still contained, a little taller. That goes away here by itself.
    const line = selected() ? undefined : scroller && all.find((block) => block.getBoundingClientRect().bottom > edge);
    const top = line?.getBoundingClientRect().top ?? 0;
    release(left.splice(-count));
    const moved = line ? line.getBoundingClientRect().top - top : 0;
    if (scroller && moved) scroller.scrollTop += moved;
  };
  const next = () => {
    giveBack(BLOCKS_PER_FRAME);
    if (left.length > 0) frame = requestAnimationFrame(next);
    else stop();
  };
  // A formatted copy takes the styles of the page along, and a selection can cover any block.
  const finish = () => {
    giveBack(left.length);
    stop();
  };
  const select = () => {
    if (selected()) finish();
  };
  const stop = () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("copy", finish, true);
    document.removeEventListener("selectionchange", select);
  };
  if (left.length > 0) {
    frame = requestAnimationFrame(next);
    window.addEventListener("copy", finish, true);
    document.addEventListener("selectionchange", select);
  }
  return () => {
    stop();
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
