// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EnterScope, useEntersLive } from "../enter-scope.js";

function Item({ id }: { id: string }) {
  const enters = useEntersLive(id);
  return <div data-testid={`item-${id}`} data-enters={enters ? "yes" : "no"} />;
}

/** `ids` is what the data holds; `mounted` (default: all of it) is what renders, and `wrap` regroups it under a new parent. */
function Surface({ scope, ids, mounted = ids, wrap = false }: { scope: string; ids: string[]; mounted?: string[]; wrap?: boolean }) {
  const items = mounted.map((id) => <Item key={id} id={id} />);
  return (
    <EnterScope scopeKey={scope} ids={ids}>
      {wrap ? <section>{items}</section> : items}
    </EnterScope>
  );
}

const entering = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-enters=yes]")].map((n) => n.getAttribute("data-testid"));

beforeEach(() => {
  document.documentElement.dataset.motion = "ready";
});
afterEach(() => {
  delete document.documentElement.dataset.motion;
});

describe("EnterScope", () => {
  it("skips rescanning unchanged ids when only the mounted content updates", () => {
    let reads = 0;
    const ids = ["0", "1"];
    const observed = new Proxy(ids, {
      get(target, property, receiver) {
        if (property === "0") reads++;
        return Reflect.get(target, property, receiver);
      },
    });
    const view = render(<Surface scope="s1" ids={observed} mounted={["0"]} />);
    reads = 0;
    view.rerender(<Surface scope="s1" ids={observed} mounted={ids} />);
    expect(reads).toBe(0);
    expect(entering(view.container)).toEqual([]);
  });

  it("keeps the first population still, even when it lands after an empty commit", () => {
    const view = render(<Surface scope="s1" ids={[]} />);
    view.rerender(<Surface scope="s1" ids={["0", "1", "2"]} />);
    expect(entering(view.container)).toEqual([]);
  });

  it("enters only an item that arrives after the population", () => {
    const view = render(<Surface scope="s1" ids={["0", "1"]} />);
    view.rerender(<Surface scope="s1" ids={["0", "1", "2"]} />);
    expect(entering(view.container)).toEqual(["item-2"]);
  });

  it("does not replay an item that remounts", () => {
    const view = render(<Surface scope="s1" ids={["0"]} />);
    view.rerender(<Surface scope="s1" ids={["0", "1"]} />);
    view.rerender(<Surface scope="s1" ids={["0"]} />);
    view.rerender(<Surface scope="s1" ids={["0", "1"]} />);
    expect(entering(view.container)).toEqual([]);
  });

  it("treats a new scope key as a new population", () => {
    const view = render(<Surface scope="s1" ids={["0"]} />);
    view.rerender(<Surface scope="s2" ids={["a", "b"]} />);
    expect(entering(view.container)).toEqual([]);
    view.rerender(<Surface scope="s2" ids={["a", "b", "c"]} />);
    expect(entering(view.container)).toEqual(["item-c"]);
  });

  it("drops a live arrival's enter when the same item is reused by the next population", () => {
    const view = render(<Surface scope="s1" ids={["0"]} />);
    view.rerender(<Surface scope="s1" ids={["0", "1"]} />);
    expect(entering(view.container)).toEqual(["item-1"]);
    view.rerender(<Surface scope="s2" ids={["0", "1"]} />);
    expect(entering(view.container)).toEqual([]);
  });

  it("keeps a restored item still when it first mounts later, as a collapsed group expands or a search forces it open", () => {
    const view = render(<Surface scope="saved:live" ids={["0", "1", "2", "3"]} mounted={["0", "3"]} />);
    view.rerender(<Surface scope="saved:live" ids={["0", "1", "2", "3"]} />);
    expect(entering(view.container)).toEqual([]);
    // A live arrival inside a still-collapsed group is known from the commit that brought it, so it does not enter when the
    // group later expands and it finally mounts.
    view.rerender(<Surface scope="saved:live" ids={["0", "1", "2", "3", "4"]} mounted={["0", "3"]} />);
    view.rerender(<Surface scope="saved:live" ids={["0", "1", "2", "3", "4"]} />);
    expect(entering(view.container)).toEqual([]);
  });

  it("keeps a switched-to session still when its items are regrouped, though some were mounted before the switch", () => {
    const view = render(<Surface scope="A:live" ids={["entry:0", "entry:1"]} />);
    view.rerender(<Surface scope="B:live" ids={["entry:0", "entry:1", "entry:2"]} />);
    expect(entering(view.container)).toEqual([]);
    view.rerender(<Surface scope="B:live" ids={["entry:0", "entry:1", "entry:2"]} wrap />);
    expect(entering(view.container)).toEqual([]);
  });

  it("keeps a session still when it comes back from a checkpoint view and is regrouped", () => {
    const all = ["entry:0", "entry:1", "entry:2", "entry:3"];
    const view = render(<Surface scope="A:live" ids={all} />);
    view.rerender(<Surface scope="A:view" ids={all.slice(0, 2)} />);
    view.rerender(<Surface scope="A:live" ids={all} />);
    view.rerender(<Surface scope="A:live" ids={all} wrap />);
    expect(entering(view.container)).toEqual([]);
    view.rerender(<Surface scope="A:live" ids={[...all, "entry:4"]} wrap />);
    expect(entering(view.container)).toEqual(["item-entry:4"]);
  });

  it("enters nothing outside a scope or before the motion gate opens", () => {
    const outside = render(<Item id="x" />);
    expect(entering(outside.container)).toEqual([]);
    delete document.documentElement.dataset.motion;
    const view = render(<Surface scope="s1" ids={["0"]} />);
    view.rerender(<Surface scope="s1" ids={["0", "1"]} />);
    expect(entering(view.container)).toEqual([]);
  });
});
