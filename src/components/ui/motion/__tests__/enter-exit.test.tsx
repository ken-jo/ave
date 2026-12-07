// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, render, screen } from "@testing-library/react";
import { endAnimation } from "../../../../../test/renderer/helpers.js";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnterExit, useEnterExit } from "../enter-exit.js";
import { stubReducedMotion } from "./waapi-stub.js";

function Panel({ open }: { open: boolean }) {
  const after = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <EnterExit present={open} variant="dock" data-testid="panel" focusSuccessor={() => after.current}>
        <input data-testid="field" />
      </EnterExit>
      <button ref={after} type="button">after</button>
    </>
  );
}

/** A hook user that can mark a change as restored state rather than an action. */
function Folding({ open, still }: { open: boolean; still: boolean }) {
  const motion = useEnterExit(open, { still });
  if (!motion.mounted) return null;
  return <div ref={motion.ref} data-testid="fold" data-phase={motion.phase} onAnimationEnd={motion.onAnimationEnd} />;
}

let computed: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  document.documentElement.dataset.motion = "ready";
  stubReducedMotion(false);
  // jsdom resolves no keyframes; the exit class names one in the app.
  const real = window.getComputedStyle.bind(window);
  computed = vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
    const style = real(element);
    return new Proxy(style, {
      get: (target, key) => {
        if (key === "animationName") return "ave-exit-dock";
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  });
});

afterEach(() => {
  computed.mockRestore();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.motion;
});

describe("EnterExit", () => {
  it("does not enter what is present at first mount, and enters what arrives later", () => {
    const view = render(<Panel open />);
    expect(screen.getByTestId("panel")).toHaveAttribute("data-motion", "present");
    view.rerender(<Panel open={false} />);
    endAnimation(screen.getByTestId("panel"));
    view.rerender(<Panel open />);
    expect(screen.getByTestId("panel")).toHaveAttribute("data-motion", "enter");
    expect(screen.getByTestId("panel").className).toContain("animate-enter-dock");
    endAnimation(screen.getByTestId("panel"));
    expect(screen.getByTestId("panel")).toHaveAttribute("data-motion", "present");
  });

  it("stays mounted and inert while it exits, and unmounts on its own animationend", () => {
    const view = render(<Panel open />);
    view.rerender(<Panel open={false} />);
    const panel = screen.getByTestId("panel");
    expect(panel).toHaveAttribute("data-motion", "exit");
    expect(panel).toHaveAttribute("data-motion-exiting");
    expect(panel).toHaveAttribute("aria-hidden", "true");
    expect(panel.inert).toBe(true);
    expect(panel.className).toContain("animate-exit-dock");
    // A child's animation ending is not the exit.
    endAnimation(screen.getByTestId("field"));
    expect(screen.getByTestId("panel")).toBeInTheDocument();
    endAnimation(panel);
    expect(screen.queryByTestId("panel")).toBeNull();
  });

  it("unmounts when its exit is cancelled, as when an ancestor turns display:none mid-exit", () => {
    const view = render(<div data-testid="host"><Panel open /></div>);
    view.rerender(<div data-testid="host"><Panel open={false} /></div>);
    const panel = screen.getByTestId("panel");
    expect(panel).toHaveAttribute("data-motion", "exit");
    // The browser cancels the running animation when the host stops rendering, and no animationend follows.
    screen.getByTestId("host").style.display = "none";
    act(() => { screen.getByTestId("field").dispatchEvent(new Event("animationcancel", { bubbles: true })); });
    expect(screen.getByTestId("panel")).toBeInTheDocument();
    act(() => { panel.dispatchEvent(new Event("animationcancel", { bubbles: true })); });
    expect(screen.queryByTestId("panel")).toBeNull();
  });

  it("moves focus to the successor before the exit starts", () => {
    const view = render(<Panel open />);
    act(() => screen.getByTestId("field").focus());
    expect(document.activeElement).toBe(screen.getByTestId("field"));
    view.rerender(<Panel open={false} />);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "after" }));
    expect(screen.getByTestId("panel")).toHaveAttribute("data-motion", "exit");
  });

  it("appears and leaves at once under reduced motion", () => {
    stubReducedMotion(true);
    const view = render(<Panel open={false} />);
    view.rerender(<Panel open />);
    expect(screen.getByTestId("panel")).toHaveAttribute("data-motion", "present");
    view.rerender(<Panel open={false} />);
    expect(screen.queryByTestId("panel")).toBeNull();
  });

  it("applies a still change at once, both ways, and animates the next change that is not", () => {
    const view = render(<Folding open still />);
    view.rerender(<Folding open={false} still />);
    expect(screen.queryByTestId("fold")).toBeNull();
    view.rerender(<Folding open still />);
    expect(screen.getByTestId("fold")).toHaveAttribute("data-phase", "present");
    view.rerender(<Folding open={false} still={false} />);
    expect(screen.getByTestId("fold")).toHaveAttribute("data-phase", "exit");
  });

  it("leaves at once when no exit animation resolves", () => {
    const view = render(<Panel open />);
    computed.mockReturnValue({ animationName: "none", display: "block" } as CSSStyleDeclaration);
    view.rerender(<Panel open={false} />);
    expect(screen.queryByTestId("panel")).toBeNull();
  });
});
