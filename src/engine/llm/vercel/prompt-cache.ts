/*
 * Portions adapted from microsoft/vscode extensions/copilot/src/platform/endpoint/node/messagesApi.ts @ 916c9fa0604499ab53ea75c4794423f10933b9ab, Copyright (c) Microsoft Corporation, MIT License.
 */
// Cache the last tool, the system block, and the two newest conversation messages. Projected schedule runs are history
// like any other row (append-only between compactions), so they are cached the same way.
// Only project instructions split the system block: the part before them is equal in every folder and gets a mark of its
// own. That mark also covers the tools, which come first in the provider's order, so it takes the tool mark's place.
import type { ModelMessage, SystemModelMessage, tool } from "ai";
import { fixedSystemPromptLength } from "../../../shared/system-prompt-tail.js";
import type { PromptCacheLifetime, PromptCacheTtl, TokenUsage } from "../types.js";

// Each breakpoint asks for a lifetime: unset, Anthropic's ephemeral cache lives 5 minutes, refreshed on each hit; "1h"
// costs 2x base input to write instead of 1.25x and is refreshed the same way. With PromptCacheTtl "1h", every breakpoint
// but the newest message one asks for an hour. The older message breakpoint sits on the assistant message the last
// response added, so the hour-long entry moves forward every round and covers all but the newest tool results or user
// row; only that tail is written at the 5-minute price. 1h entries come before 5m ones, as the provider requires.
const breakpoint = (lifetime: PromptCacheLifetime) => ({
  anthropic: { cacheControl: lifetime === "5m" ? { type: "ephemeral" } : { type: "ephemeral", ttl: lifetime } },
}) as const;
const earlierLifetime = (ttl: PromptCacheTtl | undefined): PromptCacheLifetime => ttl ?? "5m";
const LIFETIME_MS: Record<PromptCacheLifetime, number> = { "5m": 5 * 60 * 1000, "1h": 60 * 60 * 1000 };

/**
 * How long the conversation prefix a request caches stays readable without another hit: the lifetime of its older
 * message breakpoint, which covers everything but the newest user-side message. The host reads it to judge when a cached
 * prefix has lapsed (the turn-start tool-result clear, compaction's cached prefix).
 */
export function promptCacheLifetimeMs(ttl: PromptCacheTtl | undefined): number {
  return LIFETIME_MS[earlierLifetime(ttl)];
}

/**
 * The lifetime a request's cache entries were actually written with: one hour only when the request asked for it and
 * the provider reported a one-hour write. A route that drops the ttl field silently writes five-minute entries, and
 * judging those warm for an hour would reuse a cold prefix.
 */
export function writtenPromptCacheTtl(
  requested: PromptCacheTtl | undefined,
  usage: Pick<TokenUsage, "cacheWrite1hTokens"> | undefined,
): PromptCacheTtl | undefined {
  return requested === "1h" && (usage?.cacheWrite1hTokens ?? 0) > 0 ? "1h" : undefined;
}

type SdkTool = ReturnType<typeof tool>;

/** The fixed part and, when there is one, the project part. */
function systemPromptParts(systemPrompt: string): string[] {
  const fixed = fixedSystemPromptLength(systemPrompt);
  return fixed > 0 && fixed < systemPrompt.length ? [systemPrompt.slice(0, fixed), systemPrompt.slice(fixed)] : [systemPrompt];
}

/** True when the system prompt takes two marks, which leaves none of the provider's four for the tool list. */
export function systemPromptMarksTools(systemPrompt: string): boolean {
  return systemPromptParts(systemPrompt).length > 1;
}

export function cachedSystemPrompt(systemPrompt: string, ttl?: PromptCacheTtl): SystemModelMessage[] {
  return systemPromptParts(systemPrompt).map((content) => ({ role: "system", content, providerOptions: breakpoint(earlierLifetime(ttl)) }));
}

export function withCachedToolList(
  tools: Record<string, SdkTool> | undefined,
  ttl?: PromptCacheTtl,
): Record<string, SdkTool> | undefined {
  if (!tools) return tools;
  const names = Object.keys(tools);
  const last = names[names.length - 1];
  if (last === undefined) return tools;
  const lastTool = tools[last]!;
  return {
    ...tools,
    [last]: {
      ...lastTool,
      providerOptions: { ...(lastTool.providerOptions ?? {}), ...breakpoint(earlierLifetime(ttl)) },
    } as SdkTool,
  };
}

type ContentPart = Exclude<ModelMessage["content"], string>[number];

function isCacheablePart(part: ContentPart): boolean {
  // Thinking blocks cannot carry cache_control.
  return part.type !== "reasoning";
}

/** Mark the last cacheable block of a message, or return undefined when it has none. */
function withLastBlockBreakpoint(message: ModelMessage, lifetime: PromptCacheLifetime): ModelMessage | undefined {
  const mark = breakpoint(lifetime);
  if (typeof message.content === "string") {
    return { ...message, providerOptions: { ...(message.providerOptions ?? {}), ...mark } } as ModelMessage;
  }
  const content = message.content.slice() as ContentPart[];
  for (let j = content.length - 1; j >= 0; j--) {
    const part = content[j]!;
    if (!isCacheablePart(part)) continue;
    const partOptions = (part as { providerOptions?: Record<string, unknown> }).providerOptions;
    content[j] = { ...part, providerOptions: { ...(partOptions ?? {}), ...mark } } as ContentPart;
    return { ...message, content } as ModelMessage;
  }
  return undefined;
}

const isUserSideRole = (role: unknown): boolean => role === "user" || role === "tool";

/**
 * Mark the last cacheable block of the two most recent cacheable messages. With the tool and system breakpoints this is
 * four, the provider's per-request limit. The tail mark extends the cache each round; the older one keeps a hit
 * covering everything up to it when the tail misses. A trailing assistant message is a prefill and is not marked.
 * Adapted from VS Code Copilot's addMessagesApiCacheControl (see the header).
 */
export function withCachedConversationPrefix(conversation: ModelMessage[], ttl?: PromptCacheTtl): ModelMessage[] {
  const out = conversation.slice();
  let end = out.length - 1;
  while (end >= 0 && out[end]!.role === "assistant") end -= 1;
  let marked = 0;
  while (end >= 0 && marked < 2) {
    // Adjacent user and tool messages are one provider message; mark it once.
    let start = end;
    if (isUserSideRole(out[end]!.role)) while (start > 0 && isUserSideRole(out[start - 1]!.role)) start -= 1;
    for (let i = end; i >= start; i--) {
      // The newest mark is read within seconds and moves every round; the older one is what a later turn reads.
      const message = withLastBlockBreakpoint(out[i]!, marked === 0 ? "5m" : earlierLifetime(ttl));
      if (message === undefined) continue;
      out[i] = message;
      marked += 1;
      break;
    }
    end = start - 1;
  }
  return out;
}

type WireMessage = { role?: unknown; content?: unknown };
type WireContent = Array<Record<string, unknown>>;

/** The message with its last text block marked, or undefined when it has no text (a bare tool-call message). */
function withMarkedText(message: WireMessage): WireMessage | undefined {
  const content: WireContent = typeof message.content === "string"
    ? [{ type: "text", text: message.content }]
    : Array.isArray(message.content) ? message.content.slice() as WireContent : [];
  const last = content.findLastIndex((part) => part.type === "text" && typeof part.text === "string" && part.text.length > 0);
  if (last < 0) return undefined;
  content[last] = { ...content[last], cache_control: { type: "ephemeral" } };
  return { ...message, content };
}

/**
 * The models OpenRouter caches only at explicit breakpoints: Claude, by id or `~…-latest` alias, and the ones its
 * documentation lists for Alibaba (https://openrouter.ai/docs/features/prompt-caching).
 */
export const OPENROUTER_MARKED_MODELS =
  /^(?:~?anthropic\/.+|deepseek\/deepseek-v3\.2|qwen\/(?:qwen3-max|qwen-plus|qwen3\.6-plus|qwen3-coder-plus|qwen3-coder-flash))$/u;

/**
 * The same four breakpoints on a Chat Completions body bound for one of those models on OpenRouter, which caches them
 * only where the request carries `cache_control` (https://openrouter.ai/docs/features/prompt-caching). They are set on the
 * finished body because that wire takes the field on text blocks and tool definitions, places the SDK cannot address. An
 * assistant row holding only tool calls has no such block, so the older mark then sits where the previous round's newest
 * one was. The lifetime stays at five minutes: this wire reports no one-hour write, so a one-hour prefix would be paid
 * for at double price and still be judged lapsed after five minutes.
 */
export function withOpenRouterCacheBreakpoints(body: Record<string, unknown>): Record<string, unknown> {
  const systemText = (body.messages as WireMessage[])[0]?.role === "system" ? (body.messages as WireMessage[])[0]?.content : undefined;
  const systemParts = typeof systemText === "string" ? systemPromptParts(systemText) : [];
  const tools = Array.isArray(body.tools) ? body.tools.slice() as Array<Record<string, unknown>> : undefined;
  if (tools && tools.length > 0 && systemParts.length < 2) tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: { type: "ephemeral" } };
  const messages = (body.messages as WireMessage[]).slice();
  const system = messages[0]?.role === "system" ? messages[0] : undefined;
  if (system) messages[0] = systemParts.length > 1
    ? { ...system, content: systemParts.map((text) => ({ type: "text", text, cache_control: { type: "ephemeral" } })) }
    : withMarkedText(system) ?? system;
  const firstRow = system ? 1 : 0;
  const isUserSide = messages.map((message) => isUserSideRole(message.role));
  let marked = 0;
  // From the newest user-side row back to the system row; a trailing assistant row is a prefill and is not marked.
  for (let index = isUserSide.lastIndexOf(true); index >= firstRow && marked < 2; index -= 1) {
    const message = withMarkedText(messages[index] ?? {});
    if (message === undefined) continue;
    messages[index] = message;
    marked += 1;
    // Adjacent user and tool messages are one provider message; mark it once.
    if (isUserSide[index]) while (index > firstRow && isUserSide[index - 1]) index -= 1;
  }
  return { ...body, messages, ...(tools ? { tools } : {}) };
}
