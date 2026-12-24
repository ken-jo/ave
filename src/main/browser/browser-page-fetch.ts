import {
  classifyAddress,
  fetchAddressCheckedResponse,
  NetworkGuardError,
  type AddressPolicy,
} from "../../core/network-guard.js";
import { createPinnedFetch, routeFromPac } from "../../marketplace/net/pinned-fetch.js";
import { screenEgressRequest } from "../../permissions/reviewer/risk-classifier.js";
import { browserOrigin, isAllowedBrowserFetchRequestHeader } from "../../shared/browser-tools.js";
import { errorMessage } from "../../shared/error-message.js";
import { validateExternalUrl } from "../../shared/external-url.js";
import type { BrowserPageFetchOptions, BrowserPageFetchResult } from "../../tools/browser-tools.js";
import { BrowserActionError } from "./browser-action-guard.js";
import type { BrowserGuest, BrowserTabRecord } from "./browser-tab-registry.js";

export const BROWSER_FETCH_MAX_BODY_BYTES = 256 * 1024;
const BROWSER_FETCH_MAX_REDIRECTS = 5;

const STRIPPED_CREDENTIAL_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "cookie",
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "www-authenticate",
  "proxy-authenticate",
]);

const HEADER_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function normalizeFetchMethod(method: unknown): "GET" | "HEAD" {
  if (method === undefined) return "GET";
  if (typeof method !== "string") {
    throw new BrowserActionError("method-not-allowed", "browser.fetch() only supports read-only GET and HEAD requests");
  }
  const normalized = method.trim().toUpperCase();
  if (normalized !== "GET" && normalized !== "HEAD") {
    throw new BrowserActionError("method-not-allowed", "browser.fetch() only supports read-only GET and HEAD requests");
  }
  return normalized;
}

function sanitizeRequestHeaders(rawHeaders: Readonly<Record<string, string>> | undefined): Record<string, string> | undefined {
  if (rawHeaders === undefined) return undefined;
  const sanitized: Record<string, string> = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (typeof value !== "string") {
      throw new BrowserActionError("invalid-fetch-headers", `header ${name} must have a string value`);
    }
    if (!HEADER_TOKEN_PATTERN.test(name) || /[\r\n\0]/.test(value)) {
      throw new BrowserActionError("invalid-fetch-headers", `invalid HTTP header ${JSON.stringify(name)}`);
    }
    if (!isAllowedBrowserFetchRequestHeader(name)) {
      throw new BrowserActionError("forbidden-fetch-header", `header ${name} is not allowed on read-only browser.fetch()`);
    }
    sanitized[name] = value;
  }
  return sanitized;
}

function stripCredentialResponseHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (STRIPPED_CREDENTIAL_RESPONSE_HEADERS.has(lower)) return;
    result[lower] = value;
  });
  return result;
}

function formatCookieHeader(rawCookies: ReadonlyArray<{ name: string; value: string }>): { header: string; secrets: string[] } {
  const pairs: string[] = [];
  const secrets: string[] = [];
  for (const cookie of rawCookies) {
    if (!cookie.name || /[\r\n\0;]/.test(cookie.name) || /[\r\n\0]/.test(cookie.value)) continue;
    pairs.push(`${cookie.name}=${cookie.value}`);
    if (cookie.value.length > 0) secrets.push(cookie.value);
  }
  return { header: pairs.join("; "), secrets };
}

function scrubCookieSecrets(message: string, secrets: readonly string[]): string {
  let clean = message;
  for (const secret of secrets) {
    if (secret.length > 0 && clean.includes(secret)) {
      clean = clean.split(secret).join("[redacted]");
    }
  }
  return clean;
}

// Match against the lookahead, but never publish bytes from it, even when
// earlier redactions shorten the body. Merge overlapping secret ranges.
function redactedBody(bytes: Uint8Array, secrets: readonly Buffer[]): { body: string; truncated: boolean } {
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const limit = Math.min(input.length, BROWSER_FETCH_MAX_BODY_BYTES);
  const hidden = new Uint8Array(limit);
  for (const secret of secrets) {
    for (let start = input.indexOf(secret); start !== -1 && start < limit; start = input.indexOf(secret, start + 1)) {
      hidden.fill(1, start, Math.min(limit, start + secret.length));
    }
  }
  const parts: string[] = [];
  for (let start = 0; start < limit;) {
    const redact = hidden[start];
    let end = start + 1;
    while (end < limit && hidden[end] === redact) end++;
    parts.push(redact ? "[redacted]" : input.toString("utf8", start, end));
    start = end;
  }
  const clean = Buffer.from(parts.join(""));
  const truncated = input.length > limit || clean.length > BROWSER_FETCH_MAX_BODY_BYTES;
  const body = new TextDecoder().decode(clean.subarray(0, BROWSER_FETCH_MAX_BODY_BYTES), { stream: truncated });
  return { body, truncated };
}

async function readBoundedTextBody(response: Response, method: "GET" | "HEAD", secrets: readonly string[]): Promise<{ body: string; truncated: boolean }> {
  if (method === "HEAD") {
    await response.body?.cancel().catch(() => {});
    return { body: "", truncated: false };
  }
  const needles = [...new Set(secrets)].filter(Boolean).map(value => Buffer.from(value));
  const readLimit = BROWSER_FETCH_MAX_BODY_BYTES + needles.reduce((max, needle) => Math.max(max, needle.length), 1);
  if (!response.body) return redactedBody(Buffer.from(await response.text()), needles);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (totalBytes + value.byteLength > readLimit) {
        const remaining = readLimit - totalBytes;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        totalBytes = readLimit;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return redactedBody(combined, needles);
}

/** Beyond a proxy the site's address cannot be checked here. The text tells the agent what works instead. */
const PROXIED_ROUTE = "browser.fetch() does not go through a proxy, and this site needs one. Repeating it will not help. "
  + "Open the address in the tab with browser.navigate() and read it with browser.readText() or browser.eval().";

/**
 * Executes a read-only same-origin GET/HEAD request over a connection-pinned public socket.
 * Credentials are read from the host session only for validated same-origin hops, routed only on
 * explicit DIRECT connections, never persisted back to the cookie jar, and never surfaced in outputs or errors.
 */
export async function executeBrowserPageFetch<G extends BrowserGuest>(
  tab: Pick<BrowserTabRecord<G>, "guest" | "targetKind" | "openerTabId">,
  options: BrowserPageFetchOptions,
  signal?: AbortSignal,
): Promise<BrowserPageFetchResult> {
  if (tab.targetKind === "popup" || tab.openerTabId !== null) {
    throw new BrowserActionError("popup-disallowed", "browser.fetch() is not allowed in popup tabs with an opener");
  }
  const method = normalizeFetchMethod(options.method);
  const headers = sanitizeRequestHeaders(options.headers);
  const approvedOrigin = browserOrigin(options.approvedOrigin);
  if (!approvedOrigin) {
    throw new BrowserActionError("cross-origin-fetch", "browser.fetch() requires an approved HTTP(S) origin");
  }
  const checked = validateExternalUrl(options.url);
  const initialOrigin = checked.ok ? browserOrigin(checked.url) : null;
  if (!checked.ok || initialOrigin === null) {
    throw new BrowserActionError("invalid-fetch-url", "browser.fetch() only allows http:// and https:// URLs without embedded credentials");
  }
  if (initialOrigin !== approvedOrigin) {
    throw new BrowserActionError("cross-origin-fetch", `browser.fetch() URL must stay on the approved origin (${approvedOrigin})`);
  }
  const guest = tab.guest;
  const session = guest?.session;
  if (!guest || guest.isDestroyed() || typeof session?.resolveProxy !== "function") {
    throw new BrowserActionError("browser-fetch-unavailable", "browser session proxy and cookie services are unavailable for this tab");
  }

  options.assertAuthorized?.();

  let finalHref = checked.url;
  const seenSecrets: string[] = [];
  const pinnedFetch = createPinnedFetch({
    resolveProxy: async () => "DIRECT",
    ...(options.checkBeforeExchange && { checkBeforeRequest: options.checkBeforeExchange }),
    beforeRequest: () => options.assertAuthorized?.(),
  });
  const addressPolicy: AddressPolicy = (address, hop) =>
    classifyAddress(address) === "public"
      ? "allow"
      : new NetworkGuardError(`blocked non-public address for ${hop.hostname}`, { fatal: true, rank: 4 });

  let response: Response;
  try {
    response = await fetchAddressCheckedResponse(checked.url, {
      method,
      ...(headers ? { headers } : {}),
      maxRedirects: BROWSER_FETCH_MAX_REDIRECTS,
      timeoutMs: options.timeoutMs,
      ...(signal ? { signal } : {}),
      addressPolicy,
      fetchImpl: async (hopRawUrl, requestInit, select) => {
        requestInit.signal?.throwIfAborted();
        options.assertAuthorized?.();
        const hopHref = hopRawUrl;
        const hopValidated = validateExternalUrl(hopHref);
        const hopOrigin = hopValidated.ok ? browserOrigin(hopValidated.url) : null;
        if (!hopValidated.ok || hopOrigin !== approvedOrigin) {
          throw new BrowserActionError(
            "cross-origin-redirect",
            `browser.fetch() refused cross-origin redirect to ${hopOrigin ?? hopHref}`,
          );
        }
        const hopUrl = new URL(hopValidated.url);
        const egress = screenEgressRequest({ url: hopValidated.url, allowPrivateNetwork: false });
        if (egress.outcome === "screened") {
          throw new BrowserActionError("egress-screened", `browser.fetch() blocked by egress screen (${egress.signal})`);
        }
        await options.authorizeHop?.(hopUrl, requestInit.signal ?? undefined);
        options.assertAuthorized?.();

        let pac: string;
        try {
          pac = await session.resolveProxy(hopValidated.url);
        } catch {
          throw new BrowserActionError("proxy-disallowed", "browser.fetch() refused request because proxy resolution failed");
        }
        if (typeof pac !== "string" || pac.trim().length === 0) {
          throw new BrowserActionError("proxy-disallowed", "browser.fetch() refused request with empty proxy configuration");
        }
        let route: ReturnType<typeof routeFromPac>;
        try {
          route = routeFromPac(pac, hopUrl.hostname);
        } catch {
          throw new BrowserActionError("proxy-disallowed", PROXIED_ROUTE);
        }
        if (route.kind !== "DIRECT") {
          throw new BrowserActionError("proxy-disallowed", PROXIED_ROUTE);
        }

        const url = hopValidated.url;
        const jarCookies = await session.cookies.get({ url });
        const { header: cookieHeader, secrets } = formatCookieHeader(jarCookies);
        for (const secret of secrets) seenSecrets.push(secret);

        const outboundHeaders = new Headers(requestInit.headers);
        if (cookieHeader.length > 0) {
          outboundHeaders.set("cookie", cookieHeader);
        }
        options.assertAuthorized?.();
        finalHref = url;
        return await pinnedFetch(url, { ...requestInit, headers: outboundHeaders }, select);
      },
    });
    const { body, truncated } = await readBoundedTextBody(response, method, seenSecrets);
    const scrub = (value: string) => scrubCookieSecrets(value, seenSecrets);
    const responseHeaders = Object.entries(stripCredentialResponseHeaders(response.headers));
    return {
      url: scrub(checked.url),
      finalUrl: scrub(finalHref),
      status: response.status,
      statusText: scrub(response.statusText),
      headers: Object.fromEntries(responseHeaders.map(([key, value]) => [scrub(key), scrub(value)])),
      body,
      truncated,
    };
  } catch (err) {
    if (err instanceof BrowserActionError) {
      throw new BrowserActionError(err.code, scrubCookieSecrets(err.message, seenSecrets), err.effectCommitted);
    }
    if (err instanceof NetworkGuardError) {
      throw new BrowserActionError("network-guard", scrubCookieSecrets(err.message, seenSecrets));
    }
    const rawMessage = errorMessage(err);
    throw new BrowserActionError("fetch-failed", scrubCookieSecrets(rawMessage, seenSecrets));
  }
}
