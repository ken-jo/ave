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

type Message = Extract<ChatEntry, { kind: "user" | "assistant" }>;

/** The sent messages and the answers, each with the text that its own Copy gives, with the one being written as far as it is
 * shown. The steps of the work, error notices, times and labels are not part of it. */
export function transcriptMessages(turns: TranscriptTurn[], level: ProcessingDisplayLevel) {
  return turns.flatMap(turn => turn.entries.flatMap((entry, i): { entry: Message; text: string }[] => {
    if (entry.kind === "user") return entry.text ? [{ entry, text: entry.text }] : [];
    if (entry.kind !== "assistant" || entry.systemNotice) return [];
    const shown = turn.classes.get(i);
    if (!shouldShowAssistantEntry(entry, shown, level)) return [];
    const text = shown !== "intermediate" ? assistantCopyText(entry) : undefined;
    return text ? [{ entry, text }] : [];
  }));
}
