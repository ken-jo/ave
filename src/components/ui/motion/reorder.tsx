import { Component, createRef, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { isMotionReady } from "./motion-ready.js";
import { prefersReducedMotion, timing, type MotionStep } from "./motion-tokens.js";

/**
 * FLIP list motion (docs/DESIGN.md, Motion row 7). Children mark their moving node with `data-flip-id` (see
 * `flipItem()`). Right before React mutates the DOM the list measures every item; after the commit it measures again and
 * plays each moved item from its old rect to its new one with a transform that leaves nothing behind (`fill: "none"`).
 * The old rect is read through any in-flight transform, so an interrupted move restarts from where the item visibly is.
 *
 * - The first population, and every population after `scopeKey` changes, is still: only later changes move.
 * - Entering items rise in after a stagger of at most four steps.
 * - Leaving items stay as `inert`, `aria-hidden` ghosts at their old place while they exit, marked
 *   `data-motion-exiting` so a locator never matches them twice.
 * - Only items whose old or new rect meets the viewport move, at most 40; a bigger change snaps.
 * - Nothing moves under reduced motion or before the motion gate opens.
 */
const FLIP_ID = "data-flip-id";
const EXITING = "data-motion-exiting";
const MAX_MOVING = 40;
/** A move this far or shorter takes the base step; a longer one takes the slow step. */
const SHORT_MOVE_PX = 120;
const FLIP_ANIMATION = "ave-flip";
const ENTER_ANIMATION = "ave-flip-enter";
/** The rest of an enter's fade, resumed when a new update interrupts the enter. */
const FADE_ANIMATION = "ave-flip-fade";
/** A plate slide longer than this takes the slow step. */
const LONG_SLIDE_PX = 240;

type Snapshot = { root: DOMRect; items: Map<string, { node: HTMLElement; rect: DOMRect }> };

export function flipItem(id: string): { "data-flip-id": string } {
  return { [FLIP_ID]: id } as { "data-flip-id": string };
}

function meetsViewport(rect: DOMRect, win: Window): boolean {
  return rect.bottom >= 0 && rect.right >= 0 && rect.top <= win.innerHeight && rect.left <= win.innerWidth;
}

function items(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(`[${FLIP_ID}]`)].filter((node) => !node.hasAttribute(EXITING));
}

export class Reorder extends Component<{
  children: ReactNode;
  /** Changing it starts a new population, which does not animate. */
  scopeKey?: string;
  /**
   * Whether an item arriving now belongs to the population the list opened on and only reached it late (a restored
   * surface whose store took it after first paint). An update that brings one in is part of that first population and
   * does not animate, as a scope change does not. Asked once per arrival.
   */
  restoredArrival?: (id: string) => boolean;
  className?: string;
  as?: "div" | "ul" | "ol";
}> {
  private readonly root = createRef<HTMLElement>();
  private live = false;
  private readonly seeded = new Map<string, DOMRect>();

  /** Use `rect` as an item's starting place on the next update, e.g. the drag overlay's last rect on a drop. */
  seedFirstRect(id: string, rect: DOMRect): void {
    this.seeded.set(id, rect);
  }

  override componentDidMount(): void {
    const root = this.root.current;
    this.live = root !== null && items(root).length > 0;
  }

  override getSnapshotBeforeUpdate(): Snapshot | null {
    const root = this.root.current;
    if (!root) return null;
    const measured = new Map<string, { node: HTMLElement; rect: DOMRect }>();
    for (const node of items(root)) {
      const id = node.getAttribute(FLIP_ID);
      if (id !== null) measured.set(id, { node, rect: node.getBoundingClientRect() });
    }
    return { root: root.getBoundingClientRect(), items: measured };
  }

  override componentDidUpdate(previous: Readonly<{ scopeKey?: string }>, _state: unknown, snapshot: Snapshot | null): void {
    const root = this.root.current;
    const seeded = new Map(this.seeded);
    this.seeded.clear();
    if (!root || !snapshot) return;
    const current = items(root);
    // Every arrival is asked, whatever happens below (each restored one is claimed once); any restored one keeps the whole
    // update still.
    const restored = this.props.restoredArrival;
    const restoredCame = restored !== undefined && current.map((node) => {
      const id = node.getAttribute(FLIP_ID);
      return id !== null && !snapshot.items.has(id) && !seeded.has(id) && restored(id);
    }).some(Boolean);
    if (previous.scopeKey !== this.props.scopeKey || !this.live || restoredCame) {
      this.live = current.length > 0;
      return;
    }
    const win = root.ownerDocument.defaultView;
    if (!win || prefersReducedMotion(win) || !isMotionReady(root.ownerDocument)) return;

    // One batched read of the fades in flight, one batched write (cancel), one batched read (measure), then the writes that
    // start each animation. A move or an enter still running offsets the item by its transform, so both stop before its new
    // place is read; an enter's fade is not cut but resumed from the opacity it had reached, beside the move.
    const fading = new Map<HTMLElement, number>();
    for (const node of current) {
      if (!node.getAnimations().some((running) => running.id === ENTER_ANIMATION || running.id === FADE_ANIMATION)) continue;
      const opacity = Number.parseFloat(win.getComputedStyle(node).opacity);
      if (Number.isFinite(opacity) && opacity < 1) fading.set(node, opacity);
    }
    for (const node of current) {
      for (const running of node.getAnimations()) {
        if (running.id === FLIP_ANIMATION || running.id === ENTER_ANIMATION || running.id === FADE_ANIMATION) running.cancel();
      }
    }
    const moves: { node: HTMLElement; dx: number; dy: number }[] = [];
    const entering: HTMLElement[] = [];
    const present = new Set<string>();
    for (const node of current) {
      const id = node.getAttribute(FLIP_ID);
      if (id === null) continue;
      present.add(id);
      const first = seeded.get(id) ?? snapshot.items.get(id)?.rect;
      const last = node.getBoundingClientRect();
      if (!first) {
        if (meetsViewport(last, win)) entering.push(node);
        continue;
      }
      const dx = first.left - last.left;
      const dy = first.top - last.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      if (!meetsViewport(first, win) && !meetsViewport(last, win)) continue;
      moves.push({ node, dx, dy });
    }
    const leaving = [...snapshot.items].filter(([id, { node, rect }]) => !present.has(id) && !node.isConnected && meetsViewport(rect, win));
    if (moves.length + entering.length + leaving.length > MAX_MOVING) return;

    const furthest = moves.reduce((max, { dx, dy }) => Math.max(max, Math.hypot(dx, dy)), 0);
    const step: MotionStep = furthest <= SHORT_MOVE_PX ? "base" : "slow";
    for (const { node, dx, dy } of moves) {
      const animation = node.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }],
        timing(step, "spring", false),
      );
      animation.id = FLIP_ANIMATION;
    }
    for (const [node, opacity] of fading) {
      if (!node.isConnected || entering.includes(node)) continue;
      const animation = node.animate([{ opacity }, { opacity: 1 }], timing("base", "enter", false));
      animation.id = FADE_ANIMATION;
    }
    entering.forEach((node, index) => {
      const animation = node.animate(
        [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }],
        timing("base", "enter", false, { stagger: index, fill: "backwards" }),
      );
      animation.id = ENTER_ANIMATION;
    });
    const rootRect = root.getBoundingClientRect();
    for (const [, { node, rect }] of leaving) this.playGhost(root, rootRect, node, rect);
  }

  /** Put a removed node back as an absolute, inert ghost at its old place, play its exit, then drop it. */
  private playGhost(root: HTMLElement, rootRect: DOMRect, node: HTMLElement, rect: DOMRect): void {
    node.setAttribute(EXITING, "");
    node.setAttribute("aria-hidden", "true");
    node.inert = true;
    Object.assign(node.style, {
      position: "absolute",
      margin: "0",
      top: `${rect.top - rootRect.top + root.scrollTop}px`,
      left: `${rect.left - rootRect.left + root.scrollLeft}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      pointerEvents: "none",
    });
    root.appendChild(node);
    const animation = node.animate(
      [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-4px)" }],
      timing("fast", "exit", false, { fill: "forwards" }),
    );
    void animation.finished.then(() => node.remove(), () => node.remove());
  }

  override render(): ReactNode {
    const Tag = this.props.as ?? "div";
    return (
      <Tag ref={this.root as RefObject<never>} className={["relative", this.props.className].filter(Boolean).join(" ")}>
        {this.props.children}
      </Tag>
    );
  }
}

/** The live row for `id`: a row leaving the list (an exit ghost, or a row inside a leaving group) is not one. */
function rowIn(list: HTMLElement, id: string | null): HTMLElement | null {
  if (id === null) return null;
  return list.querySelector<HTMLElement>(
    `[data-plate-id="${CSS.escape(id)}"]:not([data-motion-exiting]):not([data-motion-exiting] *)`,
  );
}

/**
 * The list move a row is riding (its own `<Reorder>` move or an ancestor's), and the offset that move has it at now. The
 * move is a translate, read from the computed transform it is applying.
 */
function riddenMove(row: HTMLElement, list: HTMLElement): { animation: Animation; dx: number; dy: number } | null {
  const win = list.ownerDocument.defaultView;
  for (let node: HTMLElement | null = row; node && node !== list; node = node.parentElement) {
    const animation = typeof node.getAnimations === "function"
      ? node.getAnimations().find((running) => running.id === FLIP_ANIMATION && running.playState === "running")
      : undefined;
    if (!animation || !win || typeof win.DOMMatrixReadOnly !== "function") continue;
    const transform = win.getComputedStyle(node).transform;
    const matrix = transform && transform !== "none" ? new win.DOMMatrixReadOnly(transform) : null;
    return { animation, dx: matrix?.m41 ?? 0, dy: matrix?.m42 ?? 0 };
  }
  return null;
}

/** Put the plate over the row's place in the layout, in the list's coordinates, and return that rect. */
function placeOn(plate: HTMLElement, list: HTMLElement, row: HTMLElement): DOMRect {
  const listRect = list.getBoundingClientRect();
  const seen = row.getBoundingClientRect();
  // A row mid-move is drawn away from its place; the plate goes to the place, and rides the move with it (see below).
  const offset = riddenMove(row, list);
  const rect = offset ? new DOMRect(seen.left - offset.dx, seen.top - offset.dy, seen.width, seen.height) : seen;
  Object.assign(plate.style, {
    visibility: "visible",
    top: `${rect.top - listRect.top + list.scrollTop}px`,
    left: `${rect.left - listRect.left + list.scrollLeft}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
  });
  return rect;
}

/** When the selected row itself is moving with its list, the plate makes the same move, in step with it. */
function rideWith(plate: HTMLElement, list: HTMLElement, row: HTMLElement): void {
  const move = riddenMove(row, list);
  const effect = move?.animation.effect as KeyframeEffect | null | undefined;
  if (!move || typeof effect?.getKeyframes !== "function") return;
  const start = effect.getKeyframes()[0]?.transform;
  if (typeof start !== "string") return;
  const step: MotionStep = effect.getTiming().duration === timing("slow", "spring", false).duration ? "slow" : "base";
  const ride = plate.animate([{ transform: start }, { transform: "none" }], timing(step, "spring", false));
  ride.id = FLIP_ANIMATION;
  ride.currentTime = move.animation.currentTime;
}

/**
 * One selection plate for a list (Motion rows 15 and 16): a single raised element that moves from the old selected row to
 * the new one by transform only, its size set at once (scaling would distort its shadow and corners). When the old row is
 * not on screen, or nothing was selected, the plate fades in at its new place instead of sliding. Rows mark themselves with
 * `data-plate-id`; render the plate as an absolutely positioned child of the list and give it `plateRef`.
 *
 * The list's own size changing (a resized sidebar, a window that moves a bottom-pinned row, a group folding above the row)
 * puts the plate back on its row at once, without a slide: the selection did not move, the layout did.
 */
export function useSelectionPlate(
  listRef: RefObject<HTMLElement | null>,
  selectedId: string | null,
  axis: "x" | "y" = "y",
): RefObject<HTMLElement | null> {
  const plateRef = useRef<HTMLElement | null>(null);
  const previousId = useRef<string | null>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    const list = listRef.current;
    const win = list?.ownerDocument.defaultView;
    if (!list || !win || typeof win.ResizeObserver !== "function") return;
    // The layout changed, or a row came or went (a leaving row's ghost removed, a group's rows back): the plate goes back on
    // the selected row's place, or out of sight when no live row is selected.
    const replace = () => {
      const plate = plateRef.current;
      if (!plate) return;
      const row = rowIn(list, previousId.current);
      if (row) placeOn(plate, list, row);
      else plate.style.visibility = "hidden";
    };
    const observer = new win.ResizeObserver(replace);
    observer.observe(list);
    const rows = new win.MutationObserver(replace);
    rows.observe(list, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      rows.disconnect();
    };
  }, [listRef]);
  useLayoutEffect(() => {
    const list = listRef.current;
    const plate = plateRef.current;
    if (!list || !plate) return;
    const rowFor = (id: string | null) => rowIn(list, id);
    const row = rowFor(selectedId);
    const before = previousId.current;
    const moved = before !== selectedId;
    previousId.current = selectedId;
    const firstMount = !mounted.current;
    mounted.current = true;
    if (!row) {
      plate.style.visibility = "hidden";
      return;
    }
    const win = list.ownerDocument.defaultView;
    // Only a change of selection after the first placement moves, and only with motion on: every other placement is at once.
    if (!moved || firstMount || !win || prefersReducedMotion(win) || !isMotionReady(list.ownerDocument)) {
      for (const running of plate.getAnimations?.() ?? []) if (running.id === FLIP_ANIMATION) running.cancel();
      placeOn(plate, list, row);
      if (!moved) rideWith(plate, list, row);
      return;
    }
    // The plate's visible rect, through any slide still running, is where a retargeted move starts from.
    const oldRow = rowFor(before);
    const first = oldRow && plate.style.visibility === "visible" ? plate.getBoundingClientRect() : null;
    for (const running of plate.getAnimations()) running.cancel();
    const rect = placeOn(plate, list, row);
    if (first && oldRow && meetsViewport(oldRow.getBoundingClientRect(), win)) {
      const delta = axis === "y" ? first.top - rect.top : first.left - rect.left;
      plate.animate(
        [{ transform: axis === "y" ? `translateY(${delta}px)` : `translateX(${delta}px)` }, { transform: "none" }],
        timing(Math.abs(delta) > LONG_SLIDE_PX ? "slow" : "base", "spring", false),
      );
      return;
    }
    plate.animate([{ opacity: 0 }, { opacity: 1 }], timing("fast", "standard", false));
  });
  return plateRef;
}
