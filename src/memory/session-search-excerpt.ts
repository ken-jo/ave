/** Keep only the visible UTF-16 code units, including a surrogate split at a boundary. */
export function sessionSearchExcerpt(text: string, offset: number, matchLength: number, radius: number): string {
  const start = Math.max(0, offset - radius);
  const end = offset < 0 ? radius * 2 : offset + matchLength + radius;
  if (!start && end >= text.length) return text;
  // A string slice can keep the entire transcript alive for as long as the hit is displayed.
  const excerpt = Buffer.from(text.slice(start, end), "utf16le").toString("utf16le");
  if (offset < 0) return excerpt;
  return `${start ? "…" : ""}${excerpt}${end < text.length ? "…" : ""}`;
}
