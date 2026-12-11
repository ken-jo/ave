/** Normalize labels only; original resource identifiers must reach their server byte-for-byte. */

// Spell controls as escapes so source reviews can see them.
// Collapse tabs and line breaks to spaces; deleting them would create new label collisions.
// Use the Unicode default-ignorable property with Unicode mode so unknown and astral invisibles stay covered.
// Variation selectors are removed intentionally; losing emoji color is preferable to invisible identifier collisions.
// Explicit bidi ranges are redundant with the property class, not a replacement for it.
const CONTROL_AND_INVISIBLE_RE = new RegExp(
  "["
  + "\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f" // C0 / C1 controls
  + "\\u202a-\\u202e\\u2066-\\u2069" // bidi embeddings, overrides, isolates
  + "]"
  + "|\\p{Default_Ignorable_Code_Point}",
  "gu",
);

/** Validation rejects the same invisible class that display cleanup removes; never normalize identifiers into new identities. */
export function hasInvisibleOrReorderingChars(value: string): boolean {
  CONTROL_AND_INVISIBLE_RE.lastIndex = 0;
  return CONTROL_AND_INVISIBLE_RE.test(value);
}

// Share C0, DEL, C1, and Unicode line-separator checks across validation boundaries.
// Do not add display-only ignorables to refusal rules; removing emoji presentation differs from dropping a user message.
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

// Prose permits tab, newline, and carriage return; identifiers do not.
const NON_WHITESPACE_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/;

/** Use for single-line identifiers; callers decide whether to reject. */
export function hasControlChars(value: string): boolean {
  return CONTROL_CHAR_RE.test(value);
}

/** Use for prose that legitimately contains tabs or line breaks. */
export function hasNonWhitespaceControlChars(value: string): boolean {
  return NON_WHITESPACE_CONTROL_CHAR_RE.test(value);
}

/** Non-blank prose of at most maxChars with no non-whitespace control characters. */
export function isBoundedSafeText(value: unknown, maxChars: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maxChars
    && value.trim().length > 0
    && !hasNonWhitespaceControlChars(value);
}

/** Return empty for non-string or all-invisible input so callers can show a visible fallback. */
export function displaySafeLabel(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(CONTROL_AND_INVISIBLE_RE, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

// Tabs and line breaks are legal in prose but never belong in a path or identifier shown for approval.
const LINE_BREAK_AND_TAB_RE = /[\t\n\r\u2028\u2029]/;
const LINE_BREAK_AND_TAB_GLOBAL_RE = /[\t\n\r\u2028\u2029]/g;

function codePointEscape(character: string): string {
  const codePoint = character.codePointAt(0) ?? 0;
  return `\u27e8U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}\u27e9`;
}

/** True when a single-line value (path, file name) holds characters that are invisible, reorder the text, or break the line. */
export function hasHiddenCharacters(value: string): boolean {
  return hasInvisibleOrReorderingChars(value) || LINE_BREAK_AND_TAB_RE.test(value);
}

/**
 * Spell invisible, reordering and control characters as visible `\u27e8U+XXXX\u27e9` escapes.
 * Use it wherever a person approves or reviews a value: deleting the characters would show a different
 * identifier than the one that is acted on, and rendering them lets a bidi override reorder the name.
 * `lineBreaks` also escapes tab and line breaks; set it for single-line values such as paths.
 */
export function revealHiddenCharacters(value: string, options: { lineBreaks: boolean }): string {
  const revealed = value.replace(CONTROL_AND_INVISIBLE_RE, codePointEscape);
  return options.lineBreaks ? revealed.replace(LINE_BREAK_AND_TAB_GLOBAL_RE, codePointEscape) : revealed;
}

/**
 * A host-resolved Windows path with its drive letter in capitals, for display only. Windows drive letters are
 * case-insensitive and hosts hand out both spellings; the path a decision is made on is never rewritten.
 * A host-resolved POSIX path starts with "/", so it never matches.
 */
export function displayHostPath(path: string): string {
  return /^[a-z]:[\\/]/.test(path) ? path.charAt(0).toUpperCase() + path.slice(1) : path;
}

/** Queries longer than this are shortened to host and path in a summary line; the full address stays in the details. */
const SHORT_URL_QUERY_LIMIT = 40;

function decodeUrlPart(part: string): string {
  // decodeURI keeps reserved characters (`/ ? # & =` …) encoded, so the decoded text still names the same resource.
  try { return decodeURI(part); } catch { return part; }
}

/**
 * A web address for display only: percent-encoded text decoded, the host left as the URL parser spells it (an internationalized
 * host stays in punycode, so a lookalike cannot pass as another site), and hidden characters spelled out. `short` drops a long
 * query or fragment and marks that it was there. A value that is not an http(s) address without user info is shown as given.
 */
export function displayUrl(raw: string): { readonly full: string; readonly short: string } {
  let url: URL;
  try { url = new URL(raw); } catch { return { full: revealHiddenCharacters(raw, { lineBreaks: true }), short: revealHiddenCharacters(raw, { lineBreaks: true }) }; }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") {
    return { full: revealHiddenCharacters(raw, { lineBreaks: true }), short: revealHiddenCharacters(raw, { lineBreaks: true }) };
  }
  const base = `${url.host}${decodeUrlPart(url.pathname)}`;
  const tail = `${decodeUrlPart(url.search)}${decodeUrlPart(url.hash)}`;
  const full = `${url.protocol}//${base}${tail}`;
  const short = tail.length > SHORT_URL_QUERY_LIMIT ? `${base}${url.search ? "?…" : "#…"}` : full;
  return { full: revealHiddenCharacters(full, { lineBreaks: true }), short: revealHiddenCharacters(short, { lineBreaks: true }) };
}
