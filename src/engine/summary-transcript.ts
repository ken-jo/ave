import { escapeJsonForFence } from "../shared/fence-sanitizer.js";
import { tokenPrefixEnd, tokenSuffixStart } from "../shared/token-estimate.js";
import { estimateTokens } from "./auto-compact.js";
import { userContentText, type GenericMessage } from "./llm/types.js";
import { prepareMarkedToolResultsForWire } from "./wire-serialize.js";

export interface TranscriptLine {
  head: string;
  body: string;
  /** A schedule result envelope is `whole`: cutting it would lose its provenance or its closing fence. */
  kind: "tool" | "assistant" | "user" | "whole";
  /** What was cut out of `body`, and where. */
  left?: { at: number; characters: number };
}

/** What a cut row keeps at least; a row at or below it is left out rather than cut. */
const KEPT_ROW_TOKENS = 400;
/** What a cut tool result keeps at least. */
const KEPT_RESULT_CHARACTERS = 2_000;
/** Where a request should stay for its cost, when its model has no price step. */
const COST_TARGET_TOKENS = 100_000;
/** A real count was up to 1.32 times Ave's estimate, so a request that is to stay below a price step is estimated this far below it. */
const PRICE_STEP_SHARE = 0.75;

const leftOut = (characters: number) => `[… ${characters} characters left out …]`;
const lineTokens = (text: string) => estimateTokens(`${text}\n`);
const characters = ({ body, left }: TranscriptLine) => body.length + (left?.characters ?? 0);
export const lineText = ({ head, body, left }: TranscriptLine) => left === undefined ? `${head}${body}`
  : `${head}${[body.slice(0, left.at), leftOut(left.characters), body.slice(left.at)].filter(Boolean).join("\n")}`;
/** The size of a prompt inside the JSON envelope a subscription sends. */
export const promptBytes = (text: string) => Buffer.byteLength(escapeJsonForFence(JSON.stringify(text)));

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
function cutLine(line: TranscriptLine, tokens: number): TranscriptLine | undefined {
  const { head, body } = line;
  const half = (tokens - lineTokens(head) - lineTokens(`\n${leftOut(characters(line))}\n`)) / 2;
  let end = half > 1 ? tokenPrefixEnd(body, 0, half) : 0;
  let start = half > 1 ? tokenSuffixStart(body, half) : body.length;
  if (/[\uD800-\uDBFF]/.test(body.charAt(end - 1))) end--;
  if (/[\uDC00-\uDFFF]/.test(body.charAt(start))) start++;
  if (end >= start) return undefined;
  return { ...line, body: body.slice(0, end) + body.slice(start), left: { at: end, characters: start - end + (line.left?.characters ?? 0) } };
}

function keptResultTokens(line: TranscriptLine): number {
  const kept = line.body.slice(0, KEPT_RESULT_CHARACTERS / 2) + line.body.slice(-KEPT_RESULT_CHARACTERS / 2);
  return lineTokens(line.head) + lineTokens(`\n${leftOut(characters(line))}\n`) + lineTokens(kept);
}

export interface ShortenedTranscript {
  /** One entry for each line; undefined for a line left out whole. */
  lines: Array<TranscriptLine | undefined>;
  /** What stands for the lines left out whole; empty when there is none. */
  notice: string;
  tokens: number;
}

/**
 * The one place that decides how a transcript is shortened for a summary. Oldest first and only as far as needed: tool
 * results are cut, then removed, then assistant text is cut and left out, and the person's text comes last.
 * `results` stops before assistant text, `others` before the person's, and `rows` cuts that too but keeps every row; with
 * each of them `tokens` may stay above the budget.
 */
export function shortenTranscript(source: readonly TranscriptLine[], budget: number, limit?: "results" | "others" | "rows"): ShortenedTranscript {
  const lines: Array<TranscriptLine | undefined> = [...source];
  const sizes = source.map((line) => lineTokens(lineText(line)));
  let tokens = sizes.reduce((sum, size) => sum + size, 0);
  let noticeCounted = false;
  const replace = (i: number, line: TranscriptLine | undefined) => {
    const size = line === undefined ? 0 : lineTokens(lineText(line));
    if (size >= (sizes[i] ?? 0)) return;
    tokens += size - (sizes[i] ?? 0);
    sizes[i] = size;
    lines[i] = line;
  };
  const each = (kinds: ReadonlyArray<TranscriptLine["kind"]>, change: (line: TranscriptLine, i: number) => void) => {
    source.forEach((line, i) => { if (tokens > budget && lines[i] !== undefined && kinds.includes(line.kind)) change(line, i); });
  };
  const cut = (atLeast: number | ((line: TranscriptLine) => number)) => (line: TranscriptLine, i: number) => {
    const shorter = cutLine(line, Math.max(typeof atLeast === "number" ? atLeast : atLeast(line), (sizes[i] ?? 0) - (tokens - budget)));
    if (shorter !== undefined) replace(i, shorter);
  };
  each(["tool"], cut(keptResultTokens));
  each(["tool"], (line, i) => replace(i, { ...line, body: "", left: { at: 0, characters: characters(line) } }));
  if (limit !== "results") each(["assistant"], cut(KEPT_ROW_TOKENS));
  if (limit === undefined && tokens > budget) {
    // The newest row stays, however little of it fits.
    const last = source.findLastIndex((line) => line.kind !== "whole");
    const reserved = lineTokens(`[${source.length} earlier messages left out: ${source.reduce((sum, line) => sum + characters(line), 0)} characters]`);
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
  const gone = source.filter((_line, i) => lines[i] === undefined);
  const notice = gone.length ? `[${gone.length} earlier messages left out: ${gone.reduce((sum, line) => sum + characters(line), 0)} characters]` : "";
  return { lines, notice, tokens };
}

export interface SummaryInputLimits {
  /** Tokens the transcript may take. */
  budget: number;
  /** Tokens of the rest of the prompt. */
  fixedTokens: number;
  priceSteps?: readonly number[];
  /** Bytes the transcript may take, as `promptBytes` counts them. */
  maxBytes?: number;
  /** After a rate limit: no tool results and only the ends of assistant text, whatever would fit. */
  small?: boolean;
}

/** The transcript as it fits its limits. For its cost only tool results are shortened; what is still above that target goes. */
export function fitTranscript(source: readonly TranscriptLine[], { budget, fixedTokens, priceSteps = [], maxBytes, small }: SummaryInputLimits): ShortenedTranscript {
  const targets = priceSteps.map((step) => step * PRICE_STEP_SHARE);
  const cheap = targets.filter((target) => target <= COST_TARGET_TOKENS);
  const target = cheap.length ? Math.max(...cheap) : Math.min(...targets, targets.length ? Infinity : COST_TARGET_TOKENS);
  const wanted = small ? shortenTranscript(source, 0, "others") : shortenTranscript(source, Math.min(budget, target - fixedTokens), "results");
  let fitted = wanted.tokens <= budget ? wanted : shortenTranscript(source, budget);
  for (let bytes = promptBytes(transcriptText(fitted)); maxBytes !== undefined && bytes > maxBytes; bytes = promptBytes(transcriptText(fitted))) {
    const room = Math.floor(fitted.tokens * Math.max(0, maxBytes) / bytes * 0.98);
    const smaller = shortenTranscript(source, room);
    if (smaller.tokens >= fitted.tokens) break;
    fitted = smaller;
  }
  return fitted;
}

export function transcriptText({ lines, notice }: ShortenedTranscript): string {
  return [...(notice ? [notice] : []), ...lines.flatMap((line) => line === undefined ? [] : [lineText(line)])].join("\n");
}
