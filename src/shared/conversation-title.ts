import { stagedEnvelopeTitle } from "./staged-origins.js";
import { sessionDisplayTitle } from "./suggestions-session.js";

/** A transcript-derived conversation name is at most this many code points. */
export const CONVERSATION_TITLE_MAX_CHARS = 80;

/** The conversation list and approval surfaces share stored-title and transcript naming rules. A transcript-derived title is the
 * first user message, so it is fixed by the first exchange and does not change every turn; host-written rows (resume
 * instructions, injections, sub-agent reports, compaction boundaries) never name a conversation. */
export function resolveConversationTitle(
  session: { sessionId: string; title?: string; messages?: readonly unknown[] | null; routineTitle?: string },
  translate: (key: string, params?: Record<string, string>) => string,
): string {
  const transcriptTitle = transcriptConversationTitle(session.messages, translate);
  return sessionDisplayTitle(session.sessionId,
    session.title || transcriptTitle || session.routineTitle
      || translate("be_memoryManager.sessionTitleShort", { id: session.sessionId.slice(0, 8) }), translate);
}

/** The stand-in for "no title" spells the conversation's id short. It tells conversations apart in a list, but an id is no
 * name a person knows a conversation by, so a sentence that names the conversation leaves it out. */
export function isIdStandInTitle(sessionId: string, title: string): boolean {
  return sessionId.length >= 8 && title.includes(sessionId.slice(0, 8));
}

/** The title a transcript gives a conversation: its first user message, else its first content; "" when it has neither. Compaction
 * removes the first request from the transcript, so the repository stores this as the conversation's title before it does. */
export function transcriptConversationTitle(
  messages: readonly unknown[] | null | undefined,
  translate: (key: string, params?: Record<string, string>) => string,
): string {
  let firstUser = "";
  let firstContent = "";
  for (const message of messages ?? []) {
    if (message === null || typeof message !== "object") continue;
    const { role, content, meta } = message as Record<string, unknown>;
    if (typeof content !== "string" || !content.trim()) continue;
    if (meta !== null && typeof meta === "object") {
      const metadata = meta as Record<string, unknown>;
      if (metadata.resumesInterruptedTurn === true || metadata.hostInjectionId !== undefined || metadata.subAgentReport !== undefined
        || metadata.compactBoundary === true) continue;
    }
    const text = ownWords(unwrapStagedText(content, translate)).replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (!firstContent) firstContent = text;
    if (role === "user") {
      firstUser = text;
      break;
    }
  }
  return truncateCodePoints(firstUser || firstContent, CONVERSATION_TITLE_MAX_CHARS);
}

// The composer writes each paste as this header, exactly as many lines as it counts, then the end marker.
const PASTED_HEADER_RE = /^----- Pasted text #(\d+) \((\d+) lines\) -----$/;

// The composer's chip for the same paste, as the chat row shows it.
const PASTED_CHIP_RE = /\[Pasted text #\d+(?:\s+\+\d+\s+lines)?\]/g;

/** A title names what the person typed; pasted text counts only when there is nothing else, and never its markers. A paste
 * spans the line count its header states, so an end marker inside the pasted text cannot end it early; a block that does not
 * close where its count says leaves everything after its header pasted. */
export function ownWords(text: string): string {
  const lines = text.split("\n");
  const typed: string[] = [];
  const pasted: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const header = PASTED_HEADER_RE.exec(line);
    if (!header) {
      typed.push(line);
      continue;
    }
    const count = Number(header[2]);
    if (lines[index + 1 + count] !== `----- end Pasted text #${header[1]} -----`) {
      pasted.push(lines.slice(index + 1).join("\n"));
      break;
    }
    pasted.push(lines.slice(index + 1, index + 1 + count).join("\n"));
    index += count + 1;
  }
  const own = typed.join("\n").replace(PASTED_CHIP_RE, " ");
  return own.trim() ? own : pasted.join(" ");
}

/** A staged envelope reads as its title (or, for `body`, its text) and an empty one as its kind's label, never as its provenance tag; other text is returned as is. */
export function unwrapStagedText(
  text: string,
  translate: (key: string) => string,
  part: "title" | "body" = "title",
): string {
  const staged = stagedEnvelopeTitle(text);
  return staged ? staged[part] || translate(staged.kind.labelKey) : text;
}

/** Cut to at most `max` code points, so an emoji or other astral character at the boundary is never split into a lone surrogate. */
export function truncateCodePoints(text: string, max: number): string {
  const codePoints = [...text];
  return codePoints.length > max ? codePoints.slice(0, max).join("") : text;
}
