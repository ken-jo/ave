/*
 * Portions adapted from microsoft/vscode extensions/copilot/src/platform/endpoint/node/messagesApi.ts @ 916c9fa0604499ab53ea75c4794423f10933b9ab, Copyright (c) Microsoft Corporation, MIT License.
 */
// Cache the last tool, one system block, and the two newest conversation messages. Projected schedule runs are history
// like any other row (append-only between compactions), so they are cached the same way.
// Keep the system block whole so bounded lookback can reach earlier cached content.
import type { ModelMessage, SystemModelMessage, tool } from "ai";

// The cache lifetime every breakpoint below asks for. Unset, Anthropic's ephemeral cache lives 5 minutes, refreshed on
// each hit. The host reads PROMPT_CACHE_TTL_MS to judge when a cached prefix has lapsed (the turn-start tool-result clear,
// compaction's cached prefix), so a breakpoint that asks for a longer TTL must change it here, in one place.
const PROMPT_CACHE_TTL = "5m" as "5m" | "1h";
/** The longest lifetime any breakpoint this module writes asks for. */
export const PROMPT_CACHE_TTL_MS = PROMPT_CACHE_TTL === "1h" ? 60 * 60 * 1000 : 5 * 60 * 1000;
const EPHEMERAL_BREAKPOINT = {
  anthropic: { cacheControl: PROMPT_CACHE_TTL === "5m" ? { type: "ephemeral" } : { type: "ephemeral", ttl: PROMPT_CACHE_TTL } },
} as const;

type SdkTool = ReturnType<typeof tool>;

export function cachedSystemPrompt(systemPrompt: string): SystemModelMessage {
  return { role: "system", content: systemPrompt, providerOptions: EPHEMERAL_BREAKPOINT };
}

export function withCachedToolList(
  tools: Record<string, SdkTool> | undefined,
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
      providerOptions: { ...(lastTool.providerOptions ?? {}), ...EPHEMERAL_BREAKPOINT },
    } as SdkTool,
  };
}

type ContentPart = Exclude<ModelMessage["content"], string>[number];

function isCacheablePart(part: ContentPart): boolean {
  // Thinking blocks cannot carry cache_control.
  return part.type !== "reasoning";
}

/** Mark the last cacheable block of a message, or return undefined when it has none. */
function withLastBlockBreakpoint(message: ModelMessage): ModelMessage | undefined {
  if (typeof message.content === "string") {
    return { ...message, providerOptions: { ...(message.providerOptions ?? {}), ...EPHEMERAL_BREAKPOINT } } as ModelMessage;
  }
  const content = message.content.slice() as ContentPart[];
  for (let j = content.length - 1; j >= 0; j--) {
    const part = content[j]!;
    if (!isCacheablePart(part)) continue;
    const partOptions = (part as { providerOptions?: Record<string, unknown> }).providerOptions;
    content[j] = { ...part, providerOptions: { ...(partOptions ?? {}), ...EPHEMERAL_BREAKPOINT } } as ContentPart;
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
export function withCachedConversationPrefix(conversation: ModelMessage[]): ModelMessage[] {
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
      const message = withLastBlockBreakpoint(out[i]!);
      if (message === undefined) continue;
      out[i] = message;
      marked += 1;
      break;
    }
    end = start - 1;
  }
  return out;
}
