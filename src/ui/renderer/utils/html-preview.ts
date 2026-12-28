import React from "react";
import type { RenderHtmlPayload } from "../types.js";

export const SEARCH_MATCH_CLASS = "ave-search-match bg-emphasis/(--opacity-strong) text-foreground";

export function parseRenderHtmlResult(raw: string | undefined): RenderHtmlPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as { kind?: unknown }).kind === "ave.render_html" &&
      typeof (parsed as { html?: unknown }).html === "string"
    ) {
      return parsed as RenderHtmlPayload;
    }
  } catch {
    return null;
  }
  return null;
}

export function highlightText(
  text: string,
  query?: string,
  opts?: { caseSensitive?: boolean },
): React.ReactNode {
  if (!query || !text) return null;
  const caseSensitive = opts?.caseSensitive ?? false;
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const parts: React.ReactNode[] = [];
  let i = 0;
  while (i < text.length) {
    const found = haystack.indexOf(needle, i);
    if (found < 0) {
      parts.push(text.slice(i));
      break;
    }
    if (found > i) parts.push(text.slice(i, found));
    parts.push(
      React.createElement(
        "mark",
        { key: found, className: SEARCH_MATCH_CLASS },
        text.slice(found, found + query.length),
      ),
    );
    i = found + query.length;
  }
  return React.createElement(React.Fragment, null, ...parts);
}
