import { PROMPT_CACHE_TTL_MS } from "./llm/vercel/prompt-cache.js";
import type { GenericMessage, LLMVendor, UserContentPart } from "./llm/types.js";
import { serializeMessageForEstimation } from "./llm/types.js";
import { selectAssistantWireThinkingBlocks } from "./llm/assistant-wire-content.js";
import { hostTpmDefault } from "../shared/model-host-policy.js";
import {
  getUsableContext,
  getPreflightThreshold,
  resolveModelContextWindow,
} from "../shared/context-budget.js";
import { buildToolResultStrippedStub, buildToolResultTruncatedStub, isToolResultStrippedStub } from "../shared/tool-result-stub.js";
import {
  estimateMultimodalTokenOverhead,
  estimateUserMessageTokens,
} from "../shared/multimodal-token-estimate.js";
import { estimateTokens } from "../shared/token-estimate.js";
import { dropToolResultImage, type ConversationHistory } from "./conversation-history.js";
import { isBoundedSkillReadResult } from "../main/skill-overlay.js";
import { unchangedReadPointerTarget } from "../tools/file-read-state.js";
import { PREVIOUS_IMAGE_PLACEHOLDER } from "./wire-serialize.js";

export { countHangul, estimateTokens } from "../shared/token-estimate.js";

// Resolve context windows from settings, endpoint reports, catalog, then the conservative default.

// Resolve the prompt cap and context window from the same route.
function budgetWindow(
  vendor: LLMVendor,
  model: string,
  resolvedContextWindow: number | undefined,
  inputLimit: number | undefined,
): { contextWindow: number; inputLimit?: number } {
  if (resolvedContextWindow !== undefined) {
    return { contextWindow: resolvedContextWindow, ...(inputLimit !== undefined ? { inputLimit } : {}) };
  }
  const resolved = resolveModelContextWindow({ vendor, model });
  return { contextWindow: resolved.contextWindow, ...(resolved.inputLimit !== undefined ? { inputLimit: resolved.inputLimit } : {}) };
}

/** Use context after output and safety reserves as the fullness denominator. */
export function getModelUsableContext(
  vendor: LLMVendor,
  model: string,
  resolvedContextWindow?: number,
  inputLimit?: number,
): number {
  const window = budgetWindow(vendor, model, resolvedContextWindow, inputLimit);
  return getUsableContext(window.contextWindow, window.inputLimit);
}

export function getModelPreflightThreshold(
  vendor: LLMVendor,
  model: string,
  resolvedContextWindow?: number,
  inputLimit?: number,
): number {
  // Priority: runtime override (UI slider) > env var (AVE_DEV_PREFLIGHT_OVERRIDE) > computed.
  if (_runtimePreflightOverride !== null) return _runtimePreflightOverride;
  const devOverride = readDevPreflightOverride();
  if (devOverride !== null) return devOverride;
  const window = budgetWindow(vendor, model, resolvedContextWindow, inputLimit);
  const windowThreshold = getPreflightThreshold(window.contextWindow, window.inputLimit);
  const tpm = hostTpmDefault(vendor, model);
  if (tpm !== undefined) {
    const tpmThreshold = Math.floor(tpm * 0.8);
    return Math.min(windowThreshold, tpmThreshold);
  }
  return windowThreshold;
}

export type PreflightThresholdSource =
  | "runtime-override" | "dev-env-override" | "tpm-capped" | "input-limit" | "context-window";

/** Report the winning threshold source without duplicating threshold calculations. */
export function getModelPreflightThresholdSource(
  vendor: LLMVendor,
  model: string,
  resolvedContextWindow?: number,
  inputLimit?: number,
): PreflightThresholdSource {
  if (_runtimePreflightOverride !== null) return "runtime-override";
  if (readDevPreflightOverride() !== null) return "dev-env-override";
  const window = budgetWindow(vendor, model, resolvedContextWindow, inputLimit);
  const windowThreshold = getPreflightThreshold(window.contextWindow, window.inputLimit);
  const tpm = hostTpmDefault(vendor, model);
  if (tpm !== undefined && Math.floor(tpm * 0.8) < windowThreshold) return "tpm-capped";
  return windowThreshold < getPreflightThreshold(window.contextWindow) ? "input-limit" : "context-window";
}

let _devOverrideWarnedValue: number | null | undefined = undefined;
let _runtimePreflightOverride: number | null = null;

function readDevPreflightOverride(): number | null {
  if (process.env.NODE_ENV === "production") return null;
  const raw = process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return null;

  if (_devOverrideWarnedValue !== n) {
    // eslint-disable-next-line no-console
    console.warn(`[ave] dev preflight override active: AVE_DEV_PREFLIGHT_OVERRIDE=${n} tokens (ignored in production NODE_ENV)`);
    _devOverrideWarnedValue = n;
  }
  return n;
}

// Runtime overrides are development-only; null restores environment or computed thresholds.
export function setRuntimePreflightOverride(n: number | null): void {
  if (process.env.NODE_ENV === "production") return;
  if (n === null) {
    _runtimePreflightOverride = null;
    return;
  }
  if (!Number.isFinite(n) || n <= 0) return;
  _runtimePreflightOverride = Math.floor(n);
}

export function getRuntimePreflightOverride(): number | null {
  return _runtimePreflightOverride;
}

// Compaction checkpoints stay in-session; automatic session splitting is unsupported.

// Message estimation stays in engine because wire shapes and stubbing depend on engine types.

/** Estimate provider-wire content, retaining unknown-route signed reasoning conservatively.
 * Display-only thought does not count; live tool images count on every API-key route. */
export function estimateMessageTokensForWire(message: GenericMessage, vendor?: LLMVendor): number {
  if (message.role === "user") return estimateUserMessageTokens(message.content);

  // Count marked results as wire stubs while preserving their raw inspection content in memory.
  let total = estimateTokens(serializeMessageForWireEstimate(message, vendor));

  // Count sibling images only while live, using the serializer stub predicate.
  if (
    message.role === "tool_result" &&
    message.image !== undefined &&
    // Routes send images inline or in a derived user row after the result group.
    message.meta?.compactedAt === undefined &&
    message.meta?.truncated === undefined &&
    message.meta?.serializedStub !== true
  ) {
    total += estimateMultimodalTokenOverhead([
      { type: "image", width: message.image.width, height: message.image.height },
    ]);
  }
  return total;
}

export function estimateMessagesTokens(messages: GenericMessage[], vendor?: LLMVendor): number {
  return messages.reduce((total, message) => total + estimateMessageTokensForWire(message, vendor), 0);
}

function serializeMessageForWireEstimate(message: GenericMessage, vendor?: LLMVendor): string {
  if (message.role === "assistant") {
    return serializeMessageForEstimation({
      ...message,
      thought: undefined,
      thinkingBlocks: message.meta?.replayedThinkingWithheld === true ? [] : selectAssistantWireThinkingBlocks(message.thinkingBlocks, vendor),
    });
  }
  if (message.role !== "tool_result") {
    return serializeMessageForEstimation(message);
  }
  if (message.meta?.serializedStub === true) {
    return serializeMessageForEstimation(message);
  }

  const content = message.meta?.truncated !== undefined
    ? buildToolResultTruncatedStub(message.toolUseId, message.toolName, message.meta.truncated, message.content)
    : message.meta?.compactedAt !== undefined
      ? isToolResultStrippedStub(message.content)
        ? message.content
        : buildToolResultStrippedStub(message.toolUseId, message.toolName, message.content.length)
      : message.content;

  return serializeMessageForEstimation({
    ...message,
    content,
  });
}

/** The turn-boundary clear starts once a request reaches this share of the preflight threshold (0.4 of the usable window). */
const TOOL_RESULT_CLEAR_START = 0.5;
/** Results from this many latest user turns, and the turn just asked, stay as they are. */
export const TOOL_RESULT_CLEAR_KEEP_TURNS = 3;
/** A result smaller than this costs little to keep and is left alone. */
export const TOOL_RESULT_CLEAR_MIN_TOKENS = 400;
/** With the provider cache still warm, the clear waits until the turn-start guard would otherwise compact, which breaks
 * the whole prefix and replaces the history with a summary. */
const TOOL_RESULT_CLEAR_WARM_START = 1;
/** The provider prompt cache lifetime, the one the request's cache breakpoints ask for (see prompt-cache.ts). An idle gap
 * longer than this means the next request re-reads its whole prefix uncached, whatever the clear does. */
export const PROMPT_CACHE_LIFETIME_MS = PROMPT_CACHE_TTL_MS;
/** A batch must free this share of the request, or it is not worth breaking the cached prefix for. */
const TOOL_RESULT_CLEAR_MIN_GAIN = 0.1;
/** After a pass, the request must grow by this share of the preflight threshold before the next one, as compaction re-arms. */
const TOOL_RESULT_CLEAR_REARM = 0.25;

function oldestKeptTurnStart(rows: readonly GenericMessage[]): number {
  let seen = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.role !== "user" || row.meta?.compactBoundary === true || row.meta?.withinTurn === true) continue;
    // The trailing row is the question just asked; the kept turns are the ones before it.
    if (seen++ === TOOL_RESULT_CLEAR_KEEP_TURNS) return i + 1;
  }
  return 0;
}

function clearable(row: GenericMessage): row is Extract<GenericMessage, { role: "tool_result" }> {
  if (row.role !== "tool_result" || row.isError === true || row.image !== undefined) return false;
  const meta = row.meta;
  // Already a stub on the wire (size cap, output capture, an earlier clear or a saved stub).
  if (meta?.compactedAt !== undefined || meta?.truncated !== undefined || meta?.outputArtifact !== undefined
    || meta?.outputArtifactUnavailable === true || meta?.serializedStub === true) return false;
  // Skill instructions are pinned through compaction; a directory-instruction block would be attached again on next touch.
  if (row.toolName === "skill" || isBoundedSkillReadResult(row) || meta?.directoryInstructions !== undefined) return false;
  return estimateMessageTokensForWire(row) >= TOOL_RESULT_CLEAR_MIN_TOKENS;
}

/**
 * Clear older large tool results at a turn start: each becomes the stripped stub that names it and how to read it back
 * (`meta.compactedAt`), while the history keeps its text for read_tool_result_chunk and saving keeps it as an artifact.
 *
 * Every pass breaks the cached prefix at the first row it marks, so it runs in batches, not every turn, and only where the
 * break costs nothing or replaces a bigger one: at the turn start, just before the preflight guard, either after an idle
 * gap longer than the cache lifetime (the next request is uncached anyway, so a clear there is free) once the request
 * reaches {@link TOOL_RESULT_CLEAR_START} of the preflight threshold, or with the cache warm only once it reaches the
 * threshold itself, where the alternative is compaction now. A warm pass that frees C tokens re-writes the R tokens after
 * its first marked row once, about (1.25 - 0.1) x R extra at Anthropic's standard rates (some models read cache cheaper),
 * and saves 0.1 x C per later request, so it would need about 11.5 x R / C requests to pay back on its own; that is why a
 * warm cache waits for the threshold. A pass also needs to free a tenth of the request, and the next one waits until the
 * request grows by a quarter of the threshold. Rows are marked through the metadata-only update, so the history does not
 * treat them as new content.
 */
export function clearAgedToolResults(
  history: ConversationHistory,
  input: { requestTokens: number; preflight: number; armedAbove: number; cacheLapsed: boolean; now?: string },
): { cleared: number; freedTokens: number; armedAbove: number } {
  const idle = { cleared: 0, freedTokens: 0, armedAbove: input.armedAbove };
  const start = input.cacheLapsed ? TOOL_RESULT_CLEAR_START : TOOL_RESULT_CLEAR_WARM_START;
  if (input.preflight <= 0 || input.requestTokens < input.preflight * start) return idle;
  if (input.requestTokens < input.armedAbove) return idle;
  const rows = history.getMessages();
  const end = oldestKeptTurnStart(rows);
  // A read_file result that stands in for an unchanged re-read points at an earlier result; the model must never be
  // pointed at a stub. A result a kept pointer relies on stays; one only older pointers rely on is cleared with them.
  const pointers = new Map<string, number[]>();
  rows.forEach((row, index) => {
    if (row.role !== "tool_result" || row.toolName !== "read_file" || row.meta?.compactedAt !== undefined) return;
    const target = unchangedReadPointerTarget(row.content);
    if (target !== undefined) pointers.set(target, [...(pointers.get(target) ?? []), index]);
  });
  const targets: Array<Extract<GenericMessage, { role: "tool_result" }>> = [];
  rows.slice(0, end).forEach((row) => {
    if (!clearable(row)) return;
    const pointedFrom = pointers.get(row.toolUseId) ?? [];
    if (pointedFrom.some((index) => index >= end)) return;
    targets.push(row);
    for (const index of pointedFrom) {
      const pointer = rows[index];
      if (pointer?.role === "tool_result") targets.push(pointer);
    }
  });
  targets.sort((a, b) => rows.indexOf(a) - rows.indexOf(b));
  const compactedAt = input.now ?? new Date().toISOString();
  const freed = targets.reduce((sum, row) => sum + estimateMessageTokensForWire(row)
    - estimateMessageTokensForWire({ ...row, meta: { ...row.meta, compactedAt } }), 0);
  if (targets.length === 0 || freed < input.requestTokens * TOOL_RESULT_CLEAR_MIN_GAIN) return idle;
  for (const row of targets) history.updateRowMeta(row, { compactedAt });
  const firstTarget = targets[0];
  if (firstTarget) withholdReplayedThinkingAfter(history, firstTarget);
  const after = input.requestTokens - freed;
  return { cleared: targets.length, freedTokens: freed, armedAbove: after + Math.floor(input.preflight * TOOL_RESULT_CLEAR_REARM) };
}

/**
 * After the host rewrites `changed` (a tool-result clear or an image placeholder), stop sending the signed thinking of
 * every assistant row after it. On models with preserved thinking a block is bound to its whole prefix, so a block after
 * a changed row fails the provider's prefix check (a 400, or the reasoning dropped); blocks before the row stay valid.
 * The thinking sent stays one unbroken run, the oldest blocks, which the provider allows, and blocks produced later are
 * bound to the rewritten prefix. A metadata-only mark, so the history does not treat it as new content.
 */
export function withholdReplayedThinkingAfter(history: ConversationHistory, changed: GenericMessage): number {
  const rows = history.getMessages();
  const from = rows.indexOf(changed);
  if (from < 0) throw new Error("withholdReplayedThinkingAfter: the changed row is not held by this history");
  let withheld = 0;
  for (const row of rows.slice(from + 1)) {
    if (row.role !== "assistant" || (row.thinkingBlocks?.length ?? 0) === 0 || row.meta?.replayedThinkingWithheld === true) continue;
    history.updateRowMeta(row, { replayedThinkingWithheld: true });
    withheld += 1;
  }
  return withheld;
}

/** Drop the image of every tool result: the turn boundary rewrite. The row keeps its `imageShown` mark, so the wire sends
 * a text placeholder in the image's place, the same as for a row reloaded from disk, where image bytes are never stored. */
export function dropToolResultImages(messages: GenericMessage[]): { messages: GenericMessage[]; dropped: number } {
  let dropped = 0;
  const out = messages.map((msg) => {
    if (msg.role !== "tool_result" || msg.image === undefined) return msg;
    dropped += 1;
    return dropToolResultImage(msg, { dropImage: true });
  });
  return { messages: dropped > 0 ? out : messages, dropped };
}

const isImagePart = (part: UserContentPart): boolean =>
  part.type === "image" || (part.type === "file" && part.mimeType.startsWith("image/"));

/** The request bound on images: replace the oldest `excess` images still sent with the placeholder, oldest first. A tool
 * result drops its image (the `image-placeholder` rewrite); a user row records how many of its leading images are
 * withheld, so its own parts are never rewritten. */
export function withholdOldestImages(
  messages: GenericMessage[],
  excess: number,
): { messages: GenericMessage[]; withheld: number } {
  let withheld = 0;
  const out = messages.map((msg) => {
    if (withheld >= excess) return msg;
    if (msg.role === "tool_result" && msg.image !== undefined) {
      withheld += 1;
      return dropToolResultImage(msg, { dropImage: true });
    }
    if (msg.role !== "user" || !Array.isArray(msg.content)) return msg;
    const images = msg.content.filter(isImagePart).length;
    const already = msg.meta?.withheldImages ?? 0;
    const more = Math.min(images - already, excess - withheld);
    if (more <= 0) return msg;
    withheld += more;
    return { ...msg, meta: { ...(msg.meta ?? {}), withheldImages: already + more } };
  });
  return { messages: withheld > 0 ? out : messages, withheld };
}

/** Apply the request image bound to a live history. A user row records its withheld count in place, as a metadata-only
 * patch, so it keeps its identity and with it any user quotation evidence; only tool results are rewritten, through the
 * declared `image-placeholder` restore. Returns how many images are withheld. */
export function applyRequestImageBound(history: ConversationHistory, excess: number): number {
  const rows = history.getMessages();
  const { messages, withheld } = withholdOldestImages(rows, excess);
  const next = messages.map((row, index) => {
    const held = rows[index];
    if (row === held || held?.role !== "user") return row;
    history.updateRowMeta(held, { withheldImages: row.meta?.withheldImages });
    return held;
  });
  if (next.some((row, index) => row !== rows[index])) {
    history.clear();
    history.restore(next, "image-placeholder");
  }
  return withheld;
}

/** Project withheld user images: the first `withheldImages` image parts of a user row go out as the placeholder.
 * Idempotent: projected rows carry no count. */
export function projectWithheldImages(rows: readonly GenericMessage[]): GenericMessage[] {
  if (!rows.some((row) => (row.meta?.withheldImages ?? 0) > 0)) return [...rows];
  return rows.map((row) => {
    const limit = row.meta?.withheldImages ?? 0;
    if (row.role !== "user" || limit <= 0 || !Array.isArray(row.content)) return row;
    let seen = 0;
    const content = row.content.map((part): UserContentPart =>
      isImagePart(part) && seen++ < limit ? { type: "text", text: PREVIOUS_IMAGE_PLACEHOLDER } : part);
    // The projected row no longer carries the count, so projecting it again changes nothing.
    const { withheldImages: _withheld, ...meta } = row.meta ?? {};
    return { ...row, content, meta };
  });
}

/** Images a request carries: tool-result images and image parts of user messages. */
export function countRequestImages(messages: readonly GenericMessage[]): number {
  let count = 0;
  for (const msg of messages) {
    if (msg.role === "tool_result" && msg.image !== undefined) count += 1;
    else if (msg.role === "user" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (isImagePart(part)) count += 1;
      }
    }
  }
  return count;
}

/** Match context-limit messages and Error codes; HTTP status and error.type are not inspected. */
export function isContextLengthError(err: unknown): boolean {
  let rawMsg: string;
  if (err instanceof Error) {
    rawMsg = err.message;
  } else if (typeof err === "string") {
    rawMsg = err;
  } else if (err !== null && typeof err === "object") {
    const asObj = err as Record<string, unknown>;
    rawMsg = typeof asObj["message"] === "string"
      ? asObj["message"]
      : typeof asObj["error"] === "string"
        ? asObj["error"]
        : "";
  } else {
    return false;
  }

  const msg = rawMsg.toLowerCase();
  if (err instanceof Error) {
    const code = (err as { code?: string }).code;
    if (code === "context_length_exceeded") return true;
  }

  if (msg.includes("prompt is too long")) return true;

  if (msg.includes("maximum context length")) return true;

  if ((msg.includes("exceeds the maximum") && msg.includes("token")) ||
      msg.includes("input token count") ||
      msg.includes("context window")) return true;

  return false;
}
