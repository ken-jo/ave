import { CutOffAnswerError } from "../shared/cut-off-answer.js";
import * as fs from "node:fs/promises";
import { errorMessage } from "../shared/error-message.js";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { GenericMessage, MessageMeta } from "./llm/types.js";
import { userContentText } from "./llm/types.js";
import { carriedOwnAddressMeta } from "./typed-own-address.js";
import { estimateMessageTokensForWire, estimateMessagesTokens, estimateTokens, type WireEstimateRoute } from "./auto-compact.js";
import { aveHome } from "../shared/ave-home.js";
import { createLogger } from "../lib/logger.js";
import { readStableRegularFileUtf8 } from "../lib/stable-regular-file.js";
import {
  CompressionStatus,
  TRUNCATION_THRESHOLD_TOKENS,
  TRUNCATION_PRESERVED_LINES,
} from "../shared/compact-status.js";
import { t } from "../i18n/index.js";
import { fitKeptMessages, fitTranscript, keptMessagesBudget, keptMessageBlock, personMessages, promptBytes, shortenTranscript, transcriptLines, type KeptMessage, transcriptText, type SummaryInputLimits } from "./summary-transcript.js";
import { assistantRowReachesWire } from "./llm/assistant-wire-content.js";
import { neutralizeFenceClose } from "../shared/fence-sanitizer.js";

const log = createLogger("compact");

export const SUMMARY_TEMPLATE_HEADERS_V1 = [
  "Goal",
  "Constraints & Preferences",
  "Progress",
  "Key Decisions",
  "Relevant Files",
  "Next Steps",
  "Critical Context",
  "Current Plan",
  "Verification State",
  "Open Blockers",
  "Unsafe Pending Actions",
  "Last Tool Boundary",
] as const;

type SummarySectionName = (typeof SUMMARY_TEMPLATE_HEADERS_V1)[number];

export interface ParsedCompactSummary {
  templateVersion: 1;
  sections: Partial<Record<SummarySectionName, string>>;

  raw?: string;
}

export interface CompactBoundary {
  templateVersion: 1;

  vendorOpaqueState?: VendorOpaqueState;
  structuredSummary: ParsedCompactSummary;
  recentVerbatim: GenericMessage[];
  pinnedArtifacts: string[];
  toolBoundaryLedger: ToolCallSummary[];

  createdAt: string;

  compactNum: number;
}

type VendorOpaqueState =
  | { vendor: "openai"; openaiCompactionItem: OpenAICompactionItem }

  ;

interface OpenAICompactionItem {
  type: "compaction";
  encrypted_content: string;

  [k: string]: unknown;
}

interface ToolCallSummary {
  round: number;
  toolName: string;

  resultSummary: string;
  isError?: boolean;
}

export const SUMMARY_TEMPLATE_PROMPT_V1: string = t("be_structuredCompact.summaryTemplatePrompt");

const sectionKey = (name: string) => name.toLowerCase().replace(/\s+/g, " ").replace("&", "and");
const SECTION_NAMES = new Map(SUMMARY_TEMPLATE_HEADERS_V1.map((header) => [sectionKey(header), header]));
const SECTION_LINE = new RegExp(`^([^\\p{L}]*)(${SUMMARY_TEMPLATE_HEADERS_V1.map((header) => header.replace("&", "(?:&|and)").replaceAll(" ", "\\s+")).join("|")})`
  + "[*_\\s]*(\\(.*?\\)|\\[.*?\\]|)\\d*[*_\\s]*(:?)(?:\\*\\*|__)?\\s*(.*)$", "iu");

/** A line that is one of Ave's own section names, marked with # or bold: alone, or with text after a colon. Models also number
 * it, write it in another case or put a remark in brackets behind it. */
function sectionHeading(line: string): { section: SummarySectionName; asked: boolean; remark: string; text: string } | undefined {
  const [, mark = "", name = "", remark = "", colon = "", text = ""] = SECTION_LINE.exec(line.trimEnd()) ?? [];
  const section = SECTION_NAMES.get(sectionKey(name));
  if (section === undefined || !/#|\*\*|__/.test(mark) || (text && !colon)) return undefined;
  return { section, asked: line.trimEnd() === `## ${section}`, remark, text };
}

/** Nothing under a heading is dropped: one that is not Ave's own stays, with its text, in the section before it. */
function readSections(text: string, askedOnly: boolean): Partial<Record<SummarySectionName, string>> {
  const sections: Partial<Record<SummarySectionName, string>> = {};
  let current: SummarySectionName | null = null;
  let remark = "";
  let lines: string[] = [];
  const flush = (): void => {
    const body = lines.join("\n").trim();
    if (current !== null && body) sections[current] = [sections[current], remark, body].filter(Boolean).join("\n");
  };
  for (const line of text.split("\n")) {
    const heading = sectionHeading(line);
    if (!heading || (askedOnly && !heading.asked)) {
      lines.push(line);
      continue;
    }
    // Before the first section only text under a heading of its own counts, not the title or what the model says first.
    const own = current === null ? lines.findIndex((before) => /^##/.test(before)) : -1;
    const before = own < 0 ? [] : lines.slice(own);
    flush();
    ({ section: current, remark } = heading);
    lines = heading.text ? [...before, heading.text] : before;
  }
  flush();
  return sections;
}

const sectionCount = (sections: Partial<Record<SummarySectionName, string>>) => Object.keys(sections).length;

export function parseSummary(text: string): ParsedCompactSummary {
  const complete = SUMMARY_TEMPLATE_HEADERS_V1.length;
  let sections = readSections(text, true);
  // The other forms are looked for only when the asked one is not complete: a section may quote them.
  if (sectionCount(sections) < complete) {
    const loose = readSections(text, false);
    if (sectionCount(loose) > sectionCount(sections)) sections = loose;
  }
  return { templateVersion: 1, sections, ...(sectionCount(sections) < complete ? { raw: text } : {}) };
}

const OPEN_TASK_SECTIONS: readonly SummarySectionName[] = ["Next Steps", "Current Plan", "Open Blockers", "Unsafe Pending Actions"];

/** Names the sections an answer lacks, in the log too: only Ave's own headings, never the answer. */
export function reportMissingSections({ sections }: ParsedCompactSummary, request: "digest" | "cached-prefix" | "resume"): SummarySectionName[] {
  const missing = SUMMARY_TEMPLATE_HEADERS_V1.filter((header) => sections[header] === undefined);
  log.warn(`compact: summary answer incomplete (request=${request}) missing=${missing.length}/${SUMMARY_TEMPLATE_HEADERS_V1.length}: ${missing.join(", ")}`
    + (missing.some((header) => OPEN_TASK_SECTIONS.includes(header)) ? "; open tasks missing" : "")
    + (missing.includes("Constraints & Preferences") ? "; standing instructions missing" : ""));
  return missing;
}

/** The model answered, but without enough of the sections to be a summary, so nothing may be replaced by it. */
export class IncompleteSummaryError extends Error {
  constructor(readonly missing: readonly SummarySectionName[], message = "The summary is missing required sections") {
    super(message);
    this.name = "IncompleteSummaryError";
  }
}

interface PartialSummary { summary: ParsedCompactSummary; filled: number; input?: CompactSummaryInput }

/** Whether a section says more than that there is nothing to record. */
export const statesSomething = (body = "") => !/^(?:tbd|미정)?$/i.test(body.replace(/[\p{P}\p{S}\s]/gu, ""));

/** An answer that lacks sections is a summary when it states the goal and holds at least half of them. */
export function partialSummary({ sections }: ParsedCompactSummary, input?: CompactSummaryInput, note = t("be_structuredCompact.sectionNotStated")): PartialSummary | null {
  const filled = sectionCount(sections);
  if (!statesSomething(sections.Goal) || filled * 2 < SUMMARY_TEMPLATE_HEADERS_V1.length) return null;
  // A gap would read as "there is none", above all for open blockers and unsafe actions.
  const whole = Object.fromEntries(SUMMARY_TEMPLATE_HEADERS_V1.map((header) => [header, sections[header] ?? note]));
  return { summary: { templateVersion: 1, sections: whole }, filled, ...(input && { input }) };
}

/** The same for the whole lines of an answer that was cut off. The section the cut reached says that it is not complete. */
function cutOffSummary(text: string, input?: CompactSummaryInput): PartialSummary | null {
  const parsed = parseSummary(text.slice(0, Math.max(0, text.lastIndexOf("\n"))));
  const last = (Object.keys(parsed.sections) as SummarySectionName[]).at(-1);
  const note = t("be_structuredCompact.sectionCutOff");
  if (last !== undefined) parsed.sections[last] += `\n${note}`;
  return partialSummary(parsed, input, note);
}

/** The one with more sections; the second answer knows no less than the first, so it wins when both hold as many. */
const betterSummary = (first: PartialSummary | null, second: PartialSummary | null) =>
  second && second.filled >= (first?.filled ?? 0) ? second : first;

function deepFreeze<T>(obj: T): T {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj !== "object") return obj;
  if (Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze((obj as Record<string, unknown>)[key]);
  }
  return obj;
}

export function freezeBoundary(boundary: CompactBoundary): Readonly<CompactBoundary> {
  deepFreeze(boundary);
  return boundary;
}

/** Keep summaries in history so compaction preserves the cached system prefix.
 * Fence prior content as context; only messages outside that fence may direct action. */
export function renderCompactSummaryMessage(compactNum: number, summary: string, kept: readonly KeptMessage[] = []): string {
  return [
    t("be_structuredCompact.boundaryStub", { n: String(compactNum) }),
    "",
    ...(kept.length ? [t("be_structuredCompact.keptMessages"), "", ...kept.map(keptMessageBlock), ""] : []),
    t("be_structuredCompact.summaryMessageUseContext"),
    "",
    t("be_structuredCompact.summaryMessageSecurityGuard"),
    "",
    "<prior-context-summary>",
    neutralizeFenceClose(summary, "prior-context-summary"),
    "</prior-context-summary>",
  ].join("\n");
}

/** Put the person's messages into a boundary row. They cost no recent turn (the forced drop starts at 0.8 of the threshold)
 * and, where the rest is already above that, take at most half of what is left under the threshold. */
export function keepPersonMessages(
  row: { content: string; meta: { compactNum: number; keptMessages?: KeptMessage[] } },
  summary: string,
  messages: readonly KeptMessage[],
  budget: number,
  size: () => number,
  threshold: number,
): void {
  const render = (kept: KeptMessage[]) => {
    row.content = renderCompactSummaryMessage(row.meta.compactNum, summary, kept);
    row.meta.keptMessages = kept;
  };
  render([]);
  if (!messages.length) return;
  const bare = size();
  const line = threshold <= 0 ? Infinity : bare <= threshold * 0.8 ? threshold * 0.8 : (bare + threshold) / 2;
  for (let room = budget; room >= 100; room = Math.floor(room / 2)) {
    render(fitKeptMessages(messages, room));
    if (size() <= line) return;
  }
  render([]);
}

/** Migrate metadata-only summaries into their existing boundary row without rewriting populated rows. */
function withCompactSummaryInLatestBoundary(
  messages: GenericMessage[],
  summary: string | undefined,
): GenericMessage[] {
  if (summary === undefined || summary.length === 0) return messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i]!;
    if (row.role !== "user" || row.meta?.compactBoundary !== true) continue;
    if (typeof row.content !== "string" || row.content.includes("<prior-context-summary>")) return messages;
    const out = messages.slice();
    out[i] = { ...row, content: renderCompactSummaryMessage(row.meta.compactNum ?? 0, summary) };
    return out;
  }
  return messages;
}

/** Ensure forked or legacy history carries its summary in one boundary row; repeated application is inert. A row added or
 * rewritten in front of the others changes what their signed thinking was produced after, so they lose it. */
export function withSummaryBoundary(
  messages: GenericMessage[],
  source: { compactNum: number; summary: string | undefined; trigger?: "auto-compact" | "manual"; createdAt?: string },
): GenericMessage[] {
  const summary = source.summary;
  if (summary === undefined || summary.length === 0) return messages;
  if (messages.some((m) => m.role === "user" && m.meta?.compactBoundary === true)) {
    const migrated = withCompactSummaryInLatestBoundary(messages, summary);
    return migrated === messages ? messages : withoutReplayedReasoning(migrated, true);
  }
  const createdAt = source.createdAt === undefined ? Number.NaN : new Date(source.createdAt).getTime();
  const boundaryRow: GenericMessage = {
    role: "user",
    content: renderCompactSummaryMessage(source.compactNum, summary),
    meta: {
      compactBoundary: true,
      compactNum: source.compactNum,
      ...(Number.isFinite(createdAt) ? { createdAt } : {}),
      checkpointMeta: {
        removedMessages: 0,
        freedTokens: 0,
        compactNum: source.compactNum,
        ...(source.trigger !== undefined ? { trigger: source.trigger } : {}),
        summary: summary.slice(0, 200),
      },
    },
  };
  return [boundaryRow, ...withoutReplayedReasoning(messages, true)];
}

const MAX_PARSE_RETRY = 1;

// Bound user-supplied compact focus as a phrase rather than a document.
const MAX_COMPACT_FOCUS_CHARS = 2_000;

export const TOOL_BOUNDARY_LEDGER_K = 5;

const LEDGER_RESULT_MAX = 200;

export const DEFAULT_PRESERVE_RECENT_TURNS = 5;

type PreserveUnit = "user-turns" | "tool-rounds";

// Recap generation must use the common no-tool reviewer capability, never a direct transport.
export interface CompactRecapReviewer {
  review(
    task: "recap",
    prompt: string,
    options?: {
      systemPrompt?: string;
      signal?: AbortSignal;
      maxTokens?: number;
      /** Reject with `CutOffAnswerError` when the answer ended at its output limit. */
      rejectCutOff?: boolean;
      /** Send the summary request after this cached prefix (CompactionCachedPrefix.request) instead of on its own. */
      cachedPrefix?: unknown;
    },
  ): Promise<string>;
}

/**
 * The last chat request, offered as the summary request's cached prefix: the summary request repeats it byte for byte, so
 * the provider serves it from its prompt cache, and appends only the summary instruction and a digest of the rows the
 * prefix does not carry. The caller offers one only when the prefix can really hit the cache (same provider, model and
 * cache key, within the cache lifetime, and every row it carried unchanged).
 */
export interface CompactionCachedPrefix {
  /** Keys of the summary-input rows the prefix carries: `id:<messageId>` or `run:<scheduleRunId>`. */
  coveredKeys: ReadonlySet<string>;
  /** Input tokens of the prefix request, and the most the route takes; a summary request that would not fit is not sent. */
  prefixTokens: number;
  maxInputTokens: number;
  /** Opaque here: handed back to the reviewer, which sends it. */
  request: unknown;
}

/** How the summary request covered the rows it summarizes: each row once, from the cached prefix or from the digest. */
interface CompactSummaryInput {
  mode: "cached-prefix" | "digest";
  /** Summary-input rows the cached prefix carried verbatim (none in digest mode). */
  prefixRows: GenericMessage[];
  /** Summary-input rows sent as clipped digest lines. */
  digestRows: GenericMessage[];
}

/** A summary-input row's key, matched against CompactionCachedPrefix.coveredKeys. */
export function summaryInputKey(row: GenericMessage): string | undefined {
  if (row.meta?.scheduleRunId !== undefined) return `run:${row.meta.scheduleRunId}`;
  return typeof row.meta?.messageId === "string" ? `id:${row.meta.messageId}` : undefined;
}

// Room left for the reviewer's own instructions, which wrap the summary prompt in the cached-prefix request.
const CACHED_PREFIX_REVIEWER_MARGIN_TOKENS = 400;
// How much of the first verbatim row the instruction quotes to mark where the summarized part ends.
const CACHED_PREFIX_BOUNDARY_QUOTE_CHARS = 160;

export interface CompactWithBoundaryArgs {
  messages: GenericMessage[];
  /** The transcript plus schedule runs, without host parts: the summarizer must not read host text as the user's. */
  buildProviderMessages: (messages: GenericMessage[]) => GenericMessage[];
  memoryReviewer: CompactRecapReviewer;

  preserveRecentTokens: number;
  // Preserve the pending question in addition to the configured completed-user-turn floor.
  preserveRecentTurns?: number;
  /** Use user-turn floors between turns and tool-round floors inside active turns.
   * A user-turn floor inside a tool loop protects the whole turn and prevents reduction. */
  preserveUnit?: PreserveUnit;
  compactNum: number;

  sessionId: string;

  preflightTokens: number;
  /** The chat route's window; absent, the preflight threshold stands for it. */
  contextWindow?: number;
  /** The chat route's vendor and image tokenizer, so every size this pass measures matches the request projection. */
  wireRoute: WireEstimateRoute;
  /** The digest budget and tokenizer belong to the summarizer. Fit and preservation use the chat route. */
  summaryInputTokens?: number;
  /** The summary's output limit on the route that writes it (getSummaryOutputLimit); absent, the recap limit applies. */
  summaryMaxTokens?: number;
  /** Prompt sizes above which the model that writes the summary costs more per token. */
  summaryPriceSteps?: number[];
  /** Bytes the whole prompt may take where the summary's route limits them. */
  summaryMaxPromptBytes?: number;
  /** Keep the summary request small, for a route that just refused one for its rate. */
  smallSummary?: boolean;
  requireStructuredSummary?: boolean;
  /** Keep the accepted question and its following guidance in the current turn. */
  preserveFromMessageId?: string;
  abortSignal?: AbortSignal;
  // Fence compact focus as data; it cannot change which messages are selected.
  focus?: string;
  /** How many of the newest schedule runs stay verbatim; every older run is summarized wherever it sits. Default
   * {@link SCHEDULE_RUNS_KEPT_VERBATIM}; force-recover passes 0. */
  keepRecentScheduleRuns?: number;
  /** When offered, the summary request follows the cached prefix; otherwise, or if that request fails, it is the digest alone. */
  cachedPrefix?: CompactionCachedPrefix;
  /** Whether the chat route binds replayed thinking to everything before it (adaptive or unknown; see
   * claudeThinkingIsAdaptive). Decides whether the open tool round keeps its thinking (withoutReplayedReasoning). */
  prefixCheckedThinking: boolean;
}

/** The newest schedule runs compaction keeps verbatim: the size of the window the request used to show. */
export const SCHEDULE_RUNS_KEPT_VERBATIM = 20;

export interface CompactWithBoundaryResult {
  status: CompressionStatus;

  boundary: Readonly<CompactBoundary> | null;
  newHistory: GenericMessage[];

  removedCount: number;

  estimatedAfter: number;

  truncatedDir?: string;

  truncatedCount: number;
  /** Set when a summary was written: how its request covered the summarized rows. */
  summaryInput?: CompactSummaryInput;
}

/** Keep only the last line offsets. A trailing LF starts an empty line, just as in split("\n"). */
function archivedMessagePreview(text: string, filePath: string): string {
  const starts = [0];
  let lines = 1;
  for (let lf = text.indexOf("\n"); lf !== -1; lf = text.indexOf("\n", lf + 1)) {
    starts[lines % TRUNCATION_PRESERVED_LINES] = lf + 1;
    lines++;
  }
  const skipped = Math.max(0, lines - TRUNCATION_PRESERVED_LINES);
  return [
    `[…earlier ${skipped} lines truncated, full content saved to ${filePath}]`,
    text.slice(starts[skipped % TRUNCATION_PRESERVED_LINES]),
  ].join("\n");
}

const ARCHIVED_FILE = /^compact-\d+-msg-\d+-\d+-[0-9a-f-]{36}\.txt$/u;
const ARCHIVED_TEXT_BYTES = 16 * 1024 * 1024;
const textHash = (text: string) => createHash("sha256").update(text).digest("hex");

/** What a preview stands for, and its length. Only a file of this conversation that still holds what was archived counts. */
function readArchived(text: string, { file, sha256 }: NonNullable<MessageMeta["archivedText"]>, sessionId: string): { whole: string; shown: number } | undefined {
  try {
    if (!ARCHIVED_FILE.test(file)) return undefined;
    const filePath = path.join(aveHome(), "sessions", sessionId, "truncated", file);
    const whole = readStableRegularFileUtf8(filePath, ARCHIVED_TEXT_BYTES, "archived message");
    if (whole === null || textHash(whole) !== sha256) return undefined;
    const preview = archivedMessagePreview(whole, filePath);
    return text.startsWith(preview) ? { whole, shown: preview.length } : undefined;
  } catch (error) {
    log.warn(`compact: archived message not read (${errorMessage(error)})`);
    return undefined;
  }
}

/** A row that stands in the conversation as its preview, with its whole text again. Without its file the row says what is
 * missing and stays nobody's own words. */
export function withArchivedText(row: GenericMessage, sessionId: string): GenericMessage {
  if (row.role !== "user" || !row.meta?.archivedText) return row;
  const { archivedText, ...meta } = row.meta;
  const preview = userContentText(row.content);
  const read = readArchived(preview, archivedText, sessionId);
  if (!read) {
    if (meta.displayText === undefined) delete meta.typedByUser;
    return { ...row, meta: { ...meta, archivedText }, content: `[The archived text of this message could not be read; everything before its last lines is missing here.]\n${preview}` };
  }
  const { whole, shown } = read;
  // An edit or a retry can put further text behind the preview. Where the app added some of it, the display text ends what was typed.
  if (archivedText.typed && (meta.displayText === undefined || meta.displayText.startsWith(preview.slice(0, shown)))) {
    meta.typedByUser = true;
    if (meta.displayText !== undefined) meta.displayText = whole + meta.displayText.slice(shown);
  }
  return { ...row, content: whole + preview.slice(shown), meta };
}

async function truncateOversizeMessages(
  messages: GenericMessage[],
  sessionId: string,
  compactNum: number,
  wireRoute: WireEstimateRoute,
): Promise<{ messages: GenericMessage[]; truncatedCount: number; truncatedDir: string }> {
  const truncatedDir = path.join(aveHome(), "sessions", sessionId, "truncated");
  let truncatedCount = 0;
  const result: GenericMessage[] = [];
  let dirCreated = false;

  for (let i = 0; i < messages.length; i++) {
    let msg = messages[i];
    const msgTokens = estimateMessageTokensForWire(msg, wireRoute);
    // A boundary is bounded by what it keeps, and its preview would lose that.
    if (msgTokens <= TRUNCATION_THRESHOLD_TOKENS || msg.meta?.compactBoundary) {
      result.push(msg);
      continue;
    }
    if (msg.role === "user" && msg.meta?.archivedText) {
      // A preview can be large by itself; only text behind it is worth another file.
      const text = userContentText(msg.content);
      if ((readArchived(text, msg.meta.archivedText, sessionId)?.shown ?? text.length) === text.length) {
        result.push(msg);
        continue;
      }
      msg = withArchivedText(msg, sessionId);
    }

    if (!dirCreated) {
      await fs.mkdir(truncatedDir, { recursive: true, mode: 0o700 });
      dirCreated = true;
    }

    const uuid = randomUUID();
    const fileName = `compact-${compactNum}-msg-${i}-${Date.now()}-${uuid}.txt`;
    const filePath = path.join(truncatedDir, fileName);
    const fullText = extractMessageText(msg);
    await fs.writeFile(filePath, fullText, { mode: 0o600 });

    const previewText = archivedMessagePreview(fullText, filePath);
    const preview = rebuildMessageWithText(msg, previewText);
    if (msg.role === "user") {
      // The preview is the app's text: only a separate display text still holds the person's.
      const typed = msg.meta?.typedByUser && msg.meta.displayText === undefined;
      const { typedByUser, ...meta } = msg.meta ?? {};
      preview.meta = {
        ...meta, ...(typedByUser && !typed ? { typedByUser } : {}),
        archivedText: { file: fileName, sha256: textHash(fullText), shown: previewText.length, ...(typed ? { typed } : {}) },
      };
    }
    result.push(preview);
    truncatedCount++;
  }

  return { messages: result, truncatedCount, truncatedDir };
}

function extractMessageText(msg: GenericMessage): string {
  if (msg.role === "user") return userContentText(msg.content);
  if (msg.role === "assistant") {
    const tool = msg.toolCalls && msg.toolCalls.length > 0
      ? `\n[tool calls: ${msg.toolCalls.map((t) => t.name).join(", ")}]`
      : "";
    return `${msg.content}${tool}`;
  }
  // Archive tool names and error state so results remain understandable without assistant call metadata.
  const provenance = `[tool_result: tool=${msg.toolName ?? "?"}${msg.isError ? " error" : ""}]\n`;
  return `${provenance}${msg.content}`;
}

function rebuildMessageWithText(msg: GenericMessage, newText: string): GenericMessage {
  if (msg.role === "user") {
    return { ...msg, content: newText };
  }
  if (msg.role === "assistant") {
    return { ...msg, content: newText };
  }
  return { ...msg, content: newText };
}

/** Archive budget and forced-drop slices for recovery; return their path for the compact notice. */
async function archiveDroppedMessages(
  messages: GenericMessage[],
  sessionId: string,
  compactNum: number,
  label: "precompact-drop" | "forced-drop",
): Promise<string> {
  if (messages.length === 0) return "";
  const truncatedDir = path.join(aveHome(), "sessions", sessionId, "truncated");
  await fs.mkdir(truncatedDir, { recursive: true, mode: 0o700 });
  const uuid = randomUUID();
  const fileName = `compact-${compactNum}-${label}-${Date.now()}-${uuid}.json`;
  const filePath = path.join(truncatedDir, fileName);
  await fs.writeFile(filePath, JSON.stringify(messages, null, 2), { mode: 0o600 });
  return truncatedDir;
}

/** Shorten the summary's input to its budget (see shortenTranscript) and archive every row that lost text. */
async function fitSummaryInput(
  rows: GenericMessage[],
  limits: SummaryInputLimits,
  sessionId: string,
  compactNum: number,
): Promise<{ messages: GenericMessage[]; text: string; droppedCount: number; clippedCount: number; truncatedDir: string }> {
  const parts = rows.map(transcriptLines);
  const fitted = fitTranscript(parts.flat(), limits);
  let at = 0;
  const lines = parts.map((part) => {
    const kept = fitted.lines.slice(at, at + part.length);
    at += part.length;
    return { gone: kept.every((line) => line === undefined), whole: kept.every((line, i) => line === part[i]) };
  });
  const messages = rows.filter((_row, i) => !lines[i]?.gone);
  // A small recap route may have to leave runs out of the summary; the boundary still covers them, so none returns.
  const dropped = rows.filter((row, i) => lines[i]?.gone && row.meta?.scheduleRunId === undefined);
  const clipped = rows.filter((_row, i) => !lines[i]?.gone && !lines[i]?.whole);
  const truncatedDir = await archiveDroppedMessages([...dropped, ...clipped], sessionId, compactNum, "precompact-drop");
  return { messages, text: transcriptText(fitted), droppedCount: dropped.length, clippedCount: clipped.length, truncatedDir };
}

/** Preserve safe recent boundaries, summarize through the reviewer, and freeze the resulting checkpoint.
 * The returned history carries its summary, so restoring it applies the whole result. */
export async function compactWithBoundary(
  args: CompactWithBoundaryArgs,
): Promise<CompactWithBoundaryResult> {
  const {
    messages,
    buildProviderMessages,
    memoryReviewer,
    preserveRecentTokens,
    preserveRecentTurns = DEFAULT_PRESERVE_RECENT_TURNS,
    preserveUnit = "user-turns",
    compactNum,
    sessionId,
    preflightTokens,
    contextWindow = preflightTokens,
    wireRoute,
    abortSignal,
    focus,
    summaryInputTokens,
    summaryMaxTokens,
    summaryPriceSteps,
    summaryMaxPromptBytes,
    smallSummary,
    keepRecentScheduleRuns = SCHEDULE_RUNS_KEPT_VERBATIM,
    cachedPrefix,
    prefixCheckedThinking,
    preserveFromMessageId,
  } = args;

  const { messages: workingMessages, truncatedCount, truncatedDir: perMessageTruncDir } =
    await truncateOversizeMessages(messages, sessionId, compactNum, wireRoute);

  const split = splitForBoundary(
    workingMessages,
    preserveRecentTokens,
    preserveRecentTurns,
    preserveUnit,
    wireRoute,
    preserveFromMessageId,
  );
  const { protectedPreserveCount } = split;
  let { toCompact, toPreserve } = split;
  // The rows that go are summarized from their whole text; only a row that stays is sent as its archived preview.
  if (truncatedCount > 0) {
    const whole = new Map(workingMessages.map((message, i) => [message, messages[i] ?? message]));
    toCompact = toCompact.map((message) => whole.get(message) ?? message);
  }
  // The chat's prefix holds only the preview of these, so their whole text goes behind it.
  const previewed = new Set(toCompact.filter((message) => message.meta?.archivedText).map(summaryInputKey));
  toCompact = toCompact.map((message) => withArchivedText(message, sessionId));

  // Schedule runs are history, so a run older than the last compacted row is summarized with it. But runs arrive on
  // their own clock, and a routine can record hundreds after the last answer, where no transcript row is old enough to
  // compact. So runs are also bounded by recency among themselves: the newest few stay verbatim and every older one is
  // summarized wherever it sits, before, between or after the transcript rows.
  const projectedSplit = buildProviderMessages(toCompact);
  const lastCompactedRow = projectedSplit.findLastIndex(({ meta }) => meta?.scheduleRunId === undefined);
  const liveRuns = buildProviderMessages(workingMessages).flatMap(({ meta }) => meta?.scheduleRunId ?? []);
  const compactableRuns = new Set([
    ...projectedSplit.slice(0, lastCompactedRow + 1).flatMap(({ meta }) => meta?.scheduleRunId ?? []),
    ...liveRuns.slice(0, Math.max(0, liveRuns.length - keepRecentScheduleRuns)),
  ]);
  // A boundary still ahead of the preserved tail is folded in, so the new boundary carries every run it covered.
  if (compactableRuns.size > 0) {
    const leadingBoundaries = toPreserve.findIndex((message) => message.meta?.compactBoundary !== true);
    const fold = leadingBoundaries < 0 ? toPreserve.length : leadingBoundaries;
    toCompact = [...toCompact, ...toPreserve.slice(0, fold)];
    toPreserve = toPreserve.slice(fold);
  }
  // The toCompact projection carries every run its boundary does not cover, including those recorded after its last row.
  const projected = buildProviderMessages(toCompact).filter(({ meta }) =>
    meta?.scheduleRunId === undefined || compactableRuns.has(meta.scheduleRunId));

  if (projected.length === 0) {
    if (truncatedCount > 0) {
      const estimatedAfter = estimateMessagesTokens(workingMessages, wireRoute);
      log.info(`compact: status=content_truncated truncated=${truncatedCount} estimatedAfter=${estimatedAfter} compactNum=${compactNum}`);
      return {
        status: CompressionStatus.CONTENT_TRUNCATED,
        boundary: null,
        newHistory: workingMessages,
        removedCount: truncatedCount,
        estimatedAfter,
        truncatedDir: perMessageTruncDir,
        truncatedCount,
      };
    }
    const noopEstimatedAfter = estimateMessagesTokens(messages, wireRoute);
    log.info(`compact: status=noop estimatedAfter=${noopEstimatedAfter} compactNum=${compactNum}`);
    return {
      status: CompressionStatus.NOOP,
      boundary: null,
      newHistory: messages,
      removedCount: 0,
      estimatedAfter: noopEstimatedAfter,
      truncatedCount: 0,
    };
  }

  let summary: ParsedCompactSummary | null = null;
  // A summary cut at its output limit loses its last sections, open blockers and unsafe actions first, and one without its
  // sections is none, so it is asked for once more, whichever request the first answer came from.
  let unusableAnswers = 0;
  let partial: PartialSummary | null = null;
  let missing: SummarySectionName[] = [];
  let summaryInput: CompactSummaryInput | undefined;
  // The cached-prefix request first: the rows the prefix carries are read from the cache, the rest as digest lines.
  const prefixPlan = cachedPrefix ? planCachedPrefixSummary(cachedPrefix, projected, buildProviderMessages(toPreserve), previewed) : undefined;
  if (cachedPrefix && prefixPlan) {
    const instruction = prefixPlan.boundaryQuote === undefined
      ? t("be_structuredCompact.cachedPrefixInstruction")
      : t("be_structuredCompact.cachedPrefixInstructionWithBoundary", { boundary: prefixPlan.boundaryQuote });
    const fixedTokens = cachedPrefix.prefixTokens + CACHED_PREFIX_REVIEWER_MARGIN_TOKENS
      + estimateTokens(summaryPrompt({ conversationText: "", compactNum, focus, cachedPrefix: { instruction } }));
    const digest = shortenTranscript(prefixPlan.digestRows.flatMap(transcriptLines), cachedPrefix.maxInputTokens - fixedTokens, "rows");
    if (fixedTokens + digest.tokens <= cachedPrefix.maxInputTokens) {
      const input: CompactSummaryInput = { mode: "cached-prefix", prefixRows: prefixPlan.prefixRows, digestRows: prefixPlan.digestRows };
      const conversationText = transcriptText(digest);
      try {
        const text = await callSummaryLLM({
          memoryReviewer,
          conversationText,
          compactNum,
          abortSignal,
          ...(focus !== undefined ? { focus } : {}),
          ...(summaryMaxTokens !== undefined ? { summaryMaxTokens } : {}),
          cachedPrefix: { instruction, request: cachedPrefix.request },
        });
        const parsed = parseSummary(text);
        // Only a summary with every section counts; anything else (no text, a tool call) falls back to the digest.
        if (parsed.raw === undefined) {
          summary = parsed;
          summaryInput = input;
        } else {
          partial = partialSummary(parsed, input);
          unusableAnswers += 1;
          missing = reportMissingSections(parsed, "cached-prefix");
        }
      } catch (error) {
        if (abortSignal?.aborted) throw error;
        if (error instanceof CutOffAnswerError) {
          partial = cutOffSummary(error.text, input);
          unusableAnswers += 1;
        }
        log.warn(`compact: cached-prefix summary failed (${errorMessage(error)}); sending the digest alone`);
      }
    }
  }

  // Shorten excess combined input before summary generation, even when each message fits individually. A summary written
  // on the cached prefix read every row there, so nothing is archived for it.
  // The room is that of the second request, which also says what the first answer lacked.
  const emptyPrompt = summaryPrompt({ conversationText: "", compactNum, focus, missing: SUMMARY_TEMPLATE_HEADERS_V1 });
  const promptTokens = estimateTokens(emptyPrompt);
  const inputLimit = summaryInputTokens !== undefined && summaryInputTokens > 0 ? summaryInputTokens : preflightTokens;
  const llmInputBudget = inputLimit > 0 ? Math.max(1, Math.floor(inputLimit * 0.9) - promptTokens) : Infinity;
  const reverseBudgetResult = summary
    ? { messages: projected, text: "", droppedCount: 0, clippedCount: 0, truncatedDir: "" }
    : await fitSummaryInput(projected, {
      budget: llmInputBudget, fixedTokens: promptTokens, priceSteps: summaryPriceSteps,
      maxBytes: transcriptByteRoom(summaryMaxPromptBytes, emptyPrompt), small: smallSummary,
    }, sessionId, compactNum);
  const finalToCompact = reverseBudgetResult.messages.filter((message) => message.meta?.scheduleRunId === undefined);
  const reverseBudgetDir = reverseBudgetResult.truncatedDir;
  const totalTruncatedCount = truncatedCount + reverseBudgetResult.droppedCount + reverseBudgetResult.clippedCount;

  if (!summary) {
    const conversationText = reverseBudgetResult.text;
    const maxUnusable = args.requireStructuredSummary ? 1 : 1 + MAX_PARSE_RETRY;
    while (!summary) {
      let text: string;
      try {
        text = await callSummaryLLM({
          memoryReviewer,
          conversationText,
          compactNum,
          abortSignal,
          ...(focus !== undefined ? { focus } : {}),
          ...(summaryMaxTokens !== undefined ? { summaryMaxTokens } : {}),
          ...(summaryInputTokens !== undefined ? { summaryInputTokens } : {}),
          missing,
        });
      } catch (error) {
        if (args.requireStructuredSummary || !(error instanceof CutOffAnswerError)) {
          // No answer to compare with: a usable first one is not paid for again.
          if (!partial || abortSignal?.aborted) throw error;
          log.warn(`compact: second summary request failed (${errorMessage(error)}); using the incomplete first answer`);
          summary = partial.summary;
          break;
        }
        unusableAnswers += 1;
        partial = betterSummary(partial, cutOffSummary(error.text));
        if (unusableAnswers < maxUnusable) continue;
        // Not enough to keep: the history stays.
        if (!partial) throw error;
        summary = partial.summary;
        break;
      }
      const parsed = parseSummary(text);
      if (parsed.raw === undefined) {
        summary = parsed;
        partial = null;
        break;
      }
      unusableAnswers += 1;
      missing = reportMissingSections(parsed, "digest");
      partial = betterSummary(partial, partialSummary(parsed));
      if (unusableAnswers < maxUnusable) continue;
      if (args.requireStructuredSummary || !partial) throw new IncompleteSummaryError(missing);
      log.warn(`compact: using an incomplete summary (${partial.filled}/${SUMMARY_TEMPLATE_HEADERS_V1.length} sections)`);
      summary = partial.summary;
    }
    summaryInput = partial?.input ?? { mode: "digest", prefixRows: [], digestRows: reverseBudgetResult.messages };
  }

  // Derive pinned artifacts and tool ledger from the post-archive messages actually summarized.
  const pinnedArtifacts = collectPinned(finalToCompact);
  const toolBoundaryLedger = makeToolLedger(finalToCompact, TOOL_BOUNDARY_LEDGER_K);

  const boundary = freezeBoundary({
    templateVersion: 1,
    structuredSummary: summary,
    recentVerbatim: toPreserve,
    pinnedArtifacts,
    toolBoundaryLedger,
    createdAt: new Date().toISOString(),
    compactNum,
  });

  // Persist checkpoint metadata so reload renders a divider rather than a raw user bubble.
  // Use the same pre/post token delta as the live compact notice.
  const preamble = renderBoundaryAsPreamble(boundary);
  const stubRemovedMessages = finalToCompact.length + reverseBudgetResult.droppedCount;
  const summaryCounts = { summarized: finalToCompact.length, dropped: reverseBudgetResult.droppedCount };
  const boundaryCreatedAtMs = new Date(boundary.createdAt).getTime();
  const priorBoundary = toCompact.findLast((message) => message.meta?.compactedScheduleRunIds !== undefined);
  const compactedScheduleRunIds = new Set(priorBoundary?.meta?.compactedScheduleRunIds);
  // Runs archived to fit the summary budget are covered as well, so none of them enters the next request again.
  for (const { meta } of projected) {
    if (meta?.scheduleRunId !== undefined) compactedScheduleRunIds.add(meta.scheduleRunId);
  }
  const stubMessage = {
    role: "user",
    content: "",
    meta: {
      compactBoundary: true,
      keptMessages: [] as KeptMessage[],
      compactedScheduleRunIds: [...compactedScheduleRunIds],
      ...carriedOwnAddressMeta(toCompact, sessionId),
      // A cutoff from the rolling window older sessions used still applies to the runs before it.
      ...(priorBoundary?.meta?.omittedScheduleRunsThrough !== undefined
        ? { omittedScheduleRunsThrough: priorBoundary.meta.omittedScheduleRunsThrough }
        : {}),
      compactNum,
      removedCount: stubRemovedMessages,
      compactedAt: boundary.createdAt,
      boundary,
      createdAt: boundaryCreatedAtMs,
      checkpointMeta: {
        removedMessages: stubRemovedMessages,
        summaryCounts,
        freedTokens: 0,
        compactNum,
        trigger: "auto-compact",
      },
    },
  } satisfies GenericMessage;
  // Signed reasoning on retained rows was produced with the pre-summary history
  // as its prefix, so it no longer matches the conversation it would be replayed
  // in. Text and tool calls stay; only an open tool round on an extended-thinking route keeps its reasoning.
  let newHistory: GenericMessage[] = [stubMessage, ...withoutReplayedReasoning(toPreserve, prefixCheckedThinking)];
  const keep = (rows: GenericMessage[]) => keepPersonMessages(
    stubMessage, preamble, rows.flatMap(personMessages), keptMessagesBudget(contextWindow, preflightTokens),
    () => estimateMessagesTokens(newHistory, wireRoute), preflightTokens,
  );
  keep(toCompact);
  let estimatedAfter = estimateMessagesTokens(newHistory, wireRoute);
  stubMessage.meta.checkpointMeta.freedTokens = Math.max(0, estimateMessagesTokens(finalToCompact, wireRoute)
    - estimateMessagesTokens([{ role: "user", content: stubMessage.content }], wireRoute));

  // If summarized history still exceeds budget, archive an older preserve slice while protecting recent turns.
  const forcedDropCap = Math.max(0, toPreserve.length - protectedPreserveCount);
  if (preflightTokens > 0 && estimatedAfter > preflightTokens * 0.8 && forcedDropCap > 0) {
    const rawDropCount = Math.min(Math.ceil(toPreserve.length / 2), forcedDropCap);
    // Advance past orphan tool results or the next provider request will fail pair validation.
    const boundarySafeDropCount = adjustForwardToToolBoundary(toPreserve, rawDropCount);
    const protectedSafeDropCount = boundarySafeDropCount <= forcedDropCap ? boundarySafeDropCount : 0;
    const dropCount = clampDropBeforeLatestRenderableUser(toPreserve, protectedSafeDropCount);
    if (dropCount > 0) {
      const droppedSlice = toPreserve.slice(0, dropCount);
      const survivingPreserve = toPreserve.slice(dropCount);
      const forcedArchiveDir = await archiveDroppedMessages(
        droppedSlice,
        sessionId,
        compactNum,
        "forced-drop",
      );
      newHistory = [stubMessage, ...withoutReplayedReasoning(survivingPreserve, prefixCheckedThinking)];
      keep([...toCompact, ...droppedSlice]);
      estimatedAfter = estimateMessagesTokens(newHistory, wireRoute);
      const finalTruncDir = forcedArchiveDir || reverseBudgetDir || perMessageTruncDir || "";
      const finalTruncCount = totalTruncatedCount + dropCount;
      const forcedRemoved = stubRemovedMessages + dropCount;
      summaryCounts.dropped += dropCount;
      stubMessage.meta.removedCount = forcedRemoved;
      stubMessage.meta.checkpointMeta.removedMessages = forcedRemoved;
      log.warn(`compact: status=reduced_insufficient_forced removed=${forcedRemoved} truncated=${finalTruncCount} estimatedAfter=${estimatedAfter} preflight=${preflightTokens} compactNum=${compactNum}`);
      return {
        status: CompressionStatus.REDUCED_INSUFFICIENT_FORCED,
        boundary,
        newHistory,
        removedCount: forcedRemoved,
        estimatedAfter,
        truncatedCount: finalTruncCount,
        ...(finalTruncDir !== "" ? { truncatedDir: finalTruncDir } : {}),
        summaryInput,
      };
    }
    log.warn(`compact: forced-drop skipped to preserve last ${preserveRecentTurns} turn(s) and latest user message (estimatedAfter=${estimatedAfter} preflight=${preflightTokens} compactNum=${compactNum})`);
  }

  const summarizedTruncDir = reverseBudgetDir || perMessageTruncDir || "";
  log.info(`compact: status=summarized removed=${stubRemovedMessages} truncated=${totalTruncatedCount} estimatedAfter=${estimatedAfter} compactNum=${compactNum}`);
  return {
    status: CompressionStatus.SUMMARIZED,
    boundary,
    newHistory,
    removedCount: stubRemovedMessages,
    estimatedAfter,
    truncatedCount: totalTruncatedCount,
    ...(summarizedTruncDir !== "" ? { truncatedDir: summarizedTruncDir } : {}),
    summaryInput,
  };
}

/**
 * Split the summary-input rows between the cached prefix and the digest: a row the prefix carries is read there, every
 * other row becomes a digest line, so each is covered once. When the prefix also carries rows that stay verbatim (the
 * preserved tail), the instruction quotes the first of them as the point where the summarized part ends. A prefix that
 * carries none of the summary-input rows is no help, so the plan is empty.
 */
function planCachedPrefixSummary(
  cachedPrefix: CompactionCachedPrefix,
  projected: GenericMessage[],
  preservedProjected: GenericMessage[],
  previewed: ReadonlySet<string | undefined>,
): { prefixRows: GenericMessage[]; digestRows: GenericMessage[]; boundaryQuote?: string } | undefined {
  const covered = (row: GenericMessage) => {
    const key = summaryInputKey(row);
    return key !== undefined && cachedPrefix.coveredKeys.has(key);
  };
  const inPrefix = (row: GenericMessage) => covered(row) && !previewed.has(summaryInputKey(row));
  const prefixRows = projected.filter(inPrefix);
  if (prefixRows.length === 0) return undefined;
  const digestRows = projected.filter((row) => !inPrefix(row));
  const firstVerbatim = preservedProjected.find(covered);
  if (firstVerbatim === undefined) return { prefixRows, digestRows };
  const text = firstVerbatim.role === "user" ? userContentText(firstVerbatim.content) : firstVerbatim.content;
  const boundaryQuote = text.replace(/\s+/g, " ").trim().slice(0, CACHED_PREFIX_BOUNDARY_QUOTE_CHARS);
  // A verbatim row with no text to quote leaves the boundary unmarkable, so the digest alone is sent.
  return boundaryQuote.length > 0 ? { prefixRows, digestRows, boundaryQuote } : undefined;
}

/** Metadata keeps display text unwrapped; model-facing boundary rows add the context fence. */
export function renderBoundaryAsPreamble(boundary: CompactBoundary): string {
  if (boundary.structuredSummary.raw !== undefined && boundary.structuredSummary.raw.length > 0) {
    return boundary.structuredSummary.raw;
  }
  const sectionLines: string[] = [];
  for (const header of SUMMARY_TEMPLATE_HEADERS_V1) {
    const body = boundary.structuredSummary.sections[header];
    if (body) {
      sectionLines.push(`## ${header}`, body, "");
    }
  }

  if (boundary.toolBoundaryLedger.length > 0) {
    sectionLines.push("## Recent Tool Activity Ledger");
    for (const entry of boundary.toolBoundaryLedger) {
      const errFlag = entry.isError ? " [error]" : "";
      sectionLines.push(`- round ${entry.round}: ${entry.toolName}${errFlag} → ${entry.resultSummary}`);
    }
    sectionLines.push("");
  }

  if (boundary.pinnedArtifacts.length > 0) {
    sectionLines.push("## Pinned Artifacts");
    for (const a of boundary.pinnedArtifacts) {
      sectionLines.push(`- ${a}`);
    }
    sectionLines.push("");
  }

  const header = `# Compact #${boundary.compactNum} (${boundary.createdAt})`;
  return [header, "", ...sectionLines].join("\n").trimEnd();
}

/** The recent-turn floor outranks the token ceiling; an oversized singleton may otherwise leave no tail.
 * Align tool pairs with bounded backward adjustment, then remove orphan result prefixes. */
function splitForBoundary(
  messages: GenericMessage[],
  preserveRecentTokens: number,
  preserveRecentTurns = DEFAULT_PRESERVE_RECENT_TURNS,
  preserveUnit: PreserveUnit,
  wireRoute: WireEstimateRoute,
  preserveFromMessageId?: string,
): { toCompact: GenericMessage[]; toPreserve: GenericMessage[]; protectedPreserveCount: number } {
  if (messages.length === 0) {
    return { toCompact: [], toPreserve: [], protectedPreserveCount: 0 };
  }
  let turnPreserveStart = preserveUnit === "tool-rounds"
    ? findRecentToolRoundPreserveStart(messages, preserveRecentTurns)
    : findRecentTurnPreserveStart(messages, preserveRecentTurns);
  if (preserveFromMessageId !== undefined) {
    const acceptedInput = messages.findIndex((message) => message.meta?.messageId === preserveFromMessageId);
    if (acceptedInput >= 0) turnPreserveStart = Math.min(turnPreserveStart, acceptedInput);
  }
  const protectedPreserveCount =
    turnPreserveStart < messages.length ? messages.length - turnPreserveStart : 0;
  if (preserveRecentTokens <= 0 && turnPreserveStart >= messages.length) {
    return { toCompact: messages, toPreserve: [], protectedPreserveCount: 0 };
  }
  let preserveStart = messages.length;
  let preservedTokens = 0;
  if (preserveRecentTokens > 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msgTokens = estimateMessageTokensForWire(messages[i], wireRoute);
      if (preservedTokens + msgTokens > preserveRecentTokens) break;
      preservedTokens += msgTokens;
      preserveStart = i;
    }
  }
  preserveStart = Math.min(preserveStart, turnPreserveStart);
  preserveStart = adjustToToolBoundary(messages, preserveStart);
  // Deep chains can exceed backward adjustment; move orphan result prefixes into the compacted slice.
  preserveStart = adjustForwardToToolBoundary(messages, preserveStart);
  if (preserveUnit === "tool-rounds") {
    // Pin the current question before preserved tool rounds so compaction cannot remove the task itself.
    const pinned = latestRenderableUserIndex(messages, preserveStart);
    if (pinned >= 0) {
      return {
        toCompact: [
          ...messages.slice(0, pinned),
          ...messages.slice(pinned + 1, preserveStart),
        ],
        toPreserve: [messages[pinned], ...messages.slice(preserveStart)],
        // Count the pinned question as protected so forced dropping cannot remove it.
        protectedPreserveCount: protectedPreserveCount + 1,
      };
    }
  }
  return {
    toCompact: messages.slice(0, preserveStart),
    toPreserve: messages.slice(preserveStart),
    protectedPreserveCount,
  };
}

function latestRenderableUserIndex(messages: GenericMessage[], end: number): number {
  for (let i = Math.min(end, messages.length) - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user" && message.meta?.compactBoundary !== true) return i;
  }
  return -1;
}

/** Count assistant tool-call rounds so older work in one active turn remains reducible. */
function findRecentToolRoundPreserveStart(messages: GenericMessage[], keepRounds: number): number {
  const keep = Math.max(0, Math.floor(keepRounds));
  if (keep === 0) return messages.length;
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "assistant" || !message.toolCalls || message.toolCalls.length === 0) continue;
    seen += 1;
    if (seen === keep) return i;
  }
  return 0;
}

function findRecentTurnPreserveStart(messages: GenericMessage[], preserveRecentTurns: number): number {
  const keepCompletedTurns = Math.max(0, Math.floor(preserveRecentTurns));
  if (keepCompletedTurns === 0) return messages.length;

  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "user" && msg.meta?.compactBoundary !== true) {
      userIndices.push(i);
    }
  }
  if (userIndices.length === 0) return messages.length;

  const last = messages[messages.length - 1];
  const trailingPendingUser = last.role === "user" && last.meta?.compactBoundary !== true;
  const turnsToKeep = keepCompletedTurns + (trailingPendingUser ? 1 : 0);
  const startIndex = Math.max(0, userIndices.length - turnsToKeep);
  return userIndices[startIndex] ?? messages.length;
}

/** Bound backward adjustment to avoid collapsing all useful input into the preserve region.
 * Summary input can contain partial pairs; provider replay cannot. */
function adjustToToolBoundary(messages: GenericMessage[], idx: number): number {
  const minIdx = Math.max(0, idx - 3);
  let cur = idx;
  while (cur > minIdx) {
    const m = messages[cur];
    if (m.role === "tool_result") {
      cur--;
    } else if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      cur--;
    } else {
      break;
    }
  }
  return cur;
}

/** Advance without a bound past orphan result prefixes in replayed history.
 * An empty preserve tail is valid and safer than an unmatched result. */
function adjustForwardToToolBoundary(messages: GenericMessage[], idx: number): number {
  let cur = idx;
  while (cur < messages.length) {
    const m = messages[cur];
    if (m.role === "tool_result") {
      cur++;
    } else {
      break;
    }
  }
  return cur;
}

function clampDropBeforeLatestRenderableUser(messages: GenericMessage[], dropCount: number): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === "user" && message.meta?.compactBoundary !== true) {
      return Math.min(dropCount, i);
    }
  }
  return dropCount;
}

/** The sign-in runtime's own instructions around the request. */
const SUBSCRIPTION_ENVELOPE_BYTES = 8 * 1024;

/** What a prompt of limited bytes leaves for the transcript beside `prompt`. */
export function transcriptByteRoom(maxPromptBytes: number | undefined, prompt: string): number | undefined {
  return maxPromptBytes === undefined ? undefined
    : maxPromptBytes - promptBytes(prompt) - promptBytes(t("be_structuredCompact.callSummarySystemPrompt")) - SUBSCRIPTION_ENVELOPE_BYTES;
}

const sectionNames = (sections: readonly SummarySectionName[]) => ({ sections: sections.join("; ") });

/** The task again, after the transcript: a long one ends with somebody's request, and a small model answers that instead.
 * It is the last text of the request, so nothing before it changes for the provider's cache. */
export const SUMMARY_RULES_AFTER = t("be_structuredCompact.summaryRulesAfter", sectionNames(SUMMARY_TEMPLATE_HEADERS_V1));

function summaryPrompt(args: {
  conversationText: string; compactNum: number; focus?: string; cachedPrefix?: { instruction: string }; missing?: readonly SummarySectionName[];
}): string {
  const isoTime = new Date().toISOString();
  const templateValues: Record<string, string> = {
    conversationText: args.conversationText,
    timestamp: isoTime,
    compactNum: String(args.compactNum),
  };
  const templatePrompt = SUMMARY_TEMPLATE_PROMPT_V1.replace(
    /\{\{(\w+)\}\}/g,
    (_match, key) => templateValues[key] ?? _match,
  );
  const focus = args.focus?.trim().slice(0, MAX_COMPACT_FOCUS_CHARS);
  const prompt = args.cachedPrefix ? `${args.cachedPrefix.instruction}\n\n${templatePrompt}` : templatePrompt;
  const rules = args.missing?.length ? `${SUMMARY_RULES_AFTER}\n\n${t("be_structuredCompact.summaryLacked", sectionNames(args.missing))}` : SUMMARY_RULES_AFTER;
  const task = focus
    ? [
        prompt,
        "",
        t("be_structuredCompact.summaryFocusInstruction"),
        "<compact-focus>",
        neutralizeFenceClose(focus, "compact-focus"),
        "</compact-focus>",
      ].join("\n")
    : prompt;
  return `${task}\n\n${rules}`;
}

export async function callSummaryLLM(args: {
  memoryReviewer: CompactRecapReviewer;
  conversationText: string;
  compactNum: number;
  abortSignal?: AbortSignal;
  focus?: string;
  summaryInputTokens?: number;
  summaryMaxTokens?: number;
  /** Prefix the prompt with this instruction and send it after the cached prefix (see CompactionCachedPrefix). */
  cachedPrefix?: { instruction: string; request: unknown };
  /** What the answer before this request lacked. */
  missing?: readonly SummarySectionName[];
}): Promise<string> {
  const filledPrompt = summaryPrompt(args);
  if (args.summaryInputTokens !== undefined && estimateTokens(filledPrompt) > args.summaryInputTokens * 0.9) {
    throw new Error("Compaction model input exceeds its context budget");
  }
  return (await args.memoryReviewer.review("recap", filledPrompt, {
    systemPrompt: t("be_structuredCompact.callSummarySystemPrompt"),
    rejectCutOff: true,
    ...(args.summaryMaxTokens !== undefined && { maxTokens: args.summaryMaxTokens }),
    ...(args.abortSignal !== undefined && { signal: args.abortSignal }),
    ...(args.cachedPrefix !== undefined && { cachedPrefix: args.cachedPrefix.request }),
  })).trim();
}

export function collectPinned(messages: GenericMessage[]): string[] {
  const pinned = new Set<string>();
  for (const msg of messages) {
    if (msg.role === "tool_result" && msg.toolName === "skill") {
      const head = msg.content.slice(0, 200).split("\n", 1)[0] ?? "";
      if (head) pinned.add(`skill:${head}`);
    }
    if (msg.meta?.lock === true) {
      const sig = msg.role === "user"
        ? `lock-user:${userContentText(msg.content).slice(0, 80)}`
        : msg.role === "assistant"
          ? `lock-assistant:${msg.content.slice(0, 80)}`
          : `lock-tool:${msg.toolName ?? "?"}:${msg.content.slice(0, 80)}`;
      pinned.add(sig);
    }
  }
  return Array.from(pinned);
}

export function makeToolLedger(messages: GenericMessage[], k: number, round = 0): ToolCallSummary[] {
  const entries: ToolCallSummary[] = [];
  for (const msg of messages) {
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      round++;
    }
    if (msg.role !== "tool_result") continue;
    const trimmed = msg.content.length > LEDGER_RESULT_MAX
      ? msg.content.slice(0, LEDGER_RESULT_MAX) + "…"
      : msg.content;
    const entry: ToolCallSummary = {
      round,
      toolName: msg.toolName ?? "?",
      resultSummary: trimmed,
    };
    if (msg.isError) entry.isError = true;
    entries.push(entry);
  }
  return entries.slice(-k);
}

/** Strip signed reasoning from retained assistant rows. The summary replaced everything before them, so every block's
 * prefix changed. A prefix-checked route (adaptive thinking, or unknown) would fail such a block, and adaptive thinking
 * needs no block at the start of a turn, so it keeps none. An extended-thinking route checks no prefix but needs the last
 * assistant turn to open with thinking, so it keeps the tool round still open at the tail. The round stays open while no
 * sent assistant row follows it: mid-turn guidance or a stored re-prompt may sit after its results, and an empty or
 * reasoning-only row is never sent once its reasoning is stripped. */
function withoutReplayedReasoning(rows: GenericMessage[], prefixCheckedThinking: boolean): GenericMessage[] {
  if (prefixCheckedThinking) {
    return rows.map((row) => {
      if (row.role !== "assistant" || row.thinkingBlocks === undefined) return row;
      const { thinkingBlocks: _signedReasoning, ...rest } = row;
      return rest;
    });
  }
  const lastAssistantIndex = rows.findLastIndex((row) =>
    row.role === "assistant" && assistantRowReachesWire({ ...row, thinkingBlocks: undefined }));
  const lastAssistant = rows[lastAssistantIndex];
  const openToolRound = lastAssistant?.role === "assistant" && (lastAssistant.toolCalls?.length ?? 0) > 0
    ? lastAssistantIndex : -1;
  return rows.map((row, i) => {
    if (row.role !== "assistant" || i === openToolRound || row.thinkingBlocks === undefined) return row;
    const { thinkingBlocks: _signedReasoning, ...rest } = row;
    return rest;
  });
}
