// The proxy a subscription runtime (a child process) is started with. Inherited proxy variables stay blocked; the child gets only the route Ave resolved itself.
import type { AcpSubscriptionProviderId } from "../shared/acp-subscription.js";
import type { EgressRelayRoute } from "../permissions/egress-relay/relay.js";
import { proxyDoorEnvironment } from "./proxy-door.js";
import { errorMessage } from "../shared/error-message.js";
import { createLogger } from "../lib/logger.js";
import { proxyOrigin } from "../permissions/upstream-proxy.js";

export type SubscriptionProxyRuntime = "claude" | "codex" | AcpSubscriptionProviderId;

const log = createLogger("subscription-proxy");

// Model host first; the rest serve sign-in.
const RUNTIME_HOSTS: Readonly<Record<SubscriptionProxyRuntime, readonly string[]>> = {
  claude: ["api.anthropic.com", "claude.ai", "platform.claude.com"],
  codex: ["chatgpt.com", "auth.openai.com", "api.openai.com"],
  "kimi-code": ["api.kimi.com", "auth.kimi.com"],
  "grok-build": ["api.x.ai", "accounts.x.ai"],
};

// The tool bridge listens on this computer.
const LOOPBACK = ["localhost", "127.0.0.1", "::1"];

/** The child cannot be started on the configured proxy. The message names the cause, never a password. */
export class SubscriptionProxyError extends Error {
  readonly code = "subscription-proxy-unusable";

  constructor(message: string) {
    super(message);
    this.name = "SubscriptionProxyError";
  }
}

export type ResolveProxyRoutes = (url: string) => Promise<readonly EgressRelayRoute[]>;

let resolveRoutes: ResolveProxyRoutes | undefined;

export function configureSubscriptionProxy(resolve: ResolveProxyRoutes): void {
  resolveRoutes = resolve;
}

export async function subscriptionProxyEnvironment(
  runtime: SubscriptionProxyRuntime,
  resolve: ResolveProxyRoutes | undefined = resolveRoutes,
): Promise<Record<string, string>> {
  if (!resolve) return {};
  const door = await proxyDoorEnvironment();
  if (door) return door;
  try {
    return await environmentFor(RUNTIME_HOSTS[runtime], resolve);
  } catch (error) {
    // The screen shows one fixed sentence; the log keeps the cause.
    log.warn(`${runtime} not started: ${errorMessage(error)}`);
    throw error;
  }
}

async function environmentFor(hosts: readonly string[], resolve: ResolveProxyRoutes): Promise<Record<string, string>> {
  const direct: string[] = [];
  let proxy: string | undefined;
  for (const host of hosts) {
    let routes: readonly EgressRelayRoute[];
    try {
      routes = await resolve(`https://${host}/`);
    } catch (error) {
      throw new SubscriptionProxyError(errorMessage(error));
    }
    // The variables hold one address, so a child follows the first route of the answer only.
    const route = routes[0];
    if (!route) throw new SubscriptionProxyError("the proxy settings offer no route");
    if (route.kind === "direct") {
      direct.push(host);
      continue;
    }
    if (route.auth) throw new SubscriptionProxyError("the proxy variable has a password, which Ave does not pass to a subscription runtime");
    const address = proxyOrigin({ scheme: route.kind, host: route.host, port: route.port });
    if (proxy !== undefined && proxy !== address) throw new SubscriptionProxyError("the proxy settings use different proxies for the hosts of one subscription");
    proxy = address;
  }
  return proxy === undefined ? {} : { HTTPS_PROXY: proxy, NO_PROXY: [...LOOPBACK, ...direct].join(",") };
}
