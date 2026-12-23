import type { SettingsService } from "../data/settings-store.js";
import type { UserContentPart } from "../engine/llm/types.js";
import { createLogger } from "../lib/logger.js";
import { redactForLLM } from "./dlp-filter.js";

const log = createLogger("chat");

/** Redact a turn's input and text attachments as separate DLP spans immediately before provider work. */
export function redactOutgoingContent(
  settingsService: Pick<SettingsService, "get">,
  input: string,
  attachments: UserContentPart[] | undefined,
) {
  const privacy = settingsService.get("privacy");
  if (!privacy?.piiRedactEnabled) return { input, attachments, totalCount: 0, counts: {} };

  let totalCount = 0;
  const counts: Record<string, number> = {};
  const redact = (text: string) => {
    const result = redactForLLM(text);
    totalCount += result.totalCount;
    for (const [kind, count] of Object.entries(result.counts)) counts[kind] = (counts[kind] ?? 0) + count;
    return result.redacted;
  };
  const redactedInput = redact(input);
  const redactedAttachments = attachments?.map(part => part.type === "text" ? { ...part, text: redact(part.text) } : part);

  if (totalCount > 0) {
    log.warn({ counts }, `outgoing turn content redacted — count=${totalCount}`);
  }

  return { input: redactedInput, attachments: redactedAttachments, totalCount, counts };
}
