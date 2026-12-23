/** The one marketplace network gate configuration: policy re-read per operation, pinned per-hop addresses, the host's proxy route.
 * Marketplace installs and plugin runtime-dependency installs open it the same way, so both pass the same §7.4 rules. */
import { isDevModeUnlocked } from "../../boot/dev-flags.js";
import { createLogger } from "../../lib/logger.js";
import { FilePolicySource } from "../sources/policy.js";
import { enteredProxyRoutes } from "../../main/proxy-door.js";
import { NetworkGate } from "./network-gate.js";
import { createPinnedFetch } from "./pinned-fetch.js";

const log = createLogger("marketplace-network-gate");

type ProxyResolver = (url: string) => Promise<string>;

let hostProxyResolver: ProxyResolver | undefined;

/** Boot records the host's OS proxy route; a host without one (headless) connects directly unless a proxy is entered in Ave. */
export function configureMarketplaceProxyResolver(resolver: ProxyResolver | undefined): void {
  hostProxyResolver = resolver;
}

export async function openMarketplaceNetworkGate(resolveProxy: ProxyResolver | undefined = hostProxyResolver): Promise<{ gate: NetworkGate; policy: FilePolicySource }> {
  // Re-read policy at each operation so changes apply without restart.
  const policy = await FilePolicySource.open();
  if (!policy.load.ok) log.warn({ err: policy.load.error }, "marketplace policy unreadable; only the official source is reachable");
  // Resolve once per download hop and connect only to the checked address.
  const transport = createPinnedFetch({ enteredRoutes: enteredProxyRoutes, resolveProxy: resolveProxy ?? (async () => "DIRECT") });
  // Unpackaged AVE_DEV=1 builds may use a local marketplace without confirmation.
  const gate = new NetworkGate({ policy, allowLoopback: isDevModeUnlocked(), transport });
  return { gate, policy };
}
