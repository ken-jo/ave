/** The lines of the usage page's "Background" table: what use outside the user's own conversations was for. */
export const BACKGROUND_USAGE_KINDS = [
  "sideChat", "subagent", "memory", "compaction", "suggestedReplies", "permission", "workReport", "plugin", "usageSummary", "other",
] as const;

export type BackgroundUsageKind = (typeof BACKGROUND_USAGE_KINDS)[number];
