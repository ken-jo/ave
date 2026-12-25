import { randomUUID } from "node:crypto";
import { formatBytes } from "../lib/turn-summary-format.js";
import { approvalFileData } from "../shared/approval-file-data.js";
import type { OutputCardArgsPart, RequestedOutputCardView } from "../shared/requested-output-card.js";

/** The arguments with each encoded file taken out and described, or undefined when they hold none. The page words and escapes the description. */
function argsWithFilesNamed(argsText: string): readonly OutputCardArgsPart[] | undefined {
  const files: Exclude<OutputCardArgsPart, string>[] = [];
  const mark = randomUUID();
  let args: unknown;
  try { args = JSON.parse(argsText); } catch { return undefined; }
  const text = JSON.stringify(args, function (this: unknown, _key: string, value: unknown) {
    const data = approvalFileData(value, this);
    if (data === undefined) return value;
    files.push({
      size: `${data.approximate ? "~" : ""}${formatBytes(data.bytes)}`,
      ...(data.type === undefined ? {} : { type: data.type }),
      ...(data.name === undefined ? {} : { name: data.name }),
    });
    return mark;
  }, 2);
  if (files.length === 0) return undefined;
  return text.split(JSON.stringify(mark)).flatMap((part, index) => {
    const file = files[index];
    return file === undefined ? [part] : [part, file];
  });
}

/** Cards whose arguments carry encoded files also say which files those are. The full arguments stay in the card. */
export function nameOutputCardFiles(cards: readonly RequestedOutputCardView[]): readonly RequestedOutputCardView[] {
  return cards.map(card => {
    const argsParts = "content" in card ? argsWithFilesNamed(card.content.argsText) : undefined;
    return argsParts === undefined ? card : { ...card, argsParts };
  });
}
