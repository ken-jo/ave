import { assertSettingsRead } from "../../data/settings-read-state.js";
import type { ProviderFetch } from "../../engine/llm/marketplace-provider-fetch.js";
import type { BootContext } from "../context.js";

/** Model requests stop here while the settings cannot be read: route, redaction and proxy would be defaults. */
export function holdUntilSettingsAreRead(providerFetch: ProviderFetch): ProviderFetch {
  return (endpoint) => {
    const send = providerFetch(endpoint);
    const held: ReturnType<ProviderFetch> = async (input, init) => {
      assertSettingsRead();
      return send(input, init);
    };
    const { sendWithHandoff } = send;
    if (sendWithHandoff) held.sendWithHandoff = async (input, init, beforeSend) => {
      assertSettingsRead();
      return sendWithHandoff(input, init, beforeSend);
    };
    return held;
  };
}

export async function setupNetworkFetch(ctx: BootContext): Promise<void> {
  ctx.networkFetch = ctx.host.networkFetch;
  ctx.singleHopNetworkFetch = ctx.host.singleHopNetworkFetch;
  ctx.providerFetch = holdUntilSettingsAreRead(ctx.host.providerFetch);
}
