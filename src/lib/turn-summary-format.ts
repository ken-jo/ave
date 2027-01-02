/** Keep duration and byte rounding shared; callers decide when missing values should hide labels. */

/** How long something took, or has run so far, in the words of `locale`. Whole seconds from one second on, always rounded down, so a
 * running clock and the final time of the same work never disagree. Invalid durations read as zero; callers hide unavailable values. */
export function formatDuration(ms: number, locale: string): string {
  const [h, m, s] = locale.startsWith("ko") ? ["시간", "분", "초"] : ["h", "m", "s"];
  if (!Number.isFinite(ms) || ms <= 0) return `0${s}`;
  if (ms < 100) return `<0.1${s}`;
  if (ms < 1_000) return `${Math.floor(ms / 100) / 10}${s}`;
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) return `${seconds}${s}`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}${m} ${seconds % 60}${s}`;
  return `${Math.floor(minutes / 60)}${h} ${String(minutes % 60).padStart(2, "0")}${m}`;
}

/** Use binary byte units, one decimal above bytes, and zero for invalid counts. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1_048_576) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1_073_741_824) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  return `${(bytes / 1_073_741_824).toFixed(1)} GB`;
}
