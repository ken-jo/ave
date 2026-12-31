import {
  fitKeptMessages, fitTranscript, keptMessagesBudget, lineText, personMessages, shortenTranscript, transcriptLine, transcriptText,
  type KeptMessage, type SummaryInputLimits, type TranscriptLine,
} from "../summary-transcript.js";
import { isDeepStrictEqual } from "node:util";
import { endianness } from "node:os";
import * as v8 from "node:v8";
import { t } from "../../i18n/index.js";
import { LARGE_SESSION_BYTES } from "../../memory/session-history-page.js";
import { CutOffAnswerError } from "../../shared/cut-off-answer.js";
import type { ScheduleRunRecord } from "../../shared/routines-types.js";
import { minimumTokens, tokenPrefixEnd, windowTokenHundredths } from "../../shared/token-estimate.js";
import {
  estimateMessageTokensForWire, estimateMessagesTokens, estimateTokens, projectWithheldImages,
} from "../auto-compact.js";
import type { ConversationLoop } from "../conversation-loop.js";
import { isUserTurnMessage, serializeMessageForEstimation, type GenericMessage } from "../llm/types.js";
import {
  callSummaryLLM, collectPinned, IncompleteSummaryError, partialSummary, reportMissingSections, statesSomething, DEFAULT_PRESERVE_RECENT_TURNS, freezeBoundary, makeToolLedger,
  parseSummary, renderBoundaryAsPreamble, renderCompactSummaryMessage, keepPersonMessages,
  SCHEDULE_RUNS_KEPT_VERBATIM, SUMMARY_RULES_AFTER, SUMMARY_TEMPLATE_HEADERS_V1, SUMMARY_TEMPLATE_PROMPT_V1, TOOL_BOUNDARY_LEDGER_K, transcriptByteRoom, withArchivedText, withSummaryBoundary,
  type CompactBoundary,
} from "../structured-compact.js";
import { compactionInputBudget, compactionReviewer, contextBudgetForCurrentRuntime, wireEstimateRoute } from "./compaction.js";
import { projectScheduleRunHistory } from "./schedule-run-context.js";
import { carriedOwnAddressMeta } from "../typed-own-address.js";

// Latin-1 has no surrogate pairs. Each code unit escapes independently in
// JSON, so precompute the exact weight of each pair without materializing
// a second copy of a long tool result or answer for token estimation.
function latinWeights(json: boolean) {
  const single = Uint16Array.from({ length: 256 }, (_, code) => {
    const char = String.fromCharCode(code);
    const text = json ? JSON.stringify(char).slice(1, -1) : char;
    return windowTokenHundredths(Uint16Array.from(text, c => c.charCodeAt(0)), text.length);
  });
  const pairs = Uint16Array.from({ length: 65536 }, (_, i) => single[i & 255] + single[i >>> 8]);
  return { single, pairs };
}

let latin: ReturnType<typeof latinWeights> | undefined;
let escaped: ReturnType<typeof latinWeights> | undefined;

// Replay measures many large serialized rows. Reuse one bounded scratch
// area per replay and round once for the entire row.
export function resumeTokenCounter() {
  const units = new Uint16Array(32 * 1024);
  const bytes = Buffer.from(units.buffer);
  const littleEndian = endianness() === "LE";
  const oneByte = littleEndian ? v8.isStringOneByteRepresentation : undefined;
  function latinSum(text: string, { pairs, single }: ReturnType<typeof latinWeights>) {
    let sum = 0;
    for (let start = 0; start < text.length; start += bytes.length) {
      const written = bytes.write(text.slice(start, start + bytes.length), "latin1");
      const length = written >>> 1;
      let i = 0;
      for (; i + 3 < length; i += 4) {
        sum += pairs[units[i]] + pairs[units[i + 1]] + pairs[units[i + 2]] + pairs[units[i + 3]];
      }
      for (; i < length; i++) sum += pairs[units[i]];
      if (written % 2) sum += single[bytes[written - 1]];
    }
    return sum;
  }
  function weight(text: string) {
    if (oneByte?.(text)) {
      latin ??= latinWeights(false);
      return latinSum(text, latin);
    }
    let sum = 0;
    for (let start = 0; start < text.length; start += units.length) {
      const written = bytes.write(text.slice(start, start + units.length), "utf16le");
      sum += windowTokenHundredths(units, written / 2);
    }
    return sum;
  }
  return (row: GenericMessage) => {
    if (row.role !== "user" && row.content.length >= 2048 && oneByte?.(row.content)) {
      const envelope = serializeMessageForEstimation({ ...row, content: "" });
      escaped ??= latinWeights(true);
      return Math.ceil((weight(envelope) + latinSum(row.content, escaped)) / 100) + 1;
    }
    const text = serializeMessageForEstimation(row);
    return text.length < 2048 || !littleEndian ? estimateTokens(text) : Math.ceil(weight(text) / 100) + 1;
  };
}

const MAX_BLOCKS = 3;
export const MAX_RESUME_SUMMARY_CALLS = MAX_BLOCKS + 1;

interface Unit {
  lines: TranscriptLine[];
  minimum: number;
  /** As minimum, for what `lines` still hold. */
  held: number;
  pinned: string[];
  ledger: CompactBoundary["toolBoundaryLedger"];
  atomic: boolean;
}

// A long text row can span requests only if every part fits. Never split a schedule
// envelope, a tool round or a surrogate pair.
function splitText(text: string, capacity: number): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length && pieces.length < MAX_BLOCKS) {
    let end = tokenPrefixEnd(text, start, capacity);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
    if (end <= start) return [];
    pieces.push(text.slice(start, end));
    start = end;
  }
  return start === text.length ? pieces : [];
}

/** A copy, because a slice keeps the whole text it was taken from in memory. */
const detached = (text: string) => Buffer.from(text, "utf16le").toString("utf16le");

// Keep only the longest suffix that could fit. Once the transcript ends, pack from
// newest to oldest, reversing the rows inside each block back to conversation order.
function recentBlocks(sessionId: string, capacity: number, limits: Omit<SummaryInputLimits, "budget">, keptTokens: number) {
  let kept: KeptMessage[] = [];
  let keptSize = 0;
  const units: Unit[] = [];
  let head = 0;
  let windowMinimum = 0;
  let round = 0;
  let current: Unit | undefined;
  function finishUnit() {
    if (!current) return;
    // A round too large for a block is shortened to fit one, so it does not push out what is newer or older.
    if (current.atomic && current.lines.every((line) => line.kind !== "whole")) current.minimum = Math.min(current.minimum, capacity);
    windowMinimum += current.minimum;
    units.push(current);
    while (windowMinimum > capacity * MAX_BLOCKS) {
      const removed = units[head++];
      if (!removed) throw new Error("Invalid resume block window");
      windowMinimum -= removed.minimum;
      removed.lines = [];
      removed.pinned = [];
      removed.ledger = [];
    }
    if (head > 128 && head * 2 >= units.length) {
      units.splice(0, head);
      head = 0;
    }
    current = undefined;
  }
  return {
    add(stored: GenericMessage) {
      const row = withArchivedText(stored, sessionId);
      if (row.role !== "tool_result") finishUnit();
      const hasCalls = row.role === "assistant" && !!row.toolCalls?.length;
      if (hasCalls) round++;
      current ??= { lines: [], minimum: 0, held: 0, pinned: [], ledger: [], atomic: hasCalls || row.meta?.scheduleRunId !== undefined };
      if (row.role === "tool_result") current.atomic = true;
      const visible = row.meta?.withheldImages ? projectWithheldImages([row]) : [row];
      const line = transcriptLine(visible[0] ?? row);
      for (const message of personMessages(row)) {
        kept.push(message);
        keptSize += minimumTokens(message.text.length);
        if (keptSize <= keptTokens * 2) continue;
        kept = fitKeptMessages(kept, keptTokens).map((held) => held.left ? { ...held, text: detached(held.text) } : held);
        keptSize = kept.reduce((sum, held) => sum + minimumTokens(held.text.length), 0);
      }
      // Keep every possible candidate without scanning the entire old history
      // a second time for summary tokens. The provider estimate is independent.
      const minimum = minimumTokens(lineText(line).length);
      current.minimum += minimum;
      current.held += minimum;
      current.lines.push(line);
      // One round can hold more text than the window: keep only what fits a block.
      if (current.atomic && current.held > capacity * 2 && current.lines.every(({ kind }) => kind !== "whole")) {
        current.lines = shortenTranscript(current.lines, capacity, "rows").lines.flatMap((kept) => kept ?? [])
          .map((kept) => kept.left ? { ...kept, body: detached(kept.body) } : kept);
        current.held = current.lines.reduce((sum, kept) => sum + minimumTokens(lineText(kept).length), 0);
      }
      if (row.meta?.lock || (row.role === "tool_result" && row.toolName === "skill")) {
        current.pinned.push(...collectPinned([row]));
      }
      if (row.role === "tool_result") {
        const [entry] = makeToolLedger([row], 1, round);
        if (entry) current.ledger.push({ ...entry, resultSummary: detached(entry.resultSummary) });
      }
    },
    finish() {
      finishUnit();
      const blocks: TranscriptLine[][] = [];
      const selected: Unit[] = [];
      let remaining = 0;
      let available = capacity * MAX_BLOCKS;
      let block: TranscriptLine[] | undefined;
      for (const unit of units.slice(head).reverse()) {
        // Preserve per-line rounding and the original combined budget before
        // considering splitText or the fit of an atomic tool round.
        const tokens = unit.lines.reduce((sum, line) => sum + estimateTokens(`${lineText(line)}\n`), 0);
        const parts = tokens > capacity && tokens <= available && !unit.atomic ? splitText(lineText(unit.lines[0]), capacity - 1) : [];
        if (parts.length && blocks.length + parts.length <= MAX_BLOCKS) {
          for (const body of parts.reverse()) blocks.push([{ head: "", body, kind: unit.lines[0]?.kind ?? "user" }]);
          available -= tokens;
          remaining = 0;
          block = undefined;
        } else {
          if ((!block || tokens > remaining) && blocks.length < MAX_BLOCKS) {
            block = [];
            blocks.push(block);
            remaining = capacity;
          }
          // The oldest rows that no longer fit whole are shortened to the room left.
          const room = Math.min(remaining, available);
          const fitted = shortenTranscript(unit.lines, room, "rows");
          if (!block || fitted.tokens > room) break;
          block.unshift(...fitted.lines.flatMap((line) => line ?? []));
          remaining -= fitted.tokens;
          available -= fitted.tokens;
        }
        selected.push(unit);
      }
      selected.reverse();
      return {
        kept,
        blocks: blocks.map((lines) => transcriptText(fitTranscript(lines, { ...limits, budget: capacity }))),
        summarized: selected.reduce((n, unit) => n + unit.lines.length, 0),
        pinnedArtifacts: [...new Set(selected.flatMap((unit) => unit.pinned))],
        toolBoundaryLedger: selected.flatMap((unit) => unit.ledger).slice(-TOOL_BOUNDARY_LEDGER_K),
      };
    },
  };
}

function protectedStart(turns: readonly number[], count: number): number {
  // An unanswered user prompt is additional to the five completed turns.
  const keep = DEFAULT_PRESERVE_RECENT_TURNS + Number(turns.at(-1) === count - 1);
  return turns.at(-keep) ?? 0;
}

// The runtime can change while reading. Only use a draft with the exact
// projection and capacity that the verified replay would use.
function resumeInputs(self: ConversationLoop) {
  const budget = contextBudgetForCurrentRuntime(self);
  const route = wireEstimateRoute(self, budget);
  const { summaryInputTokens = budget.preflight, summaryMaxTokens, summaryPriceSteps, summaryMaxPromptBytes } = compactionInputBudget(self, budget);
  const compactNum = self.compactNum + 1;
  const fence = (text: string) => renderCompactSummaryMessage(compactNum, text);
  const capacity = Math.floor(summaryInputTokens * 0.9) - estimateTokens(SUMMARY_TEMPLATE_PROMPT_V1) - estimateTokens(SUMMARY_RULES_AFTER)
    - estimateTokens(t("be_structuredCompact.callSummarySystemPrompt")) - estimateTokens(fence("")) - 128;
  const limits = {
    fixedTokens: Math.floor(summaryInputTokens * 0.9) - capacity, priceSteps: summaryPriceSteps,
    maxBytes: transcriptByteRoom(summaryMaxPromptBytes, SUMMARY_TEMPLATE_PROMPT_V1 + SUMMARY_RULES_AFTER + fence("")),
  };
  const keptTokens = keptMessagesBudget(budget.contextWindow ?? budget.usableContext, budget.preflight);
  return { budget, route, summaryInputTokens, summaryMaxTokens, compactNum, fence, capacity, limits, keptTokens };
}

// The newest five completed turns and a pending user prompt can survive.
// Delay those turns, feeding only definitely older rows into the same block
// planner as replay. Oversized turns or a late schedule use verified replay.
export function draftLargeResume(self: ConversationLoop, onPlanning?: () => void) {
  const { route, capacity, limits, keptTokens } = resumeInputs(self);
  const plan = recentBlocks(self.sessionId, Math.max(capacity, 3), limits, keptTokens);
  const measure = resumeTokenCounter();
  const addressRows: GenericMessage[] = [];
  const turns: Array<{ rows: GenericMessage[]; bytes: number }> = [];
  let bytes = 0;
  let count = 0;
  let index = 0;
  let prefixTokens = 0;
  let started = false;
  // Do not flash a second progress step for a short preview that is
  // superseded by an existing summary. This never delays the scan.
  const reportAfter = performance.now() + 100;
  return {
    preview(message: unknown, length: number) {
      const row = message as GenericMessage;
      if (row.meta?.compactBoundary) return false;
      if (!turns.length || isUserTurnMessage(row)) {
        if (turns.length === DEFAULT_PRESERVE_RECENT_TURNS + 1) {
          const oldest = turns.shift();
          if (!oldest) return false;
          bytes -= oldest.bytes;
          if (!started && performance.now() >= reportAfter) {
            started = true;
            onPlanning?.();
          }
          try {
            for (const item of oldest.rows) {
              prefixTokens += estimateMessageTokensForWire(item, route, measure);
              plan.add(item);
              if (item.meta?.typedOwnAddresses) addressRows.push(item);
              index++;
            }
          } catch {
            // A later stored boundary may supersede the entire prefix.
            return false;
          }
        }
        turns.push({ rows: [], bytes: 0 });
      }
      const current = turns[turns.length - 1];
      bytes += length;
      if (bytes > 8 * 1024 * 1024 || count - index >= 8192) return false;
      current.bytes += length;
      current.rows.push(row);
      count++;
      return true;
    },
    verified(expected: number, firstRecent: number, inputs: ReturnType<typeof resumeInputs>) {
      if (count !== expected || index > firstRecent || inputs.capacity !== capacity || !isDeepStrictEqual(inputs.route, route)) return;
      return { index, prefixTokens, plan, measure, turns, addressRows };
    },
  };
}

/** Only on the first admitted send, for a large transcript without a stored summary.
 * The repository already identified recent turns while validating the source.
 * Plan and count tokens together, retaining only the original protected suffix. */
export async function compactLargeResume(
  self: ConversationLoop,
  replay: (visit: (row: GenericMessage) => void) => Promise<void>,
  signal: AbortSignal | undefined,
  schedules: ScheduleRunRecord[] | undefined,
  scan: { count: number; recentTurnStarts: readonly number[] },
  onProgress?: (stage: "planning" | "summarizing" | "merging", current?: number, total?: number) => void,
  draft?: ReturnType<typeof draftLargeResume>,
): Promise<GenericMessage[]> {
  const { sessionId, sessionEpoch } = self;
  function check() {
    signal?.throwIfAborted();
    if (self.sessionId !== sessionId || self.sessionEpoch !== sessionEpoch) throw new Error("Resume session changed");
  }
  check();
  onProgress?.("planning");
  check();
  const inputs = resumeInputs(self);
  const { budget, route, summaryInputTokens, summaryMaxTokens, compactNum, fence, capacity, limits, keptTokens } = inputs;
  const { count, recentTurnStarts } = scan;
  const firstRecent = protectedStart(recentTurnStarts, count);
  const runs = self.deps.disableSessionPersistence ? [] : schedules ?? self.deps.memoryManager.sessions.listScheduleRunRecords?.(sessionId) ?? [];
  const projectedRuns = projectScheduleRunHistory([], runs);
  const prepared = runs.length ? undefined : draft?.verified(count, firstRecent, inputs);
  const plan = prepared?.plan ?? recentBlocks(sessionId, Math.max(capacity, 3), limits, keptTokens);
  const addressRows: GenericMessage[] = [...prepared?.addressRows ?? []];
  let run = 0;
  function addRun() {
    const row = projectedRuns[run++];
    if (!row) throw new Error("Missing schedule result during resume");
    plan.add(row);
  }
  let index = prepared?.index ?? 0;
  let prefixTokens = prepared?.prefixTokens ?? 0;
  let tailTokens = 0;
  let bytes = 0;
  const tail: GenericMessage[] = [];
  function retain(row: GenericMessage) {
    // Only retained rows need a memory limit beyond the wire estimate. Measure
    // normalized data so collapsed results and display metadata count correctly.
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > LARGE_SESSION_BYTES) throw new Error("Recent turns exceed the resume budget");
    tail.push(row);
  }
  const measure = prepared?.measure ?? resumeTokenCounter();
  const turns: number[] = [];
  const visit = (row: GenericMessage) => {
    check();
    if (row.meta?.compactBoundary) throw new Error("Resume requires the stored compaction boundary");
    if (isUserTurnMessage(row)) {
      turns.push(index);
      if (turns.length > DEFAULT_PRESERVE_RECENT_TURNS + 1) turns.shift();
    }
    const tokens = estimateMessageTokensForWire(row, route, measure);
    if (index++ >= firstRecent) {
      tailTokens += tokens;
      if (tailTokens > budget.preflight) throw new Error("Recent turns exceed the resume budget");
      retain(row);
      return;
    }
    prefixTokens += tokens;
    if (row.meta?.typedOwnAddresses) addressRows.push(row);
    // Match mergeScheduleRunRecords, including contiguous tool results.
    const at = row.role === "tool_result" ? undefined : row.meta?.requestOnly ? Infinity : row.meta?.createdAt;
    while (at !== undefined && (runs[run]?.recordedAt ?? Infinity) < at) addRun();
    plan.add(row);
  };
  if (prepared) {
    for (const turn of prepared.turns) for (const row of turn.rows) visit(row);
  } else {
    await replay(visit);
  }
  check();
  if (index !== count || protectedStart(turns, index) !== firstRecent) throw new Error("Resume transcript changed");
  if (prefixTokens + tailTokens + estimateMessagesTokens(projectedRuns, route) <= budget.preflight) {
    if (!firstRecent) return tail;
    // Rare for large files: the whole normalized transcript fits. Restore it
    // exactly rather than manufacturing a summary or retaining two copies.
    tail.length = 0;
    bytes = 0;
    await replay(row => {
      check();
      retain(row);
    });
    check();
    if (tail.length !== count) throw new Error("Resume transcript changed");
    return tail;
  }
  if (!self.isAutoCompactEnabled() || self.isCompacting || self.recoveryExhausted || self.deps.disableSessionPersistence) {
    throw new Error("Resume requires automatic compaction");
  }
  const memoryReviewer = compactionReviewer(self, undefined, true);
  if (!memoryReviewer) throw new Error("Resume summarizer is unavailable");
  if (capacity < 3) throw new Error("No room for transcript in resume summary");
  self.isCompacting = true;
  try {
    while (run < runs.length - SCHEDULE_RUNS_KEPT_VERBATIM) addRun();
    const { kept, blocks, summarized, pinnedArtifacts, toolBoundaryLedger } = plan.finish();
    if (!blocks.length) throw new Error("No complete transcript block fits the resume budget");
    const removed = firstRecent + run;
    const dropped = removed - summarized;
    const notice = dropped ? t("be_conversationLoop.largeResumeOmitted", { count: String(dropped) }) : "";
    let calls = 0;
    const recap = async (content: string, maxTokens?: number) => {
      check();
      if (!self.isAutoCompactEnabled()) throw new Error("Automatic compaction disabled");
      if (++calls > MAX_RESUME_SUMMARY_CALLS) throw new Error("Resume summary call limit exceeded");
      const text = await callSummaryLLM({
        memoryReviewer, compactNum, summaryInputTokens,
        conversationText: fence(notice ? `${notice}\n${content}` : content),
        ...(maxTokens !== undefined && { summaryMaxTokens: maxTokens }),
        ...(signal && { abortSignal: signal }),
      }).catch((error: unknown) => {
        // Its own message is fixed English and names no way on.
        throw error instanceof CutOffAnswerError ? new Error(t("be_conversationLoop.largeResumeSummaryIncomplete"), { cause: error }) : error;
      });
      check();
      const parsed = parseSummary(text);
      if (parsed.raw !== undefined) {
        const missing = reportMissingSections(parsed, "resume");
        if (!partialSummary(parsed)) throw new IncompleteSummaryError(missing, t("be_conversationLoop.largeResumeSummaryIncomplete"));
      }
      return { text, sections: parsed.sections };
    };
    // Bound each response so all independent digests fit into the final request.
    const outputLimit = Math.min(summaryMaxTokens ?? Infinity, Math.floor((capacity - 16) / blocks.length));
    const digests: Awaited<ReturnType<typeof recap>>[] = [];
    for (const block of blocks) {
      onProgress?.("summarizing", digests.length + 1, blocks.length);
      digests.push(await recap(block, outputLimit));
    }
    onProgress?.("merging");
    const { sections: merged } = await recap(digests.reverse().map(({ text }) => text).join("\n\n"), summaryMaxTokens);
    const structuredSummary: CompactBoundary["structuredSummary"] = { templateVersion: 1, sections: {} };
    for (const header of SUMMARY_TEMPLATE_HEADERS_V1) {
      const parts = digests.map(({ sections }) => sections[header]);
      const stated = parts.filter(statesSomething).join("\n");
      // A gap is neither "nothing to record" nor a reason to lose what a part states.
      const gap = merged[header] === undefined || (!statesSomething(merged[header]) && !stated && parts.includes(undefined));
      structuredSummary.sections[header] = gap ? stated || t("be_structuredCompact.sectionNotStated") : merged[header];
    }
    if (notice) structuredSummary.sections["Critical Context"] = `${notice}\n${structuredSummary.sections["Critical Context"]}`;
    const boundary = freezeBoundary({
      templateVersion: 1, structuredSummary, recentVerbatim: structuredClone(tail),
      pinnedArtifacts, toolBoundaryLedger, createdAt: new Date().toISOString(), compactNum,
    });
    const summary = renderBoundaryAsPreamble(boundary);
    const history = withSummaryBoundary(tail, {
      compactNum, summary, trigger: "auto-compact", createdAt: boundary.createdAt,
    });
    const stub = history[0];
    if (!stub?.meta?.compactBoundary) throw new Error("Missing resume summary boundary");
    const coveredTokens = prefixTokens + estimateMessagesTokens(projectedRuns.slice(0, run), route);
    stub.meta = {
      ...stub.meta, boundary, compactedAt: boundary.createdAt, removedCount: removed,
      compactedScheduleRunIds: runs.slice(0, run).map(({ id }) => id),
      ...carriedOwnAddressMeta(addressRows, sessionId),
      checkpointMeta: {
        compactNum, trigger: "auto-compact", removedMessages: removed,
        summaryCounts: { summarized, dropped },
        ...(notice && { summary: notice }),
        freedTokens: Math.max(0, coveredTokens - estimateMessageTokensForWire(stub, route)),
      },
    };
    const size = () => estimateMessagesTokens(projectScheduleRunHistory(history, runs), route);
    if (size() > budget.preflight) throw new Error("Resume summary and recent turns exceed the context budget");
    keepPersonMessages(stub as Parameters<typeof keepPersonMessages>[0], summary, kept, keptTokens, size, budget.preflight);
    return history;
  } finally {
    self.isCompacting = false;
  }
}
