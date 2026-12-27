import { vi } from "vitest";
import type { ProviderFetch } from "../../engine/llm/marketplace-provider-fetch.js";

/** Throw on unexpected explicit-transport requests instead of reaching the host network. */
export const unusedNetworkFetch: typeof fetch = () => {
  throw new Error("this suite must not issue a network request");
};

export const unusedProviderFetch: ProviderFetch = () => unusedNetworkFetch;

/** For suites that stub the global fetch as the wire. */
export const stubbedGlobalProviderFetch: ProviderFetch = () => (input, init) => globalThis.fetch(input, init);

/** Tripwire ambient fetch so explicit-transport tests catch accidental global network access. */
export function forbidAmbientFetch(): void {
  vi.stubGlobal("fetch", () => {
    throw new Error("this code must take its transport as an argument, not the ambient fetch");
  });
}
