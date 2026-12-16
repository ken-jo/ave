import { fetchPublicHttpResponse, NetworkGuardError } from "../../core/network-guard.js";
import { screenEgressRequest } from "../../permissions/reviewer/risk-classifier.js";
import { browserOrigin } from "../../shared/browser-tools.js";
import { validateExternalUrl } from "../../shared/external-url.js";
import type { BrowserPageFetchOptions, BrowserPageFetchResult } from "../../tools/browser-tools.js";
import { BrowserActionError } from "./browser-action-guard.js";
import type { BrowserGuest, BrowserTabRecord } from "./browser-tab-registry.js";

export const BROWSER_FETCH_MAX_BODY_BYTES = 256 * 1024;
const BROWSER_FETCH_MAX_REDIRECTS = 5;

const FORBIDDEN_REQUEST_HEADER_NAMES: ReadonlySet<string> = new Set([
  "cookie",
  "cookie2",
  "host",
  "origin",
  "referer",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "authorization",
]);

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
    throw new BrowserActionError("method-not-allowed", "browser_fetch only supports read-only GET and HEAD requests");
  }
  const normalized = method.trim().toUpperCase();
  if (normalized !== "GET" && normalized !== "HEAD") {
    throw new BrowserActionError("method-not-allowed", "browser_fetch only supports read-only GET and HEAD requests");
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
    const lower = name.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADER_NAMES.has(lower) || lower.startsWith("proxy-") || lower.startsWith("sec-")) {
      throw new BrowserActionError("forbidden-fetch-header", `header ${name} cannot be supplied to browser_fetch`);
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

async function readBoundedTextBody(response: Response, method: "GET" | "HEAD"): Promise<{ body: string; truncated: boolean }> {
  if (method === "HEAD") {
    await response.body?.cancel().catch(() => {});
    return { body: "", truncated: false };
  }
  if (!response.body) {
    const text = await response.text();
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength <= BROWSER_FETCH_MAX_BODY_BYTES) {
      return { body: text, truncated: false };
    }
    const sliced = new TextDecoder("utf-8", { fatal: false }).decode(encoded.subarray(0, BROWSER_FETCH_MAX_BODY_BYTES));
    return { body: sliced, truncated: true };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (totalBytes + value.byteLength > BROWSER_FETCH_MAX_BODY_BYTES) {
        const remaining = BROWSER_FETCH_MAX_BODY_BYTES - totalBytes;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        totalBytes = BROWSER_FETCH_MAX_BODY_BYTES;
        truncated = true;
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
  return {
    body: new TextDecoder("utf-8", { fatal: false }).decode(combined),
    truncated,
  };
}

/**
 * Executes a read-only same-origin GET/HEAD request using the tab's session fetch stack.
 * Pins every redirect hop to the approved origin, runs SSRF/egress screens, and strips credential headers.
 */
export async function executeBrowserPageFetch<G extends BrowserGuest>(
  tab: Pick<BrowserTabRecord<G>, "guest" | "targetKind" | "openerTabId">,
  options: BrowserPageFetchOptions,
  signal?: AbortSignal,
): Promise<BrowserPageFetchResult> {
  if (tab.targetKind === "popup" || tab.openerTabId !== null) {
    throw new BrowserActionError("popup-disallowed", "browser_fetch is not allowed in popup tabs with an opener");
  }
  const method = normalizeFetchMethod(options.method);
  const headers = sanitizeRequestHeaders(options.headers);
  const approvedOrigin = browserOrigin(options.approvedOrigin);
  if (!approvedOrigin) {
    throw new BrowserActionError("cross-origin-fetch", "browser_fetch requires an approved HTTP(S) origin");
  }
  const checked = validateExternalUrl(options.url);
  const initialOrigin = checked.ok ? browserOrigin(checked.url) : null;
  if (!checked.ok || initialOrigin === null) {
    throw new BrowserActionError("invalid-fetch-url", "browser_fetch only allows http:// and https:// URLs without embedded credentials");
  }
  if (initialOrigin !== approvedOrigin) {
    throw new BrowserActionError("cross-origin-fetch", `browser_fetch URL must stay on the approved origin (${approvedOrigin})`);
  }
  const guest = tab.guest;
  const session = guest?.session;
  if (!guest || guest.isDestroyed() || typeof session?.fetch !== "function") {
    throw new BrowserActionError("browser-fetch-unavailable", "browser session fetch is unavailable for this tab");
  }

  let response: Response;
  try {
    response = await fetchPublicHttpResponse(checked.url, {
      method,
      ...(headers ? { headers } : {}),
      credentials: "include",
      allowPrivateNetworks: false,
      allowLoopback: false,
      allowCarrierGradeNat: false,
      maxRedirects: BROWSER_FETCH_MAX_REDIRECTS,
      timeoutMs: options.timeoutMs,
      ...(signal ? { signal } : {}),
      fetchImpl: (url, init) => session.fetch(typeof url === "string" ? url : url instanceof URL ? url.href : url.url, init),
      authorizeTarget: async (hopUrl, hopSignal) => {
        hopSignal?.throwIfAborted();
        const hopHref = hopUrl.toString();
        const hopValidated = validateExternalUrl(hopHref);
        const hopOrigin = hopValidated.ok ? browserOrigin(hopValidated.url) : null;
        if (!hopValidated.ok || hopOrigin !== approvedOrigin) {
          throw new BrowserActionError(
            "cross-origin-redirect",
            `browser_fetch refused cross-origin redirect to ${hopOrigin ?? hopHref}`,
          );
        }
        const egress = screenEgressRequest({ url: hopHref, allowPrivateNetwork: false });
        if (egress.outcome === "screened") {
          throw new BrowserActionError("egress-screened", `browser_fetch blocked by egress screen (${egress.signal})`);
        }
        await options.authorizeHop?.(hopUrl, hopSignal);
      },
    });
  } catch (err) {
    if (err instanceof BrowserActionError) throw err;
    if (err instanceof NetworkGuardError) {
      throw new BrowserActionError("network-guard", err.message);
    }
    throw new BrowserActionError("fetch-failed", err instanceof Error ? err.message : String(err));
  }

  const finalHref = response.url || checked.url;
  const { body, truncated } = await readBoundedTextBody(response, method);
  return {
    url: checked.url,
    finalUrl: finalHref,
    status: response.status,
    statusText: response.statusText,
    headers: stripCredentialResponseHeaders(response.headers),
    body,
    truncated,
  };
}
