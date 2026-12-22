import { NOTIFICATION_BODY_MAX_CHARS } from "./notification-types.js";
import { stripMarkdown } from "./strip-markdown.js";

export function stripControlChars(text: string): string {
  return text.replace(/\p{Cc}/gu, "");
}

// Count only the visible prefix, even for a very long answer.
function cap(text: string, suffix: string): string {
  const clean = stripControlChars(text);
  let count = 0;
  let end = 0;
  for (const point of clean) {
    if (count++ === NOTIFICATION_BODY_MAX_CHARS) return clean.slice(0, end) + suffix;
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

export function notificationBodyPreview(body: string): string {
  return truncateBody(stripMarkdown(body).replace(/\s+/g, " ").trim());
}
