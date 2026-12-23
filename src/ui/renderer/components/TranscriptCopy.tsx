import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { type CopyText, read } from "../state/transcript-selection.js";
import type { transcriptMessages } from "../state/transcript-text.js";
import { AnswerForCopy } from "./AssistantCard.js";

/** Messages for the clipboard: their own text, and the answers formatted as the page shows them. Next to a part of the page the
 * plain text is `drawn` as well. */
export function transcriptCopy(messages: ReturnType<typeof transcriptMessages>, drawn: boolean): CopyText {
  const host = document.createElement("div");
  const root = createRoot(host);
  flushSync(() => root.render(messages.map(({ entry, text }, i) => entry.kind === "assistant"
    // biome-ignore lint/suspicious/noArrayIndexKey: drawn once.
    ? <div key={i}><AnswerForCopy entry={entry} /></div>
    // biome-ignore lint/suspicious/noArrayIndexKey: drawn once.
    : <p key={i} style={{ whiteSpace: "pre-wrap" }}>{text}</p>)));
  const html = host.innerHTML;
  const text = (drawn ? Array.from(host.children, message => read([message]).text.trim()) : messages.map(({ text }) => text)).join("\n\n");
  root.unmount();
  return { text, html };
}
