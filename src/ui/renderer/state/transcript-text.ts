import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { detectFromStream } from "../../../lib/stream-markers.js";
import type { ProcessingDisplayLevel } from "../../../shared/processing-display-level.js";
import type { TranscriptTurn } from "../hooks/use-transcript-turns.js";
import { shouldShowAssistantEntry } from "../utils/processing-display-policy.js";

type AssistantEntry = Extract<ChatEntry, { kind: "assistant" }>;

const copyTextByEntry = new WeakMap<AssistantEntry, string>();

/** What the copy button of an answer gives. */
export function assistantCopyText(entry: AssistantEntry): string | undefined {
  let text = copyTextByEntry.get(entry);
  if (text === undefined) {
    text = detectFromStream(entry.text || "").cleanedText;
    copyTextByEntry.set(entry, text);
  }
  return text || undefined;
}

/** The sent messages and the answers, each as its own Copy gives it, with the one being written as far as it is shown. The
 * steps of the work, error notices, times and labels are not part of it. */
export function transcriptText(turns: TranscriptTurn[], level: ProcessingDisplayLevel): string {
  return turns.flatMap(({ entries, classes, active }) => entries.map((entry, i) => {
    if (entry.kind === "user") return entry.text;
    if (entry.kind !== "assistant" || entry.systemNotice) return undefined;
    const shown = classes.get(i);
    const written = active && i === entries.length - 1 && entry.phase !== "work" && entry.phase !== "status";
    return (shown !== "intermediate" || written) && shouldShowAssistantEntry(entry, shown, level) ? assistantCopyText(entry) : undefined;
  })).filter(Boolean).join("\n\n");
}
