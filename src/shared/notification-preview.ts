import { NOTIFICATION_BODY_MAX_CHARS, NOTIFICATION_DETAIL_MAX_CHARS } from "./notification-types.js";
import { stripMarkdown } from "./strip-markdown.js";

export function stripControlChars(text: string): string {
  return text.replace(/\p{Cc}/gu, "");
}

// Count only the visible prefix, even for a very long answer.
function cap(text: string, suffix: string, max = NOTIFICATION_BODY_MAX_CHARS): string {
  const clean = stripControlChars(text);
  let count = 0;
  let end = 0;
  for (const point of clean) {
    if (count++ === max) return clean.slice(0, end) + suffix;
    end += point.length;
  }
  return clean;
}

export function capTitle(title: string): string {
  return cap(title, "");
}

export function truncateBody(body: string): string {
  return cap(body, "…");
}

/** The short line, and the same line for the inbox where the short one lost its end. A long answer is parsed once. */
export function notificationTexts(body: string): { preview: string; detail?: string } {
  const line = stripMarkdown(body).replace(/\s+/g, " ").trim();
  const preview = truncateBody(line);
  return preview === stripControlChars(line) ? { preview } : { preview, detail: cap(line, "…", NOTIFICATION_DETAIL_MAX_CHARS) };
}

export function notificationBodyPreview(body: string): string {
  return notificationTexts(body).preview;
}
