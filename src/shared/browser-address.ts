/** What text typed into a browser address row means: an address to open, or words for the configured search engine. */
import { revealHiddenCharacters } from "./display-safe-text.js";
import { isNavigableHostname, validateExternalUrl } from "./external-url.js";

/** The search engines address-row text can be sent to. Each template receives the encoded query in place of `%s`. */
export const ADDRESS_SEARCH_ENGINES = {
  google: "https://www.google.com/search?q=%s",
  bing: "https://www.bing.com/search?q=%s",
  duckduckgo: "https://duckduckgo.com/?q=%s",
  naver: "https://search.naver.com/search.naver?query=%s",
} as const;
export type AddressSearchEngine = keyof typeof ADDRESS_SEARCH_ENGINES;
export const ADDRESS_SEARCH_ENGINE_IDS = Object.keys(ADDRESS_SEARCH_ENGINES) as readonly AddressSearchEngine[];
export const DEFAULT_ADDRESS_SEARCH_ENGINE: AddressSearchEngine = "google";

export function isAddressSearchEngine(value: unknown): value is AddressSearchEngine {
  return typeof value === "string" && Object.hasOwn(ADDRESS_SEARCH_ENGINES, value);
}

export type AddressBarTarget =
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "search"; readonly url: string; readonly query: string };

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
/** Schemes that name local or script content. Typed as one word they are an address the browser refuses, not a search. */
const UNOPENABLE_SCHEME = /^(?:javascript|data|file|vbscript|blob|about|view-source):/i;

/** A canonical http(s) URL for an address: a bare host gets `https`. Null when it is not an openable address. */
export function normalizeBrowserNavigationUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const validated = validateExternalUrl(SCHEME.test(trimmed) ? trimmed : `https://${trimmed}`);
  return validated.ok ? validated.url : null;
}

/** The host a scheme-less address names, without its port: the text before the first path, query or fragment mark. */
function bareHost(text: string): string {
  const authority = text.split(/[/?#]/, 1)[0] ?? "";
  if (authority.startsWith("[")) return authority.slice(0, authority.indexOf("]") + 1);
  return authority.replace(/:\d*$/, "");
}

/** Hosts that name this machine or a literal network address: no certificate can cover them, so they default to `http`. */
function isLocalOrLiteralHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "localhost" || lower.endsWith(".localhost") || IPV4.test(lower) || (lower.startsWith("[") && isNavigableHostname(lower));
}

/**
 * Resolve address-row text.
 * - An explicit scheme is an address or an error, never a search.
 * - `localhost`, `*.localhost` and IP literals without a scheme open over `http`.
 * - Text with whitespace, or whose host has no dot, is a search.
 * - One word that starts with a local or script scheme is refused.
 * - Anything else is tried as an `https` address and searched when it is not one.
 */
export function resolveAddressBarInput(value: string, engine: AddressSearchEngine): AddressBarTarget | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (SCHEME.test(trimmed)) {
    const url = normalizeBrowserNavigationUrl(trimmed);
    return url === null ? null : { kind: "url", url };
  }
  const search = (): AddressBarTarget => ({
    kind: "search", query: trimmed, url: ADDRESS_SEARCH_ENGINES[engine].replace("%s", encodeURIComponent(trimmed)),
  });
  if (/\s/.test(trimmed)) return search();
  if (UNOPENABLE_SCHEME.test(trimmed)) return null;
  const host = bareHost(trimmed);
  if (isLocalOrLiteralHost(host)) {
    const validated = validateExternalUrl(`http://${trimmed}`);
    return validated.ok ? { kind: "url", url: validated.url } : search();
  }
  if (!host.includes(".")) return search();
  const url = normalizeBrowserNavigationUrl(trimmed);
  return url === null ? search() : { kind: "url", url };
}

// The address display below must give exactly the text `displayUrl` gives (display-safe-text.ts, the approval cards'
// address): the same rules, copied, with the same test vectors, until one of the two imports the other.

// Only RFC 3986 unreserved ASCII is unescaped, so a decoded `%26` or `%3D` cannot read as a new query field; every
// delimiter, `%`, control and space stays escaped.
const URL_UNESCAPABLE_ASCII = /^[A-Za-z0-9\-._~]$/u;
// Never unescaped (base/strings/escape.cc): controls, format and bidi characters, default-ignorables (U+034F, U+3164,
// U+FE0F, U+180B …), whitespace, unassigned, private-use and surrogates, the lock emoji U+1F50F–1F513 that can fake a
// secure indicator, slashes that read as a path separator, and blanks, overlays and stops that hide or fake a character
// (U+2800 braille blank, U+1D159 null notehead, U+0338 long solidus overlay, U+3002 ideographic full stop).
const URL_NEVER_UNESCAPED = /[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\p{White_Space}\u{1F50F}-\u{1F513}⁄∕╱⧸\u2800\u{1D159}\u0338\u3002]/u;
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

/**
 * The address as a person reads it, for display only; the page's real address is unchanged. It follows Chromium's
 * url_formatter: the host is exactly as the URL parser spells it (an internationalized host stays in punycode), user
 * info is left out so `google.com／secure@evil.example` cannot show another host first, and only the path, query and
 * fragment are decoded, never into a character that hides, reorders, reads as a delimiter or fakes a lock. A value the
 * parser rejects is shown as given, hidden characters spelled out.
 */
export function browserAddressForDisplay(url: string): string {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return revealHiddenCharacters(url, { lineBreaks: true }); }
  // The serialized URL already percent-encodes every non-ASCII and hidden character, so only escapes are ever decoded.
  const authority = parsed.href.slice(parsed.protocol.length).startsWith("//");
  return `${parsed.protocol}${authority ? "//" : ""}${parsed.host}${unescapeUrlPart(parsed.pathname)}${unescapeUrlPart(parsed.search)}${unescapeUrlPart(parsed.hash)}`;
}
