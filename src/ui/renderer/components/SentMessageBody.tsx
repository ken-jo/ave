import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { type TranscriptControl, useExpansion } from "../state/transcript-view.js";
import { highlightText } from "../utils/html-preview.js";
import { type SentPaste, splitSentMessage } from "../utils/sent-message.js";
import { PASTE_PREVIEW_MAX_CHARS, PasteThumb } from "./AttachmentChip.js";

const FOLDED_LINES = 5;

/** The controls that keep a sent message's expansion state: its own text first, then each paste. */
export function sentMessageControls({ view, key }: TranscriptControl, text: string): TranscriptControl[] {
  const { pastes } = splitSentMessage(text);
  return Array.from({ length: pastes.length + 1 }, (_, index) => ({ view, key: JSON.stringify([key, "sent", index]) }));
}

/** A sent message: the typed words, at most five lines until opened, then one closed card per pasted text. */
export function SentMessageBody({ text, controls, reveal, searchHighlight, renderText }: {
  text: string;
  controls: TranscriptControl[];
  /** The current find match is in this message. */
  reveal: boolean;
  searchHighlight: string;
  renderText: (typed: string) => React.ReactNode;
}) {
  const { typed, pastes } = useMemo(() => splitSentMessage(text), [text]);
  const query = searchHighlight.toLowerCase();
  const holdsMatch = (value: string) => reveal && !!query && value.toLowerCase().includes(query);
  return <>
    {(typed || !pastes.length) && <TypedText control={controls[0]} text={typed} reveal={holdsMatch(typed)} query={query}>{renderText(typed)}</TypedText>}
    {pastes.map((paste, index) => (
      <PasteCard key={controls[index + 1].key} paste={paste} control={controls[index + 1]} reveal={holdsMatch(paste.text)} searchHighlight={searchHighlight} />
    ))}
  </>;
}

/** A find match opens the control that holds it. It stays open, and the person can close it, during the find and after. */
function useFoundExpansion(control: TranscriptControl, reveal: boolean, query: string) {
  const { open, toggle } = useExpansion(control);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new match opens it; the person closing it must not.
  useLayoutEffect(() => { if (reveal && !open) toggle(); }, [reveal, query]);
  return { open, toggle };
}

/** What a selection covers up to its last selectable character. A triple click ends its range at the start of the next
 * selectable text, past cards that it does not select. */
function selectedRange(selection: Selection): Range {
  const range = selection.getRangeAt(0).cloneRange();
  if (range.endOffset > 0) return range;
  const texts = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  texts.currentNode = range.endContainer;
  for (let node = texts.previousNode(); node && range.intersectsNode(node); node = texts.previousNode()) {
    if (!node.textContent || node.parentElement?.closest("button, .select-none, [hidden], [aria-hidden=true]")) continue;
    range.setEnd(node, node.textContent.length);
    break;
  }
  return range;
}

function TypedText({ control, text, reveal, query, children }: {
  control: TranscriptControl; text: string; reveal: boolean; query: string; children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const { open, toggle } = useFoundExpansion(control, reveal, query);
  const [long, setLong] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const node = body.current;
    if (!node || !text) return;
    const measure = () => setLong(node.scrollHeight > parseFloat(getComputedStyle(node).lineHeight) * FOLDED_LINES + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);
  return <>
    <div
      ref={body}
      id={id}
      className={`cursor-text select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere]${open ? ""
        // Tabbing to a file mention below the fold must not leave the focus out of sight.
        : " max-h-[5lh] overflow-hidden has-[:focus-visible]:max-h-none"}`}
    >
      {children}
    </div>
    {long && (
      <button type="button" aria-expanded={open} aria-controls={id} onClick={toggle}
        className="mt-1 select-none rounded text-micro text-message-user-action hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        {t(open ? "sentMessage.showLess" : "sentMessage.showAll")}
      </button>
    )}
  </>;
}

function PasteCard({ paste, control, reveal, searchHighlight }: {
  paste: SentPaste; control: TranscriptControl; reveal: boolean; searchHighlight: string;
}) {
  const { t } = useTranslation();
  const { open, toggle } = useFoundExpansion(control, reveal, searchHighlight);
  const [blocks, setBlocks] = useState(1);
  const box = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLSpanElement>(null);
  const before = useRef<HTMLSpanElement>(null);
  const after = useRef<HTMLSpanElement>(null);
  const id = useId();
  const { text, header, footer } = paste;

  const edges = useMemo(() => {
    const match = reveal ? text.toLowerCase().indexOf(searchHighlight.toLowerCase()) + searchHighlight.length : 0;
    const ends = [0];
    for (let end = 0; open && end < text.length && (ends.length <= blocks || end < match);) {
      end = Math.min(text.length, end + PASTE_PREVIEW_MAX_CHARS);
      // Never cut a surrogate pair in half.
      if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end--;
      ends.push(end);
    }
    return ends;
  }, [text, blocks, open, reveal, searchHighlight]);
  const shownBlocks = edges.length - 1;
  const shown = edges[shownBlocks];
  const more = open && shown < text.length;

  // An observer reports a sentinel that stays in view only once, so every block gets a new one.
  useEffect(() => {
    if (!more || !shown || !sentinel.current) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      setBlocks(shownBlocks + 1);
    }, { root: box.current, rootMargin: "600px 0px" });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [more, shown, shownBlocks]);

  // What a find match opened stays open when find closes.
  useLayoutEffect(() => { if (shownBlocks > blocks) setBlocks(shownBlocks); }, [shownBlocks, blocks]);

  useLayoutEffect(() => {
    const hit = open && reveal && searchHighlight && box.current?.querySelector("mark");
    if (hit && box.current) box.current.scrollTop += hit.getBoundingClientRect().top - box.current.getBoundingClientRect().top;
  }, [reveal, open, searchHighlight]);

  // The markers and the text not laid out are absent from the page, yet a selection across the card covers them. Put them in
  // for the length of the copy, so the clipboard gets the message as it was sent.
  useEffect(() => {
    const parts = [[before, `\n${header}\n`], [after, `${text.slice(shown)}\n${footer}\n`]] as const;
    const clear = () => {
      for (const [{ current }] of parts) if (current) { current.textContent = ""; current.hidden = true; }
    };
    const fill = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) return;
      const [whole, covered] = [selection.getRangeAt(0), selectedRange(selection)];
      const has = (range: Range, { current }: typeof before) => current !== null && range.intersectsNode(current);
      // A selection that comes in above the card and leaves below it covers the text not laid out as well.
      const crossed = [has(covered, before), has(covered, after) || (has(covered, before) && has(whole, after))];
      parts.forEach(([{ current }, value], index) => {
        if (current && crossed[index]) { current.hidden = false; current.textContent = value; }
      });
      setTimeout(clear, 0);
    };
    window.addEventListener("copy", fill, true);
    return () => { window.removeEventListener("copy", fill, true); clear(); };
  }, [header, footer, text, shown]);

  const copied = "absolute h-px w-px select-text overflow-hidden whitespace-pre";
  // Inside the open box, or the copy gets a line break where the box ends.
  const rest = <span ref={after} hidden aria-hidden="true" className={copied} />;
  return (
    <div data-testid="sent-paste-card" className="mt-2 min-w-0 rounded-md border border-border bg-background text-foreground first:mt-0">
      <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={toggle}
        className="flex w-full min-w-0 select-none items-center gap-2 rounded-md p-1.5 text-left hover:bg-muted/(--opacity-muted) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        <PasteThumb />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-dense">{t("attachmentChip.pasteLabel", { n: paste.n })}</span>
          <span className="block truncate text-tiny text-muted-foreground">
            {t("attachmentChip.pasteLinesChars", { lines: paste.lines, chars: text.length })}
          </span>
        </span>
        {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
      </button>
      <span ref={before} hidden aria-hidden="true" className={copied} />
      {open ? (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard user must be able to scroll the text.
        <section ref={box} id={id} tabIndex={0} aria-label={t("attachmentChip.pastedTextOriginal", { n: paste.n })}
          className="relative max-h-[16rem] cursor-text select-text overflow-y-auto [scrollbar-gutter:stable] whitespace-pre-wrap break-words border-t border-border px-2 py-1.5 font-mono text-dense [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-ring">
          {/* One text node per block: growing a shared node would drop a selection inside it. */}
          {searchHighlight ? highlightText(text.slice(0, shown), searchHighlight)
            : edges.slice(1).map((end, index) => <Fragment key={end}>{text.slice(edges[index], end)}</Fragment>)}
          {rest}
          {more && <span ref={sentinel} data-paste-more="" aria-hidden="true" className="block h-px" />}
        </section>
      ) : rest}
    </div>
  );
}
