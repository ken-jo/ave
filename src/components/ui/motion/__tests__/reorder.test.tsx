// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { render, screen } from "@testing-library/react";
import { useRef, type RefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOTION_EASE } from "../motion-tokens.js";
import { Reorder, flipItem, useSelectionPlate } from "../reorder.js";
import { installWaapi, stubColumnLayout, stubReducedMotion, type RecordedAnimation } from "./waapi-stub.js";

function List({ ids, scopeKey = "a" }: { ids: string[]; scopeKey?: string }) {
  return (
    <Reorder scopeKey={scopeKey}>
      {ids.map((id) => <div key={id} {...flipItem(id)}>{id}</div>)}
    </Reorder>
  );
}

let waapi: ReturnType<typeof installWaapi>;
let restoreLayout: () => void;
const moved = (calls: RecordedAnimation[]) => calls.filter((c) => String(c.keyframes[0]?.transform).startsWith("translate("));

beforeEach(() => {
  document.documentElement.dataset.motion = "ready";
  stubReducedMotion(false);
  waapi = installWaapi();
  restoreLayout = stubColumnLayout();
});

afterEach(() => {
  waapi.restore();
  restoreLayout();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.motion;
});

describe("Reorder", () => {
  it("does not animate the first population", () => {
    const view = render(<List ids={[]} />);
    view.rerender(<List ids={["a", "b", "c"]} />);
    expect(waapi.calls).toHaveLength(0);
  });

  it("plays one transform per moved item from its old place, leaving nothing applied afterwards", () => {
    const view = render(<List ids={["a", "b", "c"]} />);
    view.rerender(<List ids={["c", "a", "b"]} />);
    const flips = moved(waapi.calls);
    expect(flips.map((c) => c.target.textContent)).toEqual(["c", "a", "b"]);
    expect(flips[0]?.keyframes[0]?.transform).toBe("translate(0px, 40px)");
    expect(flips[1]?.keyframes[0]?.transform).toBe("translate(0px, -20px)");
    for (const flip of flips) {
      expect(flip.options.fill).toBe("none");
      expect(flip.keyframes.at(-1)?.transform).toBe("none");
      expect(flip.options.easing).toMatch(/^linear\(/);
    }
  });

  it("does not animate under reduced motion", () => {
    stubReducedMotion(true);
    const view = render(<List ids={["a", "b"]} />);
    view.rerender(<List ids={["b", "a"]} />);
    expect(waapi.calls).toHaveLength(0);
  });

  it("does not animate before the motion gate opens", () => {
    delete document.documentElement.dataset.motion;
    const view = render(<List ids={["a", "b"]} />);
    view.rerender(<List ids={["b", "a"]} />);
    expect(waapi.calls).toHaveLength(0);
  });

  it("cancels a move still running and restarts it from where the item is", () => {
    const view = render(<List ids={["a", "b"]} />);
    view.rerender(<List ids={["b", "a"]} />);
    const first = moved(waapi.calls);
    expect(first).toHaveLength(2);
    view.rerender(<List ids={["a", "b"]} />);
    expect(first.every((c) => c.cancelled)).toBe(true);
    expect(moved(waapi.calls)).toHaveLength(4);
  });

  it("stops an enter still running before it reads where the item now is", () => {
    const view = render(<List ids={["a", "b"]} />);
    view.rerender(<List ids={["a", "b", "x"]} />);
    const enter = waapi.calls.find((c) => c.target.textContent === "x" && c.keyframes[0]?.transform === "translateY(8px)");
    expect(enter?.cancelled).toBe(false);
    // Record, for each read of x's rect, whether its enter was still offsetting it.
    const node = view.container.querySelector<HTMLElement>('[data-flip-id="x"]');
    if (!node || !enter) throw new Error("x did not enter");
    const read = node.getBoundingClientRect.bind(node);
    const offsetAtRead: boolean[] = [];
    node.getBoundingClientRect = () => { offsetAtRead.push(!enter.cancelled); return read(); };
    view.rerender(<List ids={["x", "a", "b"]} />);
    expect(enter.cancelled).toBe(true);
    // The snapshot read happens before the update (through the transform, by design); the read after it does not.
    expect(offsetAtRead.at(-1)).toBe(false);
    expect(moved(waapi.calls).map((c) => c.target.textContent)).toContain("x");
  });

  it("keeps an interrupted enter's fade going from the opacity it had reached", () => {
    const view = render(<List ids={["a", "b"]} />);
    view.rerender(<List ids={["a", "b", "x"]} />);
    const node = view.container.querySelector<HTMLElement>('[data-flip-id="x"]');
    if (!node) throw new Error("x did not enter");
    // jsdom has no animated values: the inline opacity stands for the one the running enter had reached.
    node.style.opacity = "0.4";
    const before = waapi.calls.length;
    view.rerender(<List ids={["x", "a", "b"]} />);
    node.style.opacity = "";
    const fade = waapi.calls.slice(before).find((c) => c.target === node && c.keyframes[0]?.opacity !== undefined);
    expect(fade?.keyframes.map((k) => k.opacity)).toEqual([0.4, 1]);
    // An effect never takes the spring; only the move does.
    expect(fade?.options.easing).not.toMatch(/^linear\(/);
    expect(moved(waapi.calls.slice(before)).map((c) => c.target)).toContain(node);
  });

  it("does not fade an item whose enter had already finished", () => {
    const view = render(<List ids={["a", "b"]} />);
    view.rerender(<List ids={["a", "b", "x"]} />);
    const enter = waapi.calls.find((c) => c.target.textContent === "x");
    enter?.cancel();
    const before = waapi.calls.length;
    view.rerender(<List ids={["x", "a", "b"]} />);
    expect(waapi.calls.slice(before).filter((c) => c.keyframes[0]?.opacity !== undefined)).toEqual([]);
  });

  it("treats a new scope as a new population", () => {
    const view = render(<List ids={["a", "b"]} scopeKey="one" />);
    view.rerender(<List ids={["b", "a"]} scopeKey="two" />);
    expect(waapi.calls).toHaveLength(0);
  });

  it("rises entering items in with a stagger and keeps a leaver as an inert ghost until its exit ends", async () => {
    const view = render(<List ids={["a", "b"]} />);
    view.rerender(<List ids={["a", "x", "y"]} />);
    const enters = waapi.calls.filter((c) => c.keyframes[0]?.transform === "translateY(8px)");
    expect(enters.map((c) => c.target.textContent)).toEqual(["x", "y"]);
    expect(enters.map((c) => c.options.delay)).toEqual([0, 24]);
    const ghost = view.container.querySelector<HTMLElement>("[data-motion-exiting]");
    expect(ghost?.textContent).toBe("b");
    expect(ghost?.inert).toBe(true);
    expect(ghost?.getAttribute("aria-hidden")).toBe("true");
    const exit = waapi.calls.find((c) => c.target === ghost);
    exit?.finish();
    await exit?.finished;
    await Promise.resolve();
    expect(view.container.querySelector("[data-motion-exiting]")).toBeNull();
  });

  it("starts a seeded item from the given rect", () => {
    const list = { current: null as Reorder | null };
    const view = render(<Reorder ref={(r) => { list.current = r; }}>{["a", "b"].map((id) => <div key={id} {...flipItem(id)}>{id}</div>)}</Reorder>);
    if (!list.current) throw new Error("Reorder did not mount");
    list.current.seedFirstRect("b", { top: 200, left: 50 } as DOMRect);
    view.rerender(<Reorder ref={(r) => { list.current = r; }}>{["a", "b"].map((id) => <div key={id} {...flipItem(id)}>{id}</div>)}</Reorder>);
    expect(moved(waapi.calls).map((c) => c.keyframes[0]?.transform)).toEqual(["translate(50px, 180px)"]);
  });
});

function Plated({ selected }: { selected: string | null }) {
  const list = useRef<HTMLDivElement | null>(null);
  const plate = useSelectionPlate(list, selected);
  return (
    <div ref={list}>
      <div ref={plate as RefObject<HTMLDivElement | null>} data-testid="plate" style={{ position: "absolute" }} />
      <div>{["a", "b", "c"].map((id) => <div key={id} data-plate-id={id}>{id}</div>)}</div>
    </div>
  );
}

describe("useSelectionPlate", () => {
  it("places the plate on first mount without moving it, then slides it by transform to the next selection", () => {
    const view = render(<Plated selected="a" />);
    const plate = screen.getByTestId("plate");
    expect(plate.style.visibility).toBe("visible");
    expect(waapi.calls).toHaveLength(0);
    view.rerender(<Plated selected="b" />);
    // Its box is set at once; only a transform travels, from where it was.
    expect([plate.style.top, plate.style.height]).toEqual(["20px", "20px"]);
    expect(waapi.calls.map((call) => [call.keyframes, call.options.easing, call.options.fill])).toEqual([
      [[{ transform: "translateY(-20px)" }, { transform: "none" }], MOTION_EASE.spring, "none"],
    ]);
  });

  it("fades in where nothing was selected before, and hides with no selection", () => {
    const view = render(<Plated selected={null} />);
    const plate = screen.getByTestId("plate");
    expect(plate.style.visibility).toBe("hidden");
    view.rerender(<Plated selected="c" />);
    expect(plate.style.top).toBe("40px");
    expect(waapi.calls.map((call) => call.keyframes)).toEqual([[{ opacity: 0 }, { opacity: 1 }]]);
  });

  it("moves at once under reduced motion", () => {
    stubReducedMotion(true);
    const view = render(<Plated selected="a" />);
    view.rerender(<Plated selected="c" />);
    expect(screen.getByTestId("plate").style.top).toBe("40px");
    expect(waapi.calls).toHaveLength(0);
  });

  it("follows its row when the list's layout changes without a new selection, and does not slide for it", () => {
    const observers: { callback: () => void; targets: Element[]; disconnected: boolean }[] = [];
    vi.stubGlobal("ResizeObserver", class {
      private readonly entry: (typeof observers)[number];
      constructor(callback: () => void) { this.entry = { callback, targets: [], disconnected: false }; observers.push(this.entry); }
      observe(target: Element) { this.entry.targets.push(target); }
      disconnect() { this.entry.disconnected = true; }
    });
    const view = render(<Plated selected="b" />);
    const plate = screen.getByTestId("plate");
    expect(plate.style.width).toBe("100px");
    // The sidebar is resized: every row is now 160px wide and starts 30px lower. Nothing re-renders the list.
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function wider(this: Element) {
      const box = original.call(this);
      if (!this.hasAttribute("data-plate-id")) return box;
      return { ...box, top: box.top + 30, bottom: box.bottom + 30, width: 160, right: 160, y: box.top + 30, toJSON() {} } as DOMRect;
    };
    try {
      const observer = observers.find((entry) => entry.targets.includes(view.container.firstElementChild as Element));
      observer?.callback();
      expect([plate.style.top, plate.style.width]).toEqual(["50px", "160px"]);
      expect(waapi.calls).toHaveLength(0);
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
    view.unmount();
    expect(observers.every((entry) => entry.disconnected)).toBe(true);
  });
  it("keeps the plate on its row's place while the row rides a list move, and makes the same move in step", () => {
    const view = render(<Plated selected="b" />);
    const plate = screen.getByTestId("plate");
    const row = view.container.querySelector<HTMLElement>('[data-plate-id="b"]');
    if (!row) throw new Error("row b missing");
    // The row's list moved it: it is drawn 40px below its place, 30ms into a base move from there.
    const move = row.animate([{ transform: "translate(0px, 40px)" }, { transform: "none" }], { duration: 200 });
    move.id = "ave-flip";
    move.currentTime = 30;
    vi.stubGlobal("DOMMatrixReadOnly", class { m41 = 0; m42 = 40; });
    const realStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      const style = realStyle(element);
      return element === row ? ({ ...style, transform: "matrix(1, 0, 0, 1, 0, 40)" } as CSSStyleDeclaration) : style;
    });
    const read = row.getBoundingClientRect.bind(row);
    row.getBoundingClientRect = () => { const box = read(); return { ...box, top: box.top + 40, bottom: box.bottom + 40, y: box.top + 40, toJSON() {} } as DOMRect; };
    const before = waapi.calls.length;
    view.rerender(<Plated selected="b" />);
    expect(plate.style.top).toBe("20px");
    const ride = waapi.calls.slice(before).find((call) => call.target === plate);
    expect(ride?.keyframes).toEqual([{ transform: "translate(0px, 40px)" }, { transform: "none" }]);
    expect(ride?.currentTime).toBe(30);
  });
});

/** A selectable list whose rows leave through `<Reorder>` exits, the plate keyed to the selection. */
function SelectableList({ ids, selected }: { ids: string[]; selected: string | null }) {
  const list = useRef<HTMLDivElement | null>(null);
  const plate = useSelectionPlate(list, selected);
  return (
    <div ref={list} style={{ position: "relative" }}>
      <span ref={plate as RefObject<HTMLSpanElement | null>} data-testid="plate" style={{ position: "absolute" }} />
      <Reorder scopeKey="s">
        {ids.map((id) => <div key={id} {...flipItem(id)} data-plate-id={id}>{id}</div>)}
      </Reorder>
    </div>
  );
}

describe("selection plate and leaving rows", () => {
  it("does not settle on the selected row's exiting ghost, and stays hidden once the ghost is gone", async () => {
    const view = render(<SelectableList ids={["a", "b", "c"]} selected="b" />);
    view.rerender(<SelectableList ids={["a", "b", "c"]} selected="b" />);
    const plate = screen.getByTestId("plate");
    expect(plate.style.visibility).toBe("visible");
    view.rerender(<SelectableList ids={["a", "c"]} selected="b" />);
    const ghost = view.container.querySelector("[data-motion-exiting]");
    expect(ghost?.textContent).toBe("b");
    expect(plate.style.visibility).toBe("hidden");
    const exit = waapi.calls.find((call) => call.target === ghost);
    exit?.finish();
    await exit?.finished;
    await Promise.resolve();
    expect(view.container.querySelector("[data-motion-exiting]")).toBeNull();
    expect(plate.style.visibility).toBe("hidden");
  });
});

/** A list whose arrivals `restored` may claim as part of the population it opened on. */
function Restoring({ ids, restored }: { ids: string[]; restored: (id: string) => boolean }) {
  return (
    <Reorder scopeKey="s" restoredArrival={restored}>
      {ids.map((id) => <div key={id} {...flipItem(id)}>{id}</div>)}
    </Reorder>
  );
}

describe("restored arrivals", () => {
  it("keeps an update still when it brings in a restored item, and animates the next arrival", () => {
    const pending = new Set(["restored-1", "restored-2"]);
    const restored = (id: string) => pending.delete(id);
    const view = render(<Restoring ids={["a"]} restored={restored} />);
    view.rerender(<Restoring ids={["restored-1", "restored-2", "a"]} restored={restored} />);
    expect(waapi.calls).toEqual([]);
    expect(pending.size).toBe(0);
    view.rerender(<Restoring ids={["new", "restored-1", "restored-2", "a"]} restored={restored} />);
    expect(waapi.calls.map((call) => call.target.textContent)).toEqual(expect.arrayContaining(["new", "a"]));
  });
});
