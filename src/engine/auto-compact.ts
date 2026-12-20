import type { GenericMessage, LLMVendor, UserContentPart } from "./llm/types.js";
import { serializeMessageForEstimation } from "./llm/types.js";
import { selectAssistantWireThinkingBlocks } from "./llm/assistant-wire-content.js";
import { hostTpmDefault } from "../shared/model-host-policy.js";
import {
  getUsableContext,
  getPreflightThreshold,
  resolveModelContextWindow,
} from "../shared/context-budget.js";
import { buildToolResultStrippedStub, buildToolResultTruncatedStub } from "../shared/tool-result-stub.js";
import {
  estimateMultimodalTokenOverhead,
  estimateUserMessageTokens,
  type ImageTokenRoute,
} from "../shared/multimodal-token-estimate.js";
import { estimateTokens } from "../shared/token-estimate.js";
import { dropToolResultImage, type ConversationHistory } from "./conversation-history.js";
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

/** The route an estimate counts for: its vendor (which reasoning replays) and its image tokenizer
 * (`resolveImageTokenRoute`). A caller that knows no route counts both conservatively. */
export interface WireEstimateRoute {
  readonly vendor?: LLMVendor;
  readonly imageRoute: ImageTokenRoute;
}

const UNKNOWN_WIRE_ROUTE: WireEstimateRoute = { imageRoute: { kind: "conservative" } };

/** Estimate provider-wire content, retaining unknown-route signed reasoning conservatively.
 * Display-only thought does not count; live tool images count on every API-key route. */
export function estimateMessageTokensForWire(message: GenericMessage, route: WireEstimateRoute = UNKNOWN_WIRE_ROUTE): number {
  const { vendor, imageRoute } = route;
  if (message.role === "user") return estimateUserMessageTokens(message.content, imageRoute);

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
    ], imageRoute);
  }
  return total;
}

export function estimateMessagesTokens(messages: GenericMessage[], route?: WireEstimateRoute): number {
  return messages.reduce((total, message) => total + estimateMessageTokensForWire(message, route), 0);
}

function serializeMessageForWireEstimate(message: GenericMessage, vendor?: LLMVendor): string {
  if (message.role === "assistant") {
    return serializeMessageForEstimation({
      ...message,
      thought: undefined,
      thinkingBlocks: selectAssistantWireThinkingBlocks(message.thinkingBlocks, vendor),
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
      ? buildToolResultStrippedStub(message.toolName, message.content.length)
      : message.content;

  return serializeMessageForEstimation({
    ...message,
    content,
  });
}

// Sessions saved before tool results stopped being stubbed in-turn can still hold compactedAt rows; the wire and the
// estimate keep serializing them as stubs. Nothing marks new rows.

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
