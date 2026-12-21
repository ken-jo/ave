/*
 * Portions adapted from microsoft/vscode extensions/copilot/src/platform/endpoint/node/messagesApi.ts @ 916c9fa0604499ab53ea75c4794423f10933b9ab, Copyright (c) Microsoft Corporation, MIT License.
 */
// Cache the last tool, one system block, and the two newest conversation messages. Projected schedule runs are history
// like any other row (append-only between compactions), so they are cached the same way.
// Keep the system block whole so bounded lookback can reach earlier cached content.
import type { ModelMessage, SystemModelMessage, tool } from "ai";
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

export function cachedSystemPrompt(systemPrompt: string, ttl?: PromptCacheTtl): SystemModelMessage {
  return { role: "system", content: systemPrompt, providerOptions: breakpoint(earlierLifetime(ttl)) };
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

/**
 * Mark the last cacheable block of the two most recent cacheable messages. With the tool and system breakpoints this is
 * four, the provider's per-request limit. The tail mark extends the cache each round; the older one keeps a hit
 * covering everything up to it when the tail misses. A trailing assistant message is a prefill and is not marked.
 * Adapted from VS Code Copilot's addMessagesApiCacheControl (see the header).
 */
export function withCachedConversationPrefix(conversation: ModelMessage[], ttl?: PromptCacheTtl): ModelMessage[] {
  const out = conversation.slice();
  const isUserSide = (m: ModelMessage) => m.role === "user" || m.role === "tool";
  let end = out.length - 1;
  while (end >= 0 && out[end]!.role === "assistant") end -= 1;
  let marked = 0;
  while (end >= 0 && marked < 2) {
    // Adjacent user and tool messages are one provider message; mark it once.
    let start = end;
    if (isUserSide(out[end]!)) while (start > 0 && isUserSide(out[start - 1]!)) start -= 1;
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
