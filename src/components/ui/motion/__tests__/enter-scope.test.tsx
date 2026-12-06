// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EnterScope, useEntersLive } from "../enter-scope.js";

function Item({ id }: { id: string }) {
  const enters = useEntersLive(id);
  return <div data-testid={`item-${id}`} data-enters={enters ? "yes" : "no"} />;
}

function Surface({ scope, ids }: { scope: string; ids: string[] }) {
  return (
    <EnterScope scopeKey={scope} populated={ids.length > 0}>
      {ids.map((id) => <Item key={id} id={id} />)}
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

  it("enters nothing outside a scope or before the motion gate opens", () => {
    const outside = render(<Item id="x" />);
    expect(entering(outside.container)).toEqual([]);
    delete document.documentElement.dataset.motion;
    const view = render(<Surface scope="s1" ids={["0"]} />);
    view.rerender(<Surface scope="s1" ids={["0", "1"]} />);
    expect(entering(view.container)).toEqual([]);
  });
});
