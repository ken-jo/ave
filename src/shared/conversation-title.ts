import { stagedEnvelopeTitle } from "./staged-origins.js";
import { sessionDisplayTitle } from "./suggestions-session.js";

/** A transcript-derived conversation name is at most this many code points. */
export const CONVERSATION_TITLE_MAX_CHARS = 80;

/** The conversation list and approval surfaces share stored-title and transcript naming rules. */
export function resolveConversationTitle(
  session: { sessionId: string; title?: string; messages?: readonly unknown[] | null; routineTitle?: string },
  translate: (key: string, params?: Record<string, string>) => string,
): string {
  let lastUser = "";
  let lastContent = "";
  for (const message of session.messages ?? []) {
    if (message === null || typeof message !== "object") continue;
    const { role, content, meta } = message as Record<string, unknown>;
    if (typeof content !== "string" || !content.trim()) continue;
    if (meta !== null && typeof meta === "object") {
      const metadata = meta as Record<string, unknown>;
      if (metadata.resumesInterruptedTurn === true || metadata.hostInjectionId !== undefined || metadata.subAgentReport !== undefined) continue;
    }
    lastContent = ownWords(unwrapStagedText(content, translate)).replace(/\s+/g, " ").trim();
    if (role === "user") lastUser = lastContent;
  }
  const transcriptTitle = truncateCodePoints(lastUser || lastContent, CONVERSATION_TITLE_MAX_CHARS);
  return sessionDisplayTitle(session.sessionId,
    session.title || transcriptTitle || session.routineTitle
      || translate("be_memoryManager.sessionTitleShort", { id: session.sessionId.slice(0, 8) }), translate);
}

const PASTED_BLOCK_RE = /^----- Pasted text #(\d+) \(\d+ lines\) -----\n([\s\S]*?)\n----- end Pasted text #\1 -----$/gm;

// The composer's chip for the same paste, as the chat row shows it.
const PASTED_CHIP_RE = /\[Pasted text #\d+(?:\s+\+\d+\s+lines)?\]/g;

/** A title names what the person typed; pasted text counts only when there is nothing else, and never its markers. */
export function ownWords(text: string): string {
  const pasted: string[] = [];
  const typed = text.replace(PASTED_BLOCK_RE, (_block: string, _n: string, body: string) => {
    pasted.push(body);
    return " ";
  }).replace(PASTED_CHIP_RE, " ");
  return typed.trim() ? typed : pasted.join(" ");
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
