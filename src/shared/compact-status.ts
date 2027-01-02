



/** Transient owner UI only. Never a history row or a model input. */
export interface ResumeProgress {
  stage: "reconnecting" | "reconnected" | "reading" | "planning" | "summarizing" | "merging" | "archiving" | "ready";
  current?: number;
  total?: number;
}

export interface CompactSummaryCounts {
  summarized: number;
  dropped: number;
}

export enum CompressionStatus {
  SUMMARIZED = "summarized",
  CONTENT_TRUNCATED = "content_truncated",
  NOOP = "noop",
  REDUCED_INSUFFICIENT_FORCED = "reduced_insufficient_forced",
}




export const TRUNCATION_THRESHOLD_TOKENS = 30_000;




export const TRUNCATION_PRESERVED_LINES = 30;
