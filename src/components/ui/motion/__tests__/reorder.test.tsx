// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Reorder, flipItem } from "../reorder.js";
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
    let list: Reorder | null = null;
    const view = render(<Reorder ref={(r) => { list = r; }}>{["a", "b"].map((id) => <div key={id} {...flipItem(id)}>{id}</div>)}</Reorder>);
    list!.seedFirstRect("b", { top: 200, left: 50 } as DOMRect);
    view.rerender(<Reorder ref={(r) => { list = r; }}>{["a", "b"].map((id) => <div key={id} {...flipItem(id)}>{id}</div>)}</Reorder>);
    expect(moved(waapi.calls).map((c) => c.keyframes[0]?.transform)).toEqual(["translate(50px, 180px)"]);
  });
});
