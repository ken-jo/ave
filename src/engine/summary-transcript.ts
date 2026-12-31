import { tokenPrefixEnd, tokenSuffixStart } from "../shared/token-estimate.js";
import { estimateTokens } from "./auto-compact.js";
import { userContentText, type GenericMessage } from "./llm/types.js";
import { prepareMarkedToolResultsForWire } from "./wire-serialize.js";

export interface TranscriptLine {
  head: string;
  body: string;
  /** A schedule result envelope is `whole`: cutting it would lose its provenance or its closing fence. */
  kind: "tool" | "assistant" | "user" | "whole";
}

/** What a cut row keeps at least; a row at or below it is left out rather than cut. */
const KEPT_ROW_TOKENS = 400;
/** A real count may lie above Ave's estimate, so a request that is to stay below a price step is estimated this far below it. */
const PRICE_STEP_SHARE = 0.8;
/** How far above a price step a request still counts as a little above it. */
const PRICE_STEP_REACH = 1.25;

const leftOut = (characters: number) => `[… ${characters} characters left out …]`;
const lineTokens = (text: string) => estimateTokens(`${text}\n`);
export const lineText = (line: TranscriptLine) => `${line.head}${line.body}`;

export function transcriptLine(msg: GenericMessage): TranscriptLine {
  if (msg.role === "user") {
    const body = userContentText(msg.content);
    return msg.meta?.scheduleRunId !== undefined ? { head: "", body, kind: "whole" } : { head: "[user] ", body, kind: "user" };
  }
  if (msg.role === "assistant") {
    const called = msg.toolCalls?.length ? ` (called: ${msg.toolCalls.map((call) => call.name).join(", ")})` : "";
    return { head: `[assistant${called}] `, body: msg.content, kind: "assistant" };
  }
  // The conversation only ever held the preview of a result above the size cap.
  const [sent = msg] = msg.meta?.truncated === undefined ? [] : prepareMarkedToolResultsForWire([msg]);
  return { head: `[tool_result ${msg.toolName ?? "?"}${msg.isError ? " [error]" : ""}] `, body: userContentText(sent.content), kind: "tool" };
}

/** The beginning and the end of a row, with the amount between them; undefined when that does not make it smaller. */
function cutLine({ head, body }: TranscriptLine, tokens: number): string | undefined {
  const half = (tokens - lineTokens(head) - lineTokens(`\n${leftOut(body.length)}\n`)) / 2;
  let end = half > 1 ? tokenPrefixEnd(body, 0, half) : 0;
  let start = half > 1 ? tokenSuffixStart(body, half) : body.length;
  if (/[\uD800-\uDBFF]/.test(body.charAt(end - 1))) end--;
  if (/[\uDC00-\uDFFF]/.test(body.charAt(start))) start++;
  if (end >= start) return undefined;
  return `${head}${body.slice(0, end)}\n${leftOut(start - end)}\n${body.slice(start)}`;
}

export interface ShortenedTranscript {
  /** One text for each line; undefined for a line left out whole. */
  texts: Array<string | undefined>;
  /** What stands for the lines left out whole; empty when there is none. */
  notice: string;
  tokens: number;
}

/**
 * The one place that decides how a transcript is shortened for a summary. Oldest first and only as far as needed: tool
 * results are cut, then removed, then assistant text is cut and left out, and the person's text comes last.
 * `results` stops after the first step and `rows` keeps every row; with either, `tokens` may stay above the budget.
 */
export function shortenTranscript(lines: readonly TranscriptLine[], budget: number, limit?: "results" | "rows"): ShortenedTranscript {
  const texts: Array<string | undefined> = lines.map(lineText);
  const sizes = lines.map((line) => lineTokens(lineText(line)));
  let tokens = sizes.reduce((sum, size) => sum + size, 0);
  let noticeCounted = false;
  const replace = (i: number, text: string | undefined) => {
    const size = text === undefined ? 0 : lineTokens(text);
    if (size >= (sizes[i] ?? 0)) return;
    tokens += size - (sizes[i] ?? 0);
    sizes[i] = size;
    texts[i] = text;
  };
  const each = (kinds: ReadonlyArray<TranscriptLine["kind"]>, change: (line: TranscriptLine, i: number) => void) => {
    lines.forEach((line, i) => { if (tokens > budget && texts[i] !== undefined && kinds.includes(line.kind)) change(line, i); });
  };
  const cut = (atLeast: number) => (line: TranscriptLine, i: number) => {
    const text = cutLine(line, Math.max(atLeast, (sizes[i] ?? 0) - (tokens - budget)));
    if (text !== undefined) replace(i, text);
  };
  each(["tool"], cut(KEPT_ROW_TOKENS));
  if (limit !== "results") {
    each(["tool"], (line, i) => replace(i, `${line.head}${leftOut(line.body.length)}`));
    each(["assistant"], cut(KEPT_ROW_TOKENS));
  }
  if (limit === undefined && tokens > budget) {
    // The newest row stays, however little of it fits.
    const last = lines.findLastIndex((line) => line.kind !== "whole");
    const reserved = lineTokens(`[${lines.length} earlier messages left out: ${lines.reduce((sum, line) => sum + line.body.length, 0)} characters]`);
    const leave = (_line: TranscriptLine, i: number) => {
      if (i === last) return;
      if (!noticeCounted) tokens += reserved;
      noticeCounted = true;
      replace(i, undefined);
    };
    each(["tool", "assistant"], leave);
    each(["user"], cut(KEPT_ROW_TOKENS));
    each(["user"], leave);
    each(["tool", "assistant", "user"], cut(0));
    each(["whole"], leave);
  } else if (limit === "rows") {
    each(["user"], cut(KEPT_ROW_TOKENS));
  }
  const gone = lines.filter((_line, i) => texts[i] === undefined);
  const notice = gone.length ? `[${gone.length} earlier messages left out: ${gone.reduce((sum, line) => sum + line.body.length, 0)} characters]` : "";
  return { texts, notice, tokens };
}

/** The transcript as it fits the budget; a little above a price step, results are cut to stay below it. `fixedTokens` is the rest of the prompt. */
export function fitTranscript(
  lines: readonly TranscriptLine[], budget: number, fixedTokens: number, priceSteps: readonly number[] = [],
): ShortenedTranscript {
  const fitted = shortenTranscript(lines, budget);
  const total = fitted.tokens + fixedTokens;
  const step = priceSteps.find((at) => total > at * PRICE_STEP_SHARE && total <= at * PRICE_STEP_REACH);
  if (step === undefined) return fitted;
  const room = step * PRICE_STEP_SHARE - fixedTokens;
  const cheaper = shortenTranscript(lines, room, "results");
  return cheaper.tokens <= room ? cheaper : fitted;
}

export function transcriptText({ texts, notice }: ShortenedTranscript): string {
  return [...(notice ? [notice] : []), ...texts.filter((text) => text !== undefined)].join("\n");
}
