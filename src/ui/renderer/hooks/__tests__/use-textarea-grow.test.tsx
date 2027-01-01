// @vitest-environment jsdom
/**
 * The composer field grows with its text up to its cap (Motion row 12, the named exception): its height follows the
 * content, the first height is set at once (first paint never moves), and a later change starts from the height it had,
 * so the `.ave-composer-grow` transition has somewhere to run from.
 */
import "../../../../../test/renderer/setup.js";
import { useRef } from "react";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTextareaGrow } from "../use-textarea-grow.js";

let contentHeight = 32;
const scrollHeight = vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get");
afterEach(() => scrollHeight.mockReset());

function Field({ text, placeholder }: { text: string; placeholder?: string }) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useTextareaGrow(ref, text);
  return <textarea ref={ref} value={text} placeholder={placeholder} readOnly data-testid="field" />;
}

describe("useTextareaGrow", () => {
  it("sets the content height at once on mount and moves from the old height on a change", () => {
    const seen: string[] = [];
    scrollHeight.mockImplementation(function (this: HTMLTextAreaElement) {
      // The measure pass collapses the field to `auto` without a transition; it must read the content there.
      seen.push(`${this.style.height}|${this.style.transition}`);
      return contentHeight;
    });
    const { getByTestId, rerender } = render(<Field text="one" />);
    const field = getByTestId("field") as HTMLTextAreaElement;
    expect(field.style.height).toBe("32px");
    expect(field.style.transition).toBe("");
    expect(seen).toEqual(["auto|none"]);
    expect(field.className).toBe("");

    contentHeight = 84;
    const heights: string[] = [];
    const setter = vi.spyOn(field.style, "height", "set");
    setter.mockImplementation(function (this: CSSStyleDeclaration, value: string) {
      heights.push(value);
      this.setProperty("height", value);
    });
    field.dispatchEvent(new Event("input", { bubbles: true }));
    rerender(<Field text={"one\ntwo\nthree"} />);
    // Collapse to measure, back to where it was (no transition), then to the new height with the transition on.
    expect(heights).toEqual(["auto", "32px", "84px"]);
    expect(field.style.height).toBe("84px");
    expect(field.style.transition).toBe("");
  });

  it("gives whole lines their exact height when the browser rounds the measured one down", () => {
    scrollHeight.mockImplementation(() => 66);
    const computed = vi.spyOn(window, "getComputedStyle").mockReturnValue(
      { lineHeight: "17.5px", paddingTop: "7px", paddingBottom: "7px" } as CSSStyleDeclaration);
    try {
      expect(render(<Field text={"one\ntwo\nthree"} />).getByTestId("field").style.height).toBe("66.5px");
    } finally {
      computed.mockRestore();
    }
  });

  it("does nothing when the text did not change the height", () => {
    contentHeight = 32;
    scrollHeight.mockImplementation(() => contentHeight);
    const { getByTestId, rerender } = render(<Field text="a" />);
    const field = getByTestId("field") as HTMLTextAreaElement;
    rerender(<Field text="ab" />);
    expect(field.style.height).toBe("32px");
  });

  it("keeps overflowing edits at the cap without collapsing and measures again when the text fits", () => {
    let content = 180;
    scrollHeight.mockImplementation(() => content);
    const { getByTestId, rerender } = render(<Field text="long" />);
    const field = getByTestId("field") as HTMLTextAreaElement;
    field.style.maxHeight = "144px";
    Object.defineProperty(field, "clientHeight", { value: 144 });
    const computed = vi.spyOn(window, "getComputedStyle").mockReturnValue({ height: "144px", maxHeight: "144px" } as CSSStyleDeclaration);
    const heights = vi.spyOn(field.style, "height", "set");
    try {
      field.dispatchEvent(new Event("input", { bubbles: true }));
      rerender(<Field text="longer" />);
      expect(heights).not.toHaveBeenCalled();
      content = 200;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      rerender(<Field text="longer still" />);
      expect(heights.mock.calls).toEqual([["200px"]]);
      scrollHeight.mockImplementation(() => field.style.height === "auto" ? 32 : 144);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      rerender(<Field text="short" />);
      expect(field.style.height).toBe("32px");
    } finally {
      heights.mockRestore();
      computed.mockRestore();
    }
  });
});

describe("useTextareaGrow — only typing moves", () => {
  it("sets a text that did not come from typing (a restored draft, a session switch) at once, with no start height", () => {
    let content = 32;
    scrollHeight.mockImplementation(() => content);
    const { getByTestId, rerender } = render(<Field text="a" />);
    const field = getByTestId("field") as HTMLTextAreaElement;
    const heights: string[] = [];
    vi.spyOn(field.style, "height", "set").mockImplementation(function (this: CSSStyleDeclaration, value: string) {
      heights.push(value);
      this.setProperty("height", value);
    });
    content = 84;
    rerender(<Field text={"restored\ndraft\nhere"} />);
    // No step back to the old height: nothing for the transition to run from.
    expect(heights).toEqual(["auto", "84px"]);
  });

  it("re-measures at once when the field's width changes", () => {
    let content = 32;
    scrollHeight.mockImplementation(() => content);
    const observed: { resize?: ResizeObserverCallback } = {};
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class { constructor(cb: ResizeObserverCallback) { observed.resize = cb; } observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
    try {
      const { getByTestId } = render(<Field text="a long wrapped line" />);
      const field = getByTestId("field") as HTMLTextAreaElement;
      content = 52;
      observed.resize?.([{ contentRect: { width: 120 } } as ResizeObserverEntry], {} as ResizeObserver);
      expect(field.style.height).toBe("52px");
    } finally {
      globalThis.ResizeObserver = original;
    }
  });
});

describe("useTextareaGrow — the placeholder never sizes the field", () => {
  it("keeps its height while its pane is hidden, and measures a text that arrived meanwhile when it is shown", () => {
    let content = 32;
    scrollHeight.mockImplementation(() => content);
    const observed: { resize?: ResizeObserverCallback } = {};
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class { constructor(cb: ResizeObserverCallback) { observed.resize = cb; } observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
    const resizeTo = (width: number) => observed.resize?.([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
    try {
      const { getByTestId, rerender } = render(<Field text="" />);
      const field = getByTestId("field") as HTMLTextAreaElement;
      resizeTo(300);
      // A hidden field has no layout: its content measures as nothing.
      content = 0;
      resizeTo(0);
      expect(field.style.height).toBe("32px");
      rerender(<Field text={"one\ntwo"} />);
      content = 52;
      resizeTo(300);
      expect(field.style.height).toBe("52px");
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it("keeps an empty field one line tall under a placeholder that wraps, so a busy turn's longer hint shifts nothing", () => {
    // The browser counts a wrapping placeholder in `scrollHeight`; the field sizes to what was typed.
    scrollHeight.mockImplementation(function (this: HTMLTextAreaElement) {
      return this.value === "" && this.placeholder.length > 20 ? 49 : 32;
    });
    const { getByTestId, rerender } = render(<Field text="" placeholder="Will be added to the message queue (interrupt immediately)" />);
    const field = getByTestId("field") as HTMLTextAreaElement;
    expect(field.style.height).toBe("32px");
    expect(field.placeholder).toBe("Will be added to the message queue (interrupt immediately)");
    rerender(<Field text="sent" placeholder="Will be added to the message queue (interrupt immediately)" />);
    rerender(<Field text="" placeholder="Will be added to the message queue (interrupt immediately)" />);
    expect(field.style.height).toBe("32px");
  });
});

describe("useTextareaGrow — a grow mid-flight restarts from where it is", () => {
  it("starts the next transition from the field's current computed height, not the last target", () => {
    let content = 32;
    scrollHeight.mockImplementation(() => content);
    const { getByTestId, rerender } = render(<Field text="a" />);
    const field = getByTestId("field") as HTMLTextAreaElement;
    // A first grow is running: the target is 84px, the field is painted at 50px on its way there.
    field.style.height = "84px";
    const computed = vi.spyOn(window, "getComputedStyle").mockImplementation((element) => ({ height: element === field ? "50px" : "" }) as CSSStyleDeclaration);
    const heights: string[] = [];
    vi.spyOn(field.style, "height", "set").mockImplementation(function (this: CSSStyleDeclaration, value: string) {
      heights.push(value);
      this.setProperty("height", value);
    });
    try {
      content = 100;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      rerender(<Field text={"a\nb\nc\nd"} />);
      expect(heights).toEqual(["auto", "50px", "100px"]);
    } finally {
      computed.mockRestore();
    }
  });
});
