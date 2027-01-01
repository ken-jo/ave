import "../../../../../test/renderer/setup.js";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantCard } from "../../components/AssistantCard.js";

const parser = vi.hoisted(() => ({ texts: [] as string[] }));
vi.mock("react-markdown", async (original) => {
  const real = await original<typeof import("react-markdown")>();
  return { ...real, default: (props: { children?: string | null }) => {
    parser.texts.push(props.children ?? "");
    return real.default(props);
  } };
});

const part = (i: number) => `## Step ${i}\n\nSee [the loader](src/loader-${i}.ts) for **part ${i}**. ${"Plain words. ".repeat(12)}\n\n\`\`\`text\nblock ${i}\n\`\`\`\n\n- one\n- two\n\n`;
const TEXT = `${Array.from({ length: 24 }, (_, i) => part(i)).join("")}The end.`;
const BLOCKS = 24 * 4 + 1;

/** A running answer sits in the work group, a finished one in a row of its own. */
const chat = (text: string, streaming: boolean) => {
  const card = <AssistantCard entry={{ kind: "assistant", text, streaming }} />;
  return streaming ? <section key="group">{card}</section> : <div key="answer">{card}</div>;
};
const body = (view: { container: HTMLElement }) => view.container.querySelector('[data-testid="assistant-message-body"]') as HTMLElement;
const skipped = (view: { container: HTMLElement }) => [...body(view).children].filter((block) => block.getAttribute("style")?.includes("content-visibility"));

describe("a finished answer that moves to its own row", () => {
  let frames: FrameRequestCallback[] = [];
  const nextFrame = () => act(() => { for (const frame of frames.splice(0)) frame(0); });
  beforeEach(() => {
    frames = [];
    parser.texts = [];
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) { return new DOMRect(0, 0, 100, this.nodeName === "P" ? 21 : 34); });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("keeps its parsed sections and gives the page of an answer opened from history", async () => {
    const history = render(chat(TEXT, false));
    const expected = body(history).innerHTML;
    history.unmount();
    const view = render(chat(TEXT, true));
    const before = body(view);
    parser.texts = [];
    view.rerender(chat(TEXT, false));
    expect(body(view)).not.toBe(before);
    expect(parser.texts).toEqual([]);
    while (skipped(view).length) nextFrame();
    expect(body(view).innerHTML).toBe(expected);
    // The next card with this text is one from history: nothing is kept for it.
    await act(async () => {});
    render(chat(TEXT, false));
    expect(parser.texts).toEqual([TEXT]);
  });

  it("parses only the section that text arriving with the finish changes", () => {
    const view = render(chat(TEXT.slice(0, -20), true));
    parser.texts = [];
    view.rerender(chat(TEXT, false));
    expect(parser.texts.join("").length).toBeLessThan(TEXT.length / 4);
    expect(body(view).textContent).toContain("The end.");
  });

  it("starts with the blocks off screen at the height they had and gives them back over the next frames", () => {
    const view = render(chat(TEXT, true));
    view.rerender(chat(TEXT, false));
    const blocks = [...body(view).children] as HTMLElement[];
    expect(blocks).toHaveLength(BLOCKS);
    // The last block can still have grown.
    expect(skipped(view)).toEqual(blocks.slice(0, -1));
    expect(blocks[1].style.getPropertyValue("contain-intrinsic-block-size")).toBe("21px");
    nextFrame();
    const left = skipped(view).length;
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(BLOCKS - 1);
    expect(skipped(view)).toEqual(blocks.slice(0, left));
    while (skipped(view).length) nextFrame();
    expect(blocks.every((block) => !block.hasAttribute("style"))).toBe(true);
  });

  it.each([false, true])("gives every block back before a copy takes the page's styles along (selected: %s)", (selected) => {
    const page = (streaming: boolean) => <div data-radix-scroll-area-viewport="">{chat(TEXT, streaming)}</div>;
    // Every block is far below the viewport.
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      return new DOMRect(0, this.hasAttribute("data-radix-scroll-area-viewport") ? 0 : 5_000, 100, 20);
    });
    const view = render(page(true));
    view.rerender(page(false));
    expect(skipped(view).length).toBeGreaterThan(0);
    if (selected) window.getSelection()?.selectAllChildren(body(view));
    let copied = "";
    const copy = () => { copied = body(view).innerHTML; };
    document.addEventListener("copy", copy);
    body(view).dispatchEvent(new Event("copy", { bubbles: true }));
    document.removeEventListener("copy", copy);
    expect(copied).toContain("Step 3");
    expect(copied).not.toContain("content-visibility");
    window.getSelection()?.removeAllRanges();
  });

  it("gives every block back when text is selected", () => {
    const view = render(chat(TEXT, true));
    view.rerender(chat(TEXT, false));
    document.dispatchEvent(new Event("selectionchange"));
    expect(skipped(view).length).toBeGreaterThan(0);
    window.getSelection()?.selectAllChildren(body(view));
    document.dispatchEvent(new Event("selectionchange"));
    expect(skipped(view)).toEqual([]);
    window.getSelection()?.removeAllRanges();
  });

  it("keeps the line being read in place when texts above it wrap differently in the wider row", () => {
    const page = (streaming: boolean) => <div data-radix-scroll-area-viewport="">{chat(TEXT, streaming)}</div>;
    const view = render(page(true));
    const viewport = view.container.querySelector("[data-radix-scroll-area-viewport]") as HTMLElement;
    const height = (block: Element) => {
      const given = (block as HTMLElement).style.getPropertyValue("contain-intrinsic-block-size");
      return given ? parseFloat(given) : block.nodeName === "P" && !block.closest("section") ? 14 : 21;
    };
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      if (this === viewport) return new DOMRect(0, 0, 100, 200);
      let top = -viewport.scrollTop;
      for (let block = this.previousElementSibling; block; block = block.previousElementSibling) top += height(block);
      return new DOMRect(0, top, 100, height(this));
    });
    viewport.scrollTop = 1_000;
    view.rerender(page(false));
    const line = [...body(view).children].find((block) => block.getBoundingClientRect().bottom > 0) as Element;
    // What is on screen has its final layout before the first paint.
    expect(skipped(view)).not.toContain(line);
    expect(skipped(view).length).toBeGreaterThan(0);
    const top = line.getBoundingClientRect().top;
    while (skipped(view).length) {
      nextFrame();
      expect(line.getBoundingClientRect().top).toBe(top);
    }
    expect(viewport.scrollTop).toBeLessThan(1_000);
  });

  it("takes nothing over for another text, a short answer or an answer that stays in its card", async () => {
    const other = render(<>{chat(TEXT, true)}{chat(`Other. ${TEXT}`, false)}</>);
    expect(parser.texts).toContain(`Other. ${TEXT}`);
    other.unmount();
    await act(async () => {});
    const short = render(chat("Short **answer**.", true));
    short.rerender(chat("Short **answer**.", false));
    expect(skipped(short)).toEqual([]);
    const card = (streaming: boolean) => <AssistantCard entry={{ kind: "assistant", text: TEXT, streaming }} />;
    const same = render(card(true));
    same.rerender(card(false));
    expect(skipped(same)).toEqual([]);
    parser.texts = [];
    render(chat(TEXT, false));
    expect(parser.texts).toEqual([TEXT]);
  });
});
