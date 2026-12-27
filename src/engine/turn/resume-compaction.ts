import { t } from "../../i18n/index.js";
import { LARGE_SESSION_BYTES } from "../../memory/session-history-page.js";
import type { ScheduleRunRecord } from "../../shared/routines-types.js";
import {
  estimateMessageTokensForWire, estimateMessagesTokens, estimateTokens, projectWithheldImages,
} from "../auto-compact.js";
import type { ConversationLoop } from "../conversation-loop.js";
import { isUserTurnMessage, type GenericMessage } from "../llm/types.js";
import {
  callSummaryLLM, collectPinned, DEFAULT_PRESERVE_RECENT_TURNS, freezeBoundary, makeToolLedger,
  parseSummary, renderBoundaryAsPreamble, renderCompactSummaryMessage, renderConversation,
  SCHEDULE_RUNS_KEPT_VERBATIM, SUMMARY_TEMPLATE_PROMPT_V1, TOOL_BOUNDARY_LEDGER_K, withSummaryBoundary,
  type CompactBoundary,
} from "../structured-compact.js";
import { compactionInputBudget, compactionReviewer, contextBudgetForCurrentRuntime, wireEstimateRoute } from "./compaction.js";
import { projectScheduleRunHistory } from "./schedule-run-context.js";

const MAX_BLOCKS = 3;
export const MAX_RESUME_SUMMARY_CALLS = MAX_BLOCKS + 1;

interface Unit {
  lines: string[];
  tokens: number;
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
    let low = start;
    let high = text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (estimateTokens(text.slice(start, mid)) <= capacity) low = mid;
      else high = mid - 1;
    }
    if (low < text.length && /[\uD800-\uDBFF]/.test(text.charAt(low - 1))) low--;
    if (low <= start) return [];
    pieces.push(text.slice(start, low));
    start = low;
  }
  return start === text.length ? pieces : [];
}

// Keep only the longest suffix that could fit. Once the transcript ends, pack from
// newest to oldest, reversing the rows inside each block back to conversation order.
function recentBlocks(capacity: number) {
  const units: Unit[] = [];
  let head = 0;
  let tokens = 0;
  let round = 0;
  let current: Unit | undefined;
  function finishUnit() {
    if (!current) return;
    tokens += current.tokens;
    units.push(current);
    while (tokens > capacity * MAX_BLOCKS) {
      const removed = units[head++];
      if (!removed) throw new Error("Invalid resume block window");
      tokens -= removed.tokens;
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
    add(row: GenericMessage) {
      if (row.role !== "tool_result") finishUnit();
      const hasCalls = row.role === "assistant" && !!row.toolCalls?.length;
      if (hasCalls) round++;
      current ??= { lines: [], tokens: 0, pinned: [], ledger: [], atomic: hasCalls || row.meta?.scheduleRunId !== undefined };
      if (row.role === "tool_result") current.atomic = true;
      if (current.tokens > capacity * MAX_BLOCKS) return;
      const line = `${renderConversation(projectWithheldImages([row]), false)}\n`;
      current.tokens += estimateTokens(line);
      current.lines.push(line);
      if (row.meta?.lock || (row.role === "tool_result" && row.toolName === "skill")) {
        current.pinned.push(...collectPinned([row]));
      }
      if (row.role === "tool_result") current.ledger.push(...makeToolLedger([row], 1, round));
    },
    finish() {
      finishUnit();
      const blocks: string[][] = [];
      const selected: Unit[] = [];
      let remaining = 0;
      let block: string[] | undefined;
      for (const unit of units.slice(head).reverse()) {
        const text = unit.lines.join("");
        if (unit.tokens > capacity) {
          const parts = unit.atomic ? [] : splitText(text, capacity);
          if (!parts.length || blocks.length + parts.length > MAX_BLOCKS) break;
          for (const part of parts.reverse()) blocks.push([part]);
          remaining = 0;
        } else {
          if (!block || unit.tokens > remaining) {
            if (blocks.length === MAX_BLOCKS) break;
            block = [];
            blocks.push(block);
            remaining = capacity;
          }
          block.push(text);
          remaining -= unit.tokens;
        }
        selected.push(unit);
      }
      selected.reverse();
      return {
        blocks: blocks.map((lines) => lines.reverse().join("")),
        summarized: selected.reduce((n, unit) => n + unit.lines.length, 0),
        pinnedArtifacts: [...new Set(selected.flatMap((unit) => unit.pinned))],
        toolBoundaryLedger: selected.flatMap((unit) => unit.ledger).slice(-TOOL_BOUNDARY_LEDGER_K),
      };
    },
  };
}

/** Only on the first admitted send, for a large transcript without a stored summary.
 * Count before replaying so a giant turn need not be buffered to find the protected
 * suffix. The caller owns the source snapshot, persistence and pending user message. */
export async function compactLargeResume(
  self: ConversationLoop,
  source: () => AsyncIterable<GenericMessage>,
  signal?: AbortSignal,
  schedules?: ScheduleRunRecord[],
): Promise<GenericMessage[]> {
  const { sessionId, sessionEpoch } = self;
  function check() {
    signal?.throwIfAborted();
    if (self.sessionId !== sessionId || self.sessionEpoch !== sessionEpoch) throw new Error("Resume session changed");
  }
  check();
  const budget = contextBudgetForCurrentRuntime(self);
  const route = wireEstimateRoute(self, budget);
  const turns: { index: number; tokens: number; bytes: number }[] = [];
  let count = 0;
  let tokens = 0;
  let bytes = 0;
  let pending = false;
  for await (const row of source()) {
    check();
    if (row.meta?.compactBoundary) throw new Error("Resume requires the stored compaction boundary");
    pending = isUserTurnMessage(row);
    if (pending) {
      turns.push({ index: count, tokens, bytes });
      if (turns.length > DEFAULT_PRESERVE_RECENT_TURNS + 1) turns.shift();
    }
    tokens += estimateMessageTokensForWire(row, route);
    // Wire estimates omit display-only fields and collapsed results. Bound those too.
    bytes += Buffer.byteLength(JSON.stringify(row));
    count++;
  }
  check();
  const runs = self.deps.disableSessionPersistence ? [] : schedules ?? self.deps.memoryManager.sessions.listScheduleRunRecords?.(sessionId) ?? [];
  const projectedRuns = projectScheduleRunHistory([], runs);
  const needsSummary = tokens + estimateMessagesTokens(projectedRuns, route) > budget.preflight;
  const keep = DEFAULT_PRESERVE_RECENT_TURNS + Number(pending);
  const split = needsSummary ? turns.at(-keep) : undefined;
  const firstRecent = split?.index ?? 0;
  if (tokens - (split?.tokens ?? 0) > budget.preflight || bytes - (split?.bytes ?? 0) > LARGE_SESSION_BYTES) {
    throw new Error("Recent turns exceed the resume budget");
  }
  const tail: GenericMessage[] = [];
  if (!needsSummary) {
    for await (const row of source()) {
      check();
      tail.push(row);
    }
    check();
    if (tail.length !== count) throw new Error("Resume transcript changed");
    return tail;
  }

  if (!self.isAutoCompactEnabled() || self.isCompacting || self.recoveryExhausted || self.deps.disableSessionPersistence) {
    throw new Error("Resume requires automatic compaction");
  }
  const memoryReviewer = compactionReviewer(self, undefined, true);
  if (!memoryReviewer) throw new Error("Resume summarizer is unavailable");
  const { summaryInputTokens = budget.preflight, summaryMaxTokens } = compactionInputBudget(self, budget);
  const compactNum = self.compactNum + 1;
  const fence = (text: string) => renderCompactSummaryMessage(compactNum, text);
  const capacity = Math.floor(summaryInputTokens * 0.9) - estimateTokens(SUMMARY_TEMPLATE_PROMPT_V1)
    - estimateTokens(t("be_structuredCompact.callSummarySystemPrompt")) - estimateTokens(fence("")) - 128;
  if (capacity < 3) throw new Error("No room for transcript in resume summary");
  const plan = recentBlocks(capacity);
  let run = 0;
  function addRun() {
    const row = projectedRuns[run++];
    if (!row) throw new Error("Missing schedule result during resume");
    plan.add(row);
  }
  let index = 0;
  self.isCompacting = true;
  try {
    for await (const row of source()) {
      check();
      if (index++ >= firstRecent) {
        tail.push(row);
        continue;
      }
      // Match mergeScheduleRunRecords, including contiguous tool results.
      const at = row.role === "tool_result" ? undefined : row.meta?.requestOnly ? Infinity : row.meta?.createdAt;
      while (at !== undefined && (runs[run]?.recordedAt ?? Infinity) < at) addRun();
      plan.add(row);
    }
    check();
    if (index !== count) throw new Error("Resume transcript changed");
    while (run < runs.length - SCHEDULE_RUNS_KEPT_VERBATIM) addRun();
    const { blocks, summarized, pinnedArtifacts, toolBoundaryLedger } = plan.finish();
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
      });
      check();
      if (!text || parseSummary(text).raw !== undefined) throw new Error("Incomplete resume summary");
      return text;
    };
    // Bound each response so all independent digests fit into the final request.
    const outputLimit = Math.min(summaryMaxTokens ?? Infinity, Math.floor((capacity - 16) / blocks.length));
    const digests: string[] = [];
    for (const block of blocks) digests.push(await recap(block, outputLimit));
    const structuredSummary = parseSummary(await recap(digests.reverse().join("\n\n"), summaryMaxTokens));
    if (notice) structuredSummary.sections["Critical Context"] = `${notice}\n${structuredSummary.sections["Critical Context"]}`;
    const boundary = freezeBoundary({
      templateVersion: 1, structuredSummary, recentVerbatim: structuredClone(tail),
      pinnedArtifacts, toolBoundaryLedger, createdAt: new Date().toISOString(), compactNum,
    });
    const history = withSummaryBoundary(tail, {
      compactNum, summary: renderBoundaryAsPreamble(boundary), trigger: "auto-compact", createdAt: boundary.createdAt,
    });
    const stub = history[0];
    if (!stub?.meta?.compactBoundary) throw new Error("Missing resume summary boundary");
    const coveredTokens = (split?.tokens ?? 0) + estimateMessagesTokens(projectedRuns.slice(0, run), route);
    stub.meta = {
      ...stub.meta, boundary, compactedAt: boundary.createdAt, removedCount: removed,
      compactedScheduleRunIds: runs.slice(0, run).map(({ id }) => id),
      checkpointMeta: {
        compactNum, trigger: "auto-compact", removedMessages: removed,
        summaryCounts: { summarized, dropped },
        ...(notice && { summary: notice }),
        freedTokens: Math.max(0, coveredTokens - estimateMessageTokensForWire(stub, route)),
      },
    };
    if (estimateMessagesTokens(projectScheduleRunHistory(history, runs), route) > budget.preflight) {
      throw new Error("Resume summary and recent turns exceed the context budget");
    }
    return history;
  } finally {
    self.isCompacting = false;
  }
}
