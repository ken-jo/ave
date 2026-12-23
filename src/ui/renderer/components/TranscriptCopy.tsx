import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { CopyText } from "../state/transcript-selection.js";
import type { transcriptMessages } from "../state/transcript-text.js";
import { AnswerForCopy } from "./AssistantCard.js";

/** Messages for the clipboard: their own text, and the answers formatted as the page shows them. */
export function transcriptCopy(messages: ReturnType<typeof transcriptMessages>): CopyText {
  const host = document.createElement("div");
  const root = createRoot(host);
  flushSync(() => root.render(messages.map(({ entry, text }, i) => entry.kind === "assistant"
    // biome-ignore lint/suspicious/noArrayIndexKey: drawn once.
    ? <AnswerForCopy key={i} entry={entry} />
    // biome-ignore lint/suspicious/noArrayIndexKey: drawn once.
    : <p key={i} style={{ whiteSpace: "pre-wrap" }}>{text}</p>)));
  const html = host.innerHTML;
  root.unmount();
  return { text: messages.map(({ text }) => text).join("\n\n"), html };
}
