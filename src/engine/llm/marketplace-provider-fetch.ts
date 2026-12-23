import { fetchPublicHttpResponse } from "../../core/network-guard.js";
import type { MarketplaceInstalledProviderPreset } from "../../shared/marketplace-package-assets.js";
import {
  hasNoOwnEndpoint,
  isSelfHostedTrustedNetworkVendor,
  type LLMVendor,
} from "../../shared/llm-vendor-defaults.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { declareDeferredSend } from "./model-wire-gate.js";

// Network access axes are closed or narrowed to the configured origin.
export type ModelProviderNetworkAccess = {
  allowPrivateNetworks: false | ((url: URL) => boolean);
  allowLoopback: false | ((url: URL) => boolean);
  allowCarrierGradeNat: false | ((url: URL) => boolean);
};

type GuardedProviderFetchPolicy = {
  origin: string;
  allowInsecureCredentialedHttp: boolean;
};

const guardedProviderFetchPolicies = new WeakMap<Function, GuardedProviderFetchPolicy>();

function sameOriginScopeFor(value: string): false | ((url: URL) => boolean) {
  try {
    const origin = new URL(value).origin;
    return (candidate) => candidate.origin === origin;
  } catch {
    return false;
  }
}

function originFor(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/** Saved endpoints authorize private, loopback, and overlay access only at their exact origin.
 * SDK pivots and redirects must not extend that trust to another host. */
export function configuredModelProviderNetworkAccess(baseUrl: string): ModelProviderNetworkAccess {
  const sameOrigin = sameOriginScopeFor(baseUrl);
  return {
    allowPrivateNetworks: sameOrigin,
    allowLoopback: sameOrigin,
    allowCarrierGradeNat: sameOrigin,
  };
}

/** Loopback-only access for an explicitly keyless marketplace preset. */
export function configuredModelProviderLoopbackAccess(baseUrl: string): ModelProviderNetworkAccess {
  return {
    allowPrivateNetworks: false,
    allowLoopback: sameOriginScopeFor(baseUrl),
    allowCarrierGradeNat: false,
  };
}

function fetchInputUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function requestInitFromFetchInput(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): RequestInit | undefined {
  if (!(typeof Request !== "undefined" && input instanceof Request)) {
    return init;
  }
  const requestInit: RequestInit = {
    method: input.method,
    headers: input.headers,
    signal: input.signal,
    ...init,
  };
  if (input.body && init?.body === undefined) {
    Object.assign(requestInit, {
      body: input.body,
      duplex: "half",
    });
  }
  return requestInit;
}

export function createGuardedModelProviderFetch(
  baseUrl: string,
  fetchImpl: typeof fetch,
): typeof fetch {
  return createOriginLockedProviderFetch(
    baseUrl,
    configuredModelProviderNetworkAccess(baseUrl),
    true,
    fetchImpl,
  );
}

function createOriginLockedProviderFetch(
  baseUrl: string,
  networkAccess: ModelProviderNetworkAccess,
  allowInsecureCredentialedHttp: boolean,
  fetchImpl: typeof fetch,
): typeof fetch {
  const configuredOrigin = originFor(baseUrl);

  const guardedFetch: typeof fetch = (input, init) => {
    const requestUrl = fetchInputUrl(input);
    let requestOrigin: string | null;
    try {
      requestOrigin = new URL(requestUrl).origin;
    } catch {
      requestOrigin = null;
    }
    if (!configuredOrigin || requestOrigin !== configuredOrigin) {
      return Promise.reject(
        new Error("Configured model provider requests must target the configured origin."),
      );
    }
    return fetchPublicHttpResponse(requestUrl, {
      ...requestInitFromFetchInput(input, init),
      ...networkAccess,
      fetchImpl,
      maxRedirects: 0,
      // Not the web-fetch tool budget: a model answers on its own clock.
      timeoutMs: TOOL_TIMEOUT_POLICY.modelStreamIdleCeilingMs,
    });
  };
  if (configuredOrigin) {
    guardedProviderFetchPolicies.set(guardedFetch, {
      origin: configuredOrigin,
      allowInsecureCredentialedHttp,
    });
  }
  // Address validation awaits before the send, so a model transport's retirement check belongs around the inner send.
  declareDeferredSend(guardedFetch, (wrapSend) =>
    createOriginLockedProviderFetch(baseUrl, networkAccess, allowInsecureCredentialedHttp, wrapSend(fetchImpl)));
  return guardedFetch;
}

/** Only trusted factory-created fetches for the exact origin authorize credentialed HTTP. */
export function isGuardedInsecureCredentialedModelProviderFetch(
  baseUrl: string | undefined,
  fetchImpl: typeof fetch | undefined,
): boolean {
  if (!baseUrl || !fetchImpl) return false;
  const policy = guardedProviderFetchPolicies.get(fetchImpl);
  return policy?.allowInsecureCredentialedHttp === true && policy.origin === originFor(baseUrl);
}

// Presets allow only explicit keyless loopback access; all requests stay origin-locked.
export function createGuardedMarketplaceProviderFetch(
  baseUrl: string,
  preset: MarketplaceInstalledProviderPreset,
  fetchImpl: typeof fetch,
): typeof fetch {
  return createOriginLockedProviderFetch(
    baseUrl,
    preset.requiresApiKey === false
      ? configuredModelProviderLoopbackAccess(baseUrl)
      : { allowPrivateNetworks: false, allowLoopback: false, allowCarrierGradeNat: false },
    false,
    fetchImpl,
  );
}

/** Who set the address a request goes to: the vendor's own service, or a server the person or an installed preset configured. */
export type ProviderEndpoint = "vendor" | "configured";

/** The host transport every model provider call goes through. */
export type ProviderFetch = (endpoint: ProviderEndpoint) => typeof fetch & {
  /** Sends one hop without following redirects; `beforeSend` runs after the connection is made and before the headers. */
  sendWithHandoff?(input: string, init: RequestInit, beforeSend: () => void): Promise<Response>;
};

/** Every provider gets the same host transport; presets and saved self-hosted servers add their origin lock around it. */
export function selectProviderRuntimeFetch(args: {
  vendor: LLMVendor;
  baseUrl: string | undefined;
  providerMetadata: MarketplaceInstalledProviderPreset | undefined;
  providerFetch: ProviderFetch;
}): typeof fetch {
  const { vendor, baseUrl, providerMetadata, providerFetch } = args;
  if (!baseUrl?.trim()) return providerFetch("vendor");
  if (providerMetadata) return createGuardedMarketplaceProviderFetch(baseUrl, providerMetadata, providerFetch("configured"));
  if (isSelfHostedTrustedNetworkVendor(vendor)) return createGuardedModelProviderFetch(baseUrl, providerFetch("configured"));
  return providerFetch(hasNoOwnEndpoint(vendor) ? "configured" : "vendor");
}
