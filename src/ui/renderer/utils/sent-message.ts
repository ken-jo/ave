import { pastedAttachmentSpans } from "../../../shared/file-mention-reference.js";

export interface SentPaste {
  n: number;
  lines: number;
  text: string;
  /** The marker lines as sent. Copying a selection across the paste puts them back. */
  header: string;
  footer: string;
}

/** Split a sent message into the typed words and its pastes. A block that does not hold the line count its header states
 * stays in the typed words, markers included, so nothing is hidden on a guess. */
export function splitSentMessage(text: string): { typed: string; pastes: SentPaste[] } {
  const pastes: SentPaste[] = [];
  const typed: string[] = [];
  let position = 0;
  for (const { start, end } of pastedAttachmentSpans(text)) {
    const bodyStart = text.indexOf("\n", start) + 1;
    const header = text.slice(start, bodyStart - 1);
    const [, n, lines] = /#(\d+) \((\d+) lines\)/.exec(header) ?? [];
    const footer = `----- end Pasted text #${n} -----`;
    const body = text.slice(bodyStart, end - footer.length - 1);
    if (bodyStart === 0 || text.slice(bodyStart + body.length, end) !== `\n${footer}` || body.split("\n").length !== Number(lines)) continue;
    pastes.push({ n: Number(n), lines: Number(lines), text: body, header, footer });
    typed.push(text.slice(position, start));
    position = end;
  }
  if (!pastes.length) return { typed: text, pastes };
  typed.push(text.slice(position));
  // The composer surrounds each block with blank lines that the person did not type. Words that went on behind the chip lose
  // the space there; words on a line of their own keep their indentation.
  const own = typed.map(part => part.replace(/^(?:\n\n[ \t]+(?=\S)|(?:[ \t]*\n)+)/, "").trimEnd());
  return { typed: own.filter(Boolean).join("\n"), pastes };
}

/** One line that names a message without printing its pastes, each as the marker the composer showed for it. */
export function sentMessageLabel(text: string): string {
  const { typed, pastes } = splitSentMessage(text);
  return [typed, ...pastes.map(paste => `[Pasted text #${paste.n} +${paste.lines} lines]`)].filter(Boolean).join(" ");
}
