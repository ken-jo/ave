import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { detectFromStream } from "../../../lib/stream-markers.js";
import type { ProcessingDisplayLevel } from "../../../shared/processing-display-level.js";
import type { TranscriptTurn } from "../hooks/use-transcript-turns.js";
import { shouldShowAssistantEntry } from "../utils/processing-display-policy.js";
import { childControl, type TranscriptView } from "./transcript-view.js";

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

/** Whether the user closed the steps that the answer being written still belongs to. */
function folded(view: TranscriptView, { identity, entries, classes }: TranscriptTurn) {
  let first = entries.length - 1;
  while (classes.get(first - 1) === "intermediate" || entries[first - 1]?.kind === "ask_user_answer") first--;
  while (classes.get(first) !== "intermediate") first++;
  const [start] = entries;
  const prompt = start.kind === "user" ? start.text : start.kind === "imported_trigger" ? start.prompt : undefined;
  return view.mask(childControl(view, identity, "work", first, undefined, prompt), true) > 0n;
}

/** The sent messages and the answers, each as its own Copy gives it, with the one being written as far as it is shown. The
 * steps of the work, error notices, times and labels are not part of it. */
export function transcriptText(turns: TranscriptTurn[], level: ProcessingDisplayLevel, view: TranscriptView): string {
  return turns.flatMap(turn => turn.entries.map((entry, i) => {
    if (entry.kind === "user") return entry.text;
    if (entry.kind !== "assistant" || entry.systemNotice) return undefined;
    const shown = turn.classes.get(i);
    if (!shouldShowAssistantEntry(entry, shown, level)) return undefined;
    const written = turn.active && i === turn.entries.length - 1 && entry.phase !== "work" && entry.phase !== "status";
    return shown !== "intermediate" || (written && !folded(view, turn)) ? assistantCopyText(entry) : undefined;
  })).filter(Boolean).join("\n\n");
}
