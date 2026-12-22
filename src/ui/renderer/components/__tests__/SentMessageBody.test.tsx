import { triggerIntersection } from "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { TranscriptRenderer } from "../TranscriptRenderer.js";
import { TranscriptWithView } from "../../../../__tests__/support/transcript-renderer.js";
import { t } from "../../../../i18n/runtime.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import type { Attachment } from "../../types/attachments.js";
import { useTranscriptView } from "../../state/transcript-view.js";
import { composeOutgoing } from "../../utils/compose.js";

const log = Array.from({ length: 6000 }, (_, i) => `line ${i} 😀`).join("\n");
const paste = (n: number, text: string): Attachment => ({ id: String(n), kind: "paste", n, text, lines: text.split("\n").length, chars: text.length });
const sent = (raw: string, ...attachments: Attachment[]) => composeOutgoing({ raw, activePreset: null, attachments }).text;

function draw(text: string, query = "") {
  const entries: ChatEntry[] = [{ kind: "user", text, messageId: "u" }];
  return <TooltipProvider><TranscriptWithView entries={entries} currentSessionId="s" streaming={false}
    search={{ searchOpen: !!query, searchMatches: query ? [0] : [], searchMatchSet: new Set(query ? [0] : []), searchIdx: 0, searchHighlight: query }} />
  </TooltipProvider>;
}

function Transcript({ entries, round }: { entries: ChatEntry[]; round: number }) {
  const view = useTranscriptView({ tile: "tile", scope: "main", lineage: "s" });
  return <TooltipProvider><TranscriptRenderer key={round} entries={entries} currentSessionId="s" streaming={false} view={view} /></TooltipProvider>;
}

// The test page has no layout: 20px lines, and as many of them as the text holds.
function layOut() {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function(this: HTMLElement) {
    return 20 * (this.textContent ?? "").split("\n").length;
  });
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((node, pseudo) => {
    const style = computed(node, pseudo);
    Object.defineProperty(style, "lineHeight", { value: "20px", configurable: true });
    return style;
  });
}

describe("sent message", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.getSelection()?.removeAllRanges();
  });

  it("shows a pasted text as a closed card below the typed words and continues it by itself once opened", async () => {
    const user = userEvent.setup();
    const view = render(draw(sent("Why does it fail? [Pasted text #1 +6000 lines] Be brief.", paste(1, log))));
    const bubble = view.getByTestId("user-message-bubble");
    const card = view.getByRole("button", { name: new RegExp(t("attachmentChip.pasteLabel", { n: 1 })) });
    expect(bubble.textContent).toMatch(/^Why does it fail\?\nBe brief\./);
    expect(bubble.textContent).not.toContain("-----");
    expect(bubble.textContent).not.toContain("line 0 ");
    expect(card).toHaveAttribute("aria-expanded", "false");
    expect(card).toHaveTextContent(t("attachmentChip.pasteLinesChars", { lines: 6000, chars: log.length }));
    card.focus();
    await user.keyboard("{Enter}");
    expect(card).toHaveAttribute("aria-expanded", "true");
    const box = view.getByRole("region", { name: t("attachmentChip.pastedTextOriginal", { n: 1 }) });
    let shown = 0;
    for (let more = box.querySelector("[data-paste-more]"); more; more = box.querySelector("[data-paste-more]")) {
      expect(box.textContent?.length).toBeGreaterThan(shown);
      shown = box.textContent?.length ?? 0;
      const sentinel = more;
      act(() => { expect(triggerIntersection(sentinel, true, box)).toBe(1); });
    }
    expect(shown).toBeGreaterThan(0);
    expect(box.textContent).toBe(log);
    await user.keyboard("{Enter}");
    expect(card).toHaveAttribute("aria-expanded", "false");
  });

  it("gives each paste its card and keeps a quoted message with markers inside one", () => {
    const quoted = sent("[Pasted text #2]", paste(2, "inner"));
    const view = render(draw(sent("[Pasted text #1]", paste(1, quoted))));
    fireEvent.click(view.getByTestId("sent-paste-card").querySelector("button") ?? view.container);
    expect(view.getByRole("region").textContent).toBe(quoted);
    view.unmount();
    const two = render(draw(sent("[Pasted text #1] and [Pasted text #2]", paste(1, "first"), paste(2, "second"))));
    expect(two.getAllByTestId("sent-paste-card")).toHaveLength(2);
    expect(two.getByTestId("user-message-bubble").textContent).toMatch(/^and/);
  });

  it("shows a block whose line count does not fit as it was sent", () => {
    const text = "See\n\n----- Pasted text #1 (9 lines) -----\nonly one\n----- end Pasted text #1 -----";
    const view = render(draw(text));
    expect(view.getByTestId("user-message-bubble").textContent).toBe(text);
    expect(view.queryByTestId("sent-paste-card")).toBeNull();
  });

  it("folds typed words after five lines behind a control that the keyboard and a screen reader can use", async () => {
    layOut();
    const user = userEvent.setup();
    const short = render(draw("1\n2\n3\n4\n5"));
    expect(short.queryByRole("button", { name: t("sentMessage.showAll") })).toBeNull();
    short.unmount();
    const view = render(draw("1\n2\n3\n4\n5\n6"));
    const control = view.getByRole("button", { name: t("sentMessage.showAll") });
    const body = document.getElementById(control.getAttribute("aria-controls") ?? "");
    expect(control).toHaveAttribute("aria-expanded", "false");
    expect(body).toHaveClass("max-h-[5lh]");
    // Folding is visual only: assistive technology and a selection still get every line.
    expect(body?.textContent).toBe("1\n2\n3\n4\n5\n6");
    control.focus();
    await user.keyboard(" ");
    expect(view.getByRole("button", { name: t("sentMessage.showLess") })).toHaveAttribute("aria-expanded", "true");
    expect(body).not.toHaveClass("max-h-[5lh]");
  });

  it("keeps an opened card open when its row is drawn again", () => {
    const entries: ChatEntry[] = [{ kind: "user", text: sent("[Pasted text #1] [Pasted text #2]", paste(1, "one"), paste(2, "two")), messageId: "u" }];
    const view = render(<Transcript entries={entries} round={1} />);
    const card = (n: number) => view.getByRole("button", { name: new RegExp(t("attachmentChip.pasteLabel", { n })) });
    fireEvent.click(card(2));
    const before = card(2);
    view.rerender(<Transcript entries={entries} round={2} />);
    expect(card(2)).not.toBe(before);
    expect(card(2)).toHaveAttribute("aria-expanded", "true");
    expect(card(1)).toHaveAttribute("aria-expanded", "false");
  });

  it.each([["closed", false], ["open", true]])("copies the whole pasted text and its markers from a selection across a %s card", (_name, open) => {
    vi.useFakeTimers();
    try {
      const view = render(draw(sent("Look [Pasted text #1]", paste(1, log))));
      const bubble = view.getByTestId("user-message-bubble");
      if (open) fireEvent.click(view.getByRole("button", { name: new RegExp(t("attachmentChip.pasteLabel", { n: 1 })) }));
      const before = bubble.textContent;
      window.getSelection()?.selectAllChildren(bubble);
      let copied = "";
      document.addEventListener("copy", () => { copied = window.getSelection()?.toString() ?? ""; }, { once: true });
      fireEvent.copy(bubble);
      expect(copied).toContain("Look");
      expect(copied).toContain("\n----- Pasted text #1 (6000 lines) -----\n");
      expect(copied).toContain(`${log}\n----- end Pasted text #1 -----\n`);
      vi.runAllTimers();
      expect(bubble.textContent).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an open card in line and its end marker in the flow of the shown text", () => {
    vi.useFakeTimers();
    try {
      const view = render(draw(sent("Look [Pasted text #1]", paste(1, log))));
      const bubble = view.getByTestId("user-message-bubble");
      fireEvent.click(view.getByRole("button", { name: new RegExp(t("attachmentChip.pasteLabel", { n: 1 })) }));
      const box = view.getByRole("region");
      // A scrollbar that takes its width after layout pushes the message past the column's right edge.
      expect(box).toHaveClass("[scrollbar-gutter:stable]");
      window.getSelection()?.selectAllChildren(bubble);
      fireEvent.copy(bubble);
      // Leaving the box would put a line break into the copied text.
      expect(box.textContent).toBe(`${log}\n----- end Pasted text #1 -----\n`);
      vi.runAllTimers();
      expect(box.textContent).not.toContain("-----");
    } finally {
      vi.useRealTimers();
    }
  });

  it("copies only what a triple click selects, and a card that the selection enters above and leaves below", () => {
    vi.useFakeTimers();
    const next = document.createElement("p");
    next.textContent = "10:42";
    try {
      const view = render(draw(sent("Look here [Pasted text #1]", paste(1, log))));
      document.body.append(next);
      const bubble = view.getByTestId("user-message-bubble");
      const words = within(bubble).getByText("Look here").firstChild;
      if (!words) throw new Error("Missing typed words");
      // The browser ends a triple click at the start of the next selectable text.
      const copy = (from: Node, offset: number) => {
        window.getSelection()?.setBaseAndExtent(from, offset, next.firstChild ?? next, 0);
        let copied = "";
        document.addEventListener("copy", () => { copied = window.getSelection()?.toString() ?? ""; }, { once: true });
        fireEvent.copy(bubble);
        vi.runAllTimers();
        return copied;
      };
      expect(copy(words, 0)).not.toContain("line 0 ");
      fireEvent.click(view.getByRole("button", { name: new RegExp(t("attachmentChip.pasteLabel", { n: 1 })) }));
      const shown = view.getByRole("region").firstChild;
      const line = shown?.textContent?.lastIndexOf("\n") ?? 0;
      if (!shown) throw new Error("Missing pasted text");
      expect(copy(shown, line + 1)).toBe(shown.textContent?.slice(line + 1));
      expect(copy(words, 0)).toContain(`\n----- Pasted text #1 (6000 lines) -----\n${log}\n----- end Pasted text #1 -----\n`);
    } finally {
      next.remove();
      vi.useRealTimers();
    }
  });

  it("keeps the indentation of a line typed below a paste", () => {
    const view = render(draw(sent("[Pasted text #1 +1 lines]\n    return x", paste(1, "one"))));
    expect(view.getByTestId("user-message-bubble").textContent).toMatch(/^ {4}return x/);
  });

  it("opens the card or the folded words that hold the current find match and leaves them to the person", () => {
    layOut();
    const text = sent("1\n2\n3\n4\n5\n6 typed\n[Pasted text #1]", paste(1, log));
    const view = render(draw(text));
    const card = () => view.getByRole("button", { name: new RegExp(t("attachmentChip.pasteLabel", { n: 1 })) });
    view.rerender(draw(text, "LINE 5999"));
    expect(card()).toHaveAttribute("aria-expanded", "true");
    expect(view.getByRole("region").querySelector("mark")?.textContent).toBe("line 5999");
    expect(view.getByRole("button", { name: t("sentMessage.showAll") })).toBeTruthy();
    view.rerender(draw(text));
    expect(view.getByRole("region").textContent).toContain("line 5999");
    view.rerender(draw(text, "LINE 5999"));
    fireEvent.click(card());
    expect(card()).toHaveAttribute("aria-expanded", "false");
    view.rerender(draw(text, "typed"));
    expect(card()).toHaveAttribute("aria-expanded", "false");
    expect(view.getByRole("button", { name: t("sentMessage.showLess") })).toBeTruthy();
    view.rerender(draw(text));
    expect(view.getByRole("button", { name: t("sentMessage.showLess") })).toBeTruthy();
  });
});
