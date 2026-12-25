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
 * A host-resolved Windows drive path spelled one way (capital drive letter, backslashes), for display only. Hosts hand
 * out both spellings; the path a decision is made on is never rewritten. POSIX and UNC paths never match.
 */
export function displayHostPath(path: string): string {
  return /^[a-z]:[\\/]/iu.test(path) ? path.charAt(0).toUpperCase() + path.slice(1).replaceAll("/", "\\") : path;
}

/** A long path cut in the middle, keeping its start (the volume or share) and its end (the folder's own name):
 * `/Users/example/…/team/market`. The full path belongs in the tooltip beside it. */
export function middleTruncate(text: string, max: number = 48): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const tail = Math.ceil((max - 1) * 0.6);
  const head = max - 1 - tail;
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`;
}

/** Queries longer than this are shortened to host and path in a summary line; the full address stays in the details. */
const SHORT_URL_QUERY_LIMIT = 40;

// Only RFC 3986 unreserved ASCII is unescaped, so a decoded `%26` or `%3D` cannot read as a new query field; every
// delimiter, `%`, control and space stays escaped.
const URL_UNESCAPABLE_ASCII = /^[A-Za-z0-9\-._~]$/u;
// Never unescaped (base/strings/escape.cc): controls, format and bidi characters, default-ignorables (U+034F, U+3164,
// U+FE0F, U+180B …), whitespace, unassigned, private-use and surrogates, the lock emoji U+1F50F–1F513 that can fake a
// secure indicator, slashes that read as a path separator (U+0338 overlays one), blanks that render as nothing
// (U+2800, U+1D159) and the ideographic full stop U+3002 that reads as a dot.
const URL_NEVER_UNESCAPED = /[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\p{White_Space}\u{1F50F}-\u{1F513}\u{1D159}\u2044\u2215\u2571\u2800\u29F8\u3002]|\u0338/u;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function unescapableCodePoint(character: string): boolean {
  if (character.length === 1 && character.charCodeAt(0) < 0x80) return URL_UNESCAPABLE_ASCII.test(character);
  if (URL_NEVER_UNESCAPED.test(character)) return false;
  // A compatibility form of ASCII punctuation (U+FF0F fullwidth solidus, U+FF20 fullwidth at …) reads as a delimiter.
  return !/[^\P{ASCII}A-Za-z0-9]/u.test(character.normalize("NFKC"));
}

function utf8SequenceLength(lead: number): number {
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

/** Decode one run of `%XX` escapes one UTF-8 sequence at a time, keeping any sequence that is invalid or not allowed. */
function unescapeRun(run: string): string {
  const escapes = run.match(/%[0-9A-Fa-f]{2}/gu) ?? [];
  const bytes = escapes.map((sequence) => Number.parseInt(sequence.slice(1), 16));
  let out = "";
  for (let index = 0; index < bytes.length;) {
    const lead = bytes[index] ?? 0;
    const length = lead < 0x80 ? 1 : utf8SequenceLength(lead);
    let character: string | undefined;
    if (length > 0 && index + length <= bytes.length) {
      try { character = UTF8_DECODER.decode(new Uint8Array(bytes.slice(index, index + length))); } catch { character = undefined; }
    }
    if (character !== undefined && unescapableCodePoint(character)) {
      out += character;
      index += length;
    } else {
      out += escapes[index];
      index += 1;
    }
  }
  return out;
}

function unescapeUrlPart(part: string): string {
  return part.replace(/(?:%[0-9A-Fa-f]{2})+/gu, unescapeRun);
}

interface DisplayUrlParts { readonly protocol: string; readonly origin: string; readonly host: string; readonly path: string; readonly tail: string; readonly search: boolean }

function displayUrlParts(raw: string): DisplayUrlParts | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  // The serialized URL already percent-encodes every non-ASCII and hidden character, so only escapes are ever decoded.
  const authority = url.href.slice(url.protocol.length).startsWith("//");
  return {
    protocol: url.protocol,
    origin: `${url.protocol}${authority ? "//" : ""}`,
    host: url.host,
    path: unescapeUrlPart(url.pathname),
    tail: `${unescapeUrlPart(url.search)}${unescapeUrlPart(url.hash)}`,
    search: url.search !== "",
  };
}

/**
 * A web address for display. Approval cards use it (the details' full address, and the summary line through
 * displayUrlSummary); the address bar is to adopt it in place of its own formatter later. It follows
 * Chromium's url_formatter: the host is exactly as the URL parser spells it (an internationalized host stays in
 * punycode), user info is left out so `google.com／secure@evil.example` cannot show another host first, and only the
 * path, query and fragment are decoded, never into a character that hides, reorders, reads as a delimiter or fakes a
 * lock. The full query and fragment are kept. A value the parser rejects is shown as given, hidden characters spelled out.
 */
export function displayUrl(raw: string): string {
  const parts = displayUrlParts(raw);
  if (parts === null) return revealHiddenCharacters(raw, { lineBreaks: true });
  return `${parts.origin}${parts.host}${parts.path}${parts.tail}`;
}

/**
 * The summary-line form of displayUrl. Only a web address is shortened: a long query or fragment is dropped, and marked,
 * leaving host and path. The scheme is left out only for https, so a `javascript:`, `file:` or plain `http:` address
 * always shows what it is.
 */
export function displayUrlSummary(raw: string): string {
  const parts = displayUrlParts(raw);
  if (parts === null || (parts.protocol !== "https:" && parts.protocol !== "http:") || parts.tail.length <= SHORT_URL_QUERY_LIMIT) {
    return displayUrl(raw);
  }
  return `${parts.protocol === "http:" ? parts.origin : ""}${parts.host}${parts.path}${parts.search ? "?…" : "#…"}`;
}
