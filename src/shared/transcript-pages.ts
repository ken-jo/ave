import { z } from "zod";
import { normalizeSafetyFilterMark, type SafetyFilterMark } from "./safety-filter.js";
import { isValidSessionId } from "./session-id.js";

export const PAGE_BYTES = 524288;
export const PAGE_ENTRIES = 256;
const token = z.string().regex(/^[0-9a-f]{32}$/);
const count = z.int().nonnegative();
const session = z.string().max(128).refine(isValidSessionId);
const id = z.string().min(1).max(1024);
const surface = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("saved") }),
  z.strictObject({ kind: z.literal("live") }),
  z.strictObject({ kind: z.literal("checkpoint"), compactNum: count }),
  z.strictObject({ kind: z.literal("pane"), tabId: id.max(256) }),
  z.strictObject({ kind: z.literal("child"), originSessionId: session, scope: z.enum(["active", "sidebar"]) }),
]);
const binding = { handle: token, version: token };
const request = { ...binding, requestId: token };
const cursor = z.union([
  z.strictObject({ direction: z.literal("latest") }),
  z.strictObject({ direction: z.enum(["before", "after", "around"]), cursor: token }),
]);
const target = z.union([
  z.strictObject({ kind: z.enum(["message", "find"]), messageId: id, occurrence: count.optional() }),
  z.strictObject({ kind: z.enum(["star", "user"]), rank: count }),
  z.strictObject({ kind: z.literal("checkpoint"), compactNum: count }),
]);
export const pageRequests = {
  open: z.strictObject({ sessionId: session, surface, requestId: token }),
  read: z.strictObject({ ...request, range: cursor, speculative: z.boolean().optional() }),
  locate: z.strictObject({ ...request, target }),
  ack: z.strictObject(request),
  cancel: z.union([z.strictObject(request), z.strictObject({ requestId: token })]),
  close: z.strictObject(binding),
};
export type PageRequests = { [K in keyof typeof pageRequests]: z.infer<typeof pageRequests[K]> };
export const MAX_PENDING_EVENTS = 4096;
// These identify group events for reconciliation only. Live text and owner-only
// details continue on the group's stream, including while a snapshot is building.
const pendingEvent = z.strictObject({
  cursor: count, emittedAt: z.number(), kind: z.string().max(48).regex(/^[a-z]+(?:[.-][a-z]+)*$/),
});
const pendingEvents = z.array(pendingEvent).max(MAX_PENDING_EVENTS).optional();
export const pageAck = z.strictObject({ ok: z.literal(true), pendingEvents });
export const pageBinding = z.strictObject({
  ...binding, watermark: count, pendingEvents, state: z.literal("ready"),
}).refine(p => !p.pendingEvents || p.pendingEvents.every(({ cursor }, i, all) => cursor > (i ? all[i - 1].cursor : p.watermark)));
export const pageAddress = z.union([
  z.strictObject({ kind: z.literal("gone") }),
  z.strictObject({ kind: z.literal("address"), cursor: token, ordinal: count, turn: count }),
]);
export const pageChange = z.union([
  z.strictObject({ kind: z.literal("building"), requestId: token, bytes: count, chatGroupId: id }),
  z.strictObject({ kind: z.literal("invalidated"), ...binding, chatGroupId: id }),
]);
export type PageChange = z.infer<typeof pageChange>;
export type PageBinding = z.infer<typeof pageBinding>;
export type PageFailure = { ok: false; error: "disabled" | "invalid-request" | "unauthorized-frame" | "stale" |
  "unavailable" | "resource" | "cursor" | "cancelled" };
type Reply<T> = Promise<T | PageFailure>;
export interface TranscriptPages {
  open(input: PageRequests["open"]): Reply<PageBinding>;
  read(input: PageRequests["read"]): Reply<Uint8Array>;
  locate(input: PageRequests["locate"]): Reply<z.infer<typeof pageAddress>>;
  ack(input: PageRequests["ack"]): Reply<z.infer<typeof pageAck>>;
  cancel(input: PageRequests["cancel"]): Reply<{ ok: true }>;
  close(input: PageRequests["close"]): Reply<{ ok: true }>;
  onChanged(handler: (change: PageChange) => void): () => void;
}

// Only display fields cross this boundary. Tool inputs and opaque host metadata stay in storage.
const review = z.strictObject({
  status: z.enum(["reviewing", "needs_approval", "auto_approved", "failed"]),
  verdictLevel: z.enum(["low", "medium", "high"]).optional(), reason: z.string().optional(),
});
const message = z.strictObject({
  index: count, messageId: id, role: z.enum(["user", "assistant", "tool_result"]), content: z.string(),
  thought: z.string().optional(), createdAt: z.number().optional(), displayText: z.string().optional(),
  toolUseId: id.optional(), toolName: z.string().optional(), isError: z.boolean().optional(),
  toolCalls: z.array(z.strictObject({ id, name: z.string() })).max(PAGE_ENTRIES).optional(),
  toolDisplay: z.strictObject({ durationMs: z.number().optional(), cancelled: z.literal(true).optional(),
    safetyFilter: z.custom<SafetyFilterMark>((value) => normalizeSafetyFilterMark(value) !== undefined).optional() }).optional(),
  permissionReview: review.optional(),
  importedTrigger: z.strictObject({ sessionId: id, source: id, prompt: z.string(), summary: z.string(),
    importedAt: id, toolCallCount: count }).optional(),
  turnSummary: z.strictObject({
    endedByEndTurn: z.literal(true).optional(), turnDurationMs: z.number(), toolCount: count,
    cumulativeToolMs: z.number(), tokensIn: count, freshInputTokens: count, tokensOut: count,
  }).optional(),
  checkpointMeta: z.strictObject({ removedMessages: count, freedTokens: z.number(), compactNum: count.optional(),
    summaryCounts: z.strictObject({ summarized: count, dropped: count }).optional(),
    contextTokensAfter: z.number().optional(), trigger: z.enum(["auto-compact", "manual"]).optional(),
    compactStatus: z.enum(["summarized", "content_truncated", "noop", "reduced_insufficient_forced"]).optional() }).optional(),
  subAgentReport: z.strictObject({ title: z.string().optional() }).optional(),
  hostInput: z.enum(["guidance", "agent-message", "stop-hook-feedback"]).optional(),
  systemNotice: z.enum(["context-error", "stream-error", "interrupted"]).optional(),
  interrupted: z.literal(true).optional(), interruptedBy: z.literal("host-exit").optional(),
  resumesInterruptedTurn: z.literal(true).optional(), steering: z.literal(true).optional(),
  reasoningNudge: z.literal(true).optional(), failedTurn: z.literal(true).optional(),
});
const dependency = z.strictObject({
  toolUseId: id, hasRow: z.boolean(), firstReview: count.optional(), lastReview: count.optional(),
  verdict: review.optional(), revision: count, group: count, order: count,
});
const position = { ordinal: count, turn: count, group: count.optional(), order: count };
export const pageEntry = z.discriminatedUnion("kind", [
  z.strictObject({ ...position, kind: z.literal("message"), message, dependencies: z.array(dependency).max(PAGE_ENTRIES) }),
  z.strictObject({ ...position, kind: z.literal("large-block"), reason: z.enum(["content", "metadata", "dependencies"]),
    dependencies: z.array(dependency).max(PAGE_ENTRIES).optional() }),
]);
export const pageSchedule = z.union([
  z.strictObject({ ordinal: count, recordedAt: z.number(), id, title: z.string(),
    status: z.enum(["done", "failed", "skipped"]) }),
  z.strictObject({ ordinal: count, recordedAt: z.number(), kind: z.literal("large-block") }),
]);
export const pageSchema = z.strictObject({
  ...binding, requestId: token, start: count, end: count, before: token.optional(), after: token.optional(),
  preceding: z.strictObject({ entries: count, stars: count, users: count, answers: count, schedules: count }),
  active: z.boolean(), continuesTurn: z.boolean(), continuesAfter: z.boolean(), previousAnswer: z.boolean(),
  checkpointTime: z.number().optional(), scheduleTime: z.number().optional(),
  entries: z.array(pageEntry).max(PAGE_ENTRIES),
  schedules: z.array(pageSchedule).max(PAGE_ENTRIES),
}).refine(p => p.end === p.start + p.entries.length && p.entries.length + p.schedules.length <= PAGE_ENTRIES
  && p.entries.every((e, i) => e.ordinal === p.start + i && (e.kind !== "message" || e.message.index === e.ordinal))
  && p.schedules.every(s => s.ordinal >= p.start && s.ordinal <= p.end));
export type DisplayPage = z.infer<typeof pageSchema>;
