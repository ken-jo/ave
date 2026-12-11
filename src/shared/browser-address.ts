/** What text typed into a browser address row means: an address to open, or words for the configured search engine. */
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

/** Characters a displayed address keeps escaped: Chromium's `ShouldUnescapeCodePoint` (base/strings/escape.cc) refuses
 * these because they are invisible, reorder text, read as spacing, or could pass for the page's security state. Controls
 * and format characters (Cc, Cf, which hold the bidi controls), separators and whitespace (Z), private-use, unassigned and
 * surrogate code points, every default-ignorable code point (U+3164, U+034F, U+FE0F, U+180B, …), and the lock emoji
 * U+1F50F–U+1F513. */
const UNSAFE_DISPLAY_CHARACTER = /[\p{Cc}\p{Cf}\p{Z}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u{1F50F}-\u{1F513}]/u;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** Show runs of percent-escaped UTF-8 that spell visible letters as those letters (`%EC%84%B8` → `세`). ASCII escapes
 * (`%2F`, `%3F`, `%25`, `%20`) stay escaped because decoding them would change what the address names, and so do malformed
 * sequences and the characters above. */
function unescapeForDisplay(part: string): string {
  return part.replace(/(?:%[89A-Fa-f][0-9A-Fa-f])+/g, (run) => {
    const bytes = Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16));
    let text: string;
    try { text = UTF8.decode(bytes); } catch { return run; }
    let shown = "";
    for (const character of text) {
      shown += UNSAFE_DISPLAY_CHARACTER.test(character) ? encodeURIComponent(character) : character;
    }
    return shown;
  });
}

/**
 * The address as a person reads it, for display only; the page's real address is unchanged. Following Chromium's
 * url_formatter, only the path, query and fragment are unescaped, the host is shown exactly as the parser serializes it
 * (punycode stays punycode), and the username and password are left out (`kFormatUrlOmitUsernamePassword`), so text
 * before an `@` can never make the address read as another site. An address the URL parser rejects is shown as given.
 * Every decoded letter is non-ASCII, which the parser escapes again byte for byte, so entering the shown text opens the
 * same page (without the omitted credentials).
 *
 * Must match `displayUrl` in display-safe-text.ts (the approval cards' address display): both follow the same Chromium
 * rules and their tests share the same vectors, until one imports the other.
 */
export function browserAddressForDisplay(url: string): string {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return url; }
  const authority = parsed.host !== "" || url.slice(parsed.protocol.length).startsWith("//") ? `//${parsed.host}` : "";
  return `${parsed.protocol}${authority}${unescapeForDisplay(parsed.pathname)}${unescapeForDisplay(parsed.search)}${unescapeForDisplay(parsed.hash)}`;
}
