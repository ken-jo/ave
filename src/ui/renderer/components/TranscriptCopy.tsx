import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { fileMentionReferenceLabel, parseFileMentionReferences } from "../../../shared/file-mention-reference.js";
import { type CopyText, read } from "../state/transcript-selection.js";
import type { transcriptMessages } from "../state/transcript-text.js";
import { splitSentMessage } from "../utils/sent-message.js";
import { AnswerForCopy } from "./AssistantCard.js";

/** A sent message as the page shows it: file mentions by name where it can open them, and the pasted texts in full after the typed words. */
function sentText(message: string, mentions: boolean): string {
  const { typed, pastes } = splitSentMessage(message);
  let shown = typed;
  try {
    for (const { start, end, reference } of mentions ? parseFileMentionReferences(typed).reverse() : []) {
      shown = shown.slice(0, start) + fileMentionReferenceLabel(reference) + shown.slice(end);
    }
  } catch {
    // The page shows it as sent as well.
  }
  return [shown, ...pastes.map(({ header, text, footer }) => `${header}\n${text}\n${footer}`)].filter(Boolean).join("\n\n");
}

/** Messages for the clipboard: their own text, and the answers formatted as the page shows them. Next to a part of the page the
 * plain text is `drawn` as well. */
export function transcriptCopy(messages: ReturnType<typeof transcriptMessages>, drawn: boolean, mentions: boolean): CopyText {
  const host = document.createElement("div");
  const root = createRoot(host);
  flushSync(() => root.render(messages.map(({ entry, text }, i) => entry.kind === "assistant"
    // biome-ignore lint/suspicious/noArrayIndexKey: drawn once.
    ? <div key={i}><AnswerForCopy entry={entry} /></div>
    // biome-ignore lint/suspicious/noArrayIndexKey: drawn once.
    : <p key={i} style={{ whiteSpace: "pre-wrap" }}>{sentText(text, mentions)}</p>)));
  const html = host.innerHTML;
  const text = (drawn ? Array.from(host.children, message => read([message]).text.trim()) : messages.map(({ text }) => text)).join("\n\n");
  root.unmount();
  return { text, html };
}
