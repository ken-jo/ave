// The one network route of every model provider call. Each connection follows the proxy configured on this computer; a proxy that fails is never bypassed.
import https from "node:https";
import tls from "node:tls";
import { Agent, Dispatcher, ProxyAgent, fetch as undiciFetch } from "undici";
import type { ProviderEndpoint, ProviderFetch } from "../engine/llm/marketplace-provider-fetch.js";
import { canonicalRelayHost } from "../permissions/egress-relay/destination.js";
import type { EgressRelayRoute } from "../permissions/egress-relay/relay.js";
import { basicAuthorization, createUpstreamProxyRouter, markProxyCredentialsRejected, parseStoredProxyCredentials, proxyOrigin, withoutAllProxy, type UpstreamProxyRouter, type UpstreamProxySettingsSource } from "../permissions/upstream-proxy.js";
import { DEFAULT_UPSTREAM_PROXY, UPSTREAM_PROXY_CREDENTIALS_SECRET } from "../shared/upstream-proxy.js";
import { sendWithDispatcherHandoff } from "./dispatcher-handoff.js";
import type { HostFetchTransport } from "./host-fetch-guard.js";

// Connection failures that happen before any request byte is written.
const UNREACHABLE_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT",
]);

export interface ProviderTransportOptions {
  proxySetting?: () => UpstreamProxySettingsSource | undefined;
  // The OS and PAC answer for a URL; absent on a host without one, where only the proxy variables apply.
  resolveProxy?: (url: string) => Promise<string>;
  // Certificates the OS trusts, added only for an endpoint the person or an installed preset configured.
  configuredEndpointCa?: () => readonly string[];
  env?: () => NodeJS.ProcessEnv;
}

export interface ProviderTransport {
  providerFetch: ProviderFetch;
  // The routes a request to `url` would take now; rejects when the configured proxy cannot be used.
  resolveProviderRoutes(url: string): Promise<readonly EgressRelayRoute[]>;
  // The proxy setting changed: the next connection reads it again.
  invalidateRoutes(): void;
  close(): Promise<void>;
}

type Handler = Dispatcher.DispatchHandler;
type ResponseController = Parameters<NonNullable<Handler["onRequestStart"]>>[0];

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** `carried`: the refused request had the user name and password. */
export function proxyPasswordError(endpoint: string, carried: boolean): Error {
  return Object.assign(new Error(carried
    ? `the configured proxy ${endpoint} did not accept the user name or password`
    : `the configured proxy ${endpoint} asks for a password that Ave does not have`), { code: "AVE_PROXY_AUTH" });
}

// Names the proxy, never its credentials. Errors that are not the proxy's (a certificate, an abort) are returned unchanged.
function proxyFailure(error: Error, route: Exclude<EgressRelayRoute, { kind: "direct" }>): Error {
  const endpoint = proxyOrigin({ scheme: route.kind, host: route.host, port: route.port });
  const status = /^Proxy response \((\d{3})\)/u.exec(error.message)?.[1];
  // A tunnel reports the status, a plain request the reason.
  if (status === "407" || error.message === "Proxy Authentication Required (407)") {
    if (route.auth) markProxyCredentialsRejected(route.host, route.port, basicAuthorization(route.auth));
    return proxyPasswordError(endpoint, route.auth !== undefined);
  }
  if (status !== undefined) return Object.assign(new Error(`the configured proxy ${endpoint} refused the connection (${status})`), { code: "AVE_PROXY_REFUSED" });
  const code = errorCode(error);
  if (code === undefined || !UNREACHABLE_CODES.has(code)) return error;
  return Object.assign(new Error(`the configured proxy ${endpoint} could not be reached (${code})`), { code });
}

async function routesFor(upstream: UpstreamProxyRouter, target: string): Promise<readonly EgressRelayRoute[]> {
  const url = new URL(target);
  const scheme = url.protocol === "https:" ? "https" : "http";
  const { routes, reason } = await upstream.router({
    host: canonicalRelayHost(url.hostname) ?? url.hostname,
    port: Number(url.port || (scheme === "https" ? 443 : 80)),
    scheme,
  });
  if (routes.length > 0) return routes;
  throw Object.assign(new Error(`the configured proxy cannot be used: ${reason ?? "no usable route"}`), { code: "AVE_PROXY_UNUSABLE" });
}

class ProviderDispatcher extends Dispatcher {
  // Keyed by route and trust, so an idle socket of an earlier route is never reused.
  private readonly agents = new Map<string, Dispatcher>();

  constructor(
    private readonly upstream: UpstreamProxyRouter,
    private readonly extraCa: () => readonly string[],
  ) {
    super();
  }

  override dispatch(options: Dispatcher.DispatchOptions, handler: Handler): boolean {
    void routesFor(this.upstream, String(options.origin)).then(
      (routes) => this.send(options, handler, routes),
      (error: unknown) => this.fail(handler, error),
    );
    return true;
  }

  private fail(handler: Handler, error: unknown): void {
    handler.onResponseError?.(null as unknown as ResponseController, error instanceof Error ? error : new Error(String(error)));
  }

  // A later route is tried only as the PAC answer lists it, and only while nothing was sent.
  private send(options: Dispatcher.DispatchOptions, handler: Handler, routes: readonly EgressRelayRoute[]): void {
    const [route, ...rest] = routes as readonly [EgressRelayRoute, ...EgressRelayRoute[]];
    let started = false;
    const observed = new Proxy(handler, {
      get: (target, property) => {
        if (property === "onRequestStart") {
          return (...args: Parameters<NonNullable<Handler["onRequestStart"]>>) => {
            started = true;
            target.onRequestStart?.(...args);
          };
        }
        if (property === "onResponseError") {
          return (controller: ResponseController, error: Error) => {
            const failure = route.kind === "direct" ? error : proxyFailure(error, route);
            const unreachable = !started && UNREACHABLE_CODES.has(errorCode(error) ?? "");
            // The next attempt reads the computer's settings again, also after a move to a network that needs a proxy.
            if (failure !== error || unreachable) this.upstream.invalidate();
            if (failure === error) return target.onResponseError?.(controller, error);
            if (!started && rest.length > 0) return this.send(options, handler, rest);
            return target.onResponseError?.(controller, failure);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      this.agentFor(route).dispatch(options, observed);
    } catch (error) {
      this.fail(handler, error);
    }
  }

  private agentFor(route: EgressRelayRoute): Dispatcher {
    // The corporate certificate the person turned on lives here; without it Node's own default applies.
    const injected = https.globalAgent.options.ca as string[] | undefined;
    const extra = this.extraCa();
    const key = JSON.stringify([route, injected?.length ?? 0, extra.length]);
    const existing = this.agents.get(key);
    if (existing) return existing;
    const ca = extra.length > 0 ? [...(injected ?? tls.getCACertificates("default")), ...extra] : injected;
    const trust = ca ? { ca } : {};
    const agent = route.kind === "direct"
      ? new Agent({ allowH2: false, connect: trust })
      : new ProxyAgent({
        uri: proxyOrigin({ scheme: route.kind, host: route.host, port: route.port }),
        ...(route.auth ? { token: basicAuthorization(route.auth) } : {}),
        allowH2: false,
        requestTls: trust,
        proxyTls: trust,
      });
    this.agents.set(key, agent);
    return agent;
  }

  override async close(): Promise<void> {
    await Promise.all([...this.agents.values()].map((agent) => agent.destroy()));
    this.agents.clear();
  }
}

export function createProviderTransport(options: ProviderTransportOptions = {}): ProviderTransport {
  const upstream = createUpstreamProxyRouter({
    // Before the settings are read, the computer's proxy applies.
    settings: () => options.proxySetting?.()?.get("upstreamProxy") ?? DEFAULT_UPSTREAM_PROXY,
    manualCredentials: async () => parseStoredProxyCredentials(await options.proxySetting?.()?.getSecret(UPSTREAM_PROXY_CREDENTIALS_SECRET) ?? null),
    env: () => withoutAllProxy((options.env ?? (() => process.env))()),
    ...(options.resolveProxy ? { resolveProxy: options.resolveProxy } : {}),
  });
  const build = (endpoint: ProviderEndpoint): { dispatcher: ProviderDispatcher; send: HostFetchTransport } => {
    const dispatcher = new ProviderDispatcher(upstream, endpoint === "configured" ? options.configuredEndpointCa ?? (() => []) : () => []);
    const send = ((input, init) => undiciFetch(input as string | URL, {
      // A configured server's own key header would follow a redirect to another host.
      ...(endpoint === "configured" ? { redirect: "error" } : {}),
      ...init,
      dispatcher,
    } as Parameters<typeof undiciFetch>[1]).catch((error: unknown) => {
      // The model SDK repeats every "fetch failed"; a proxy that can never work is thrown bare, so it is tried once.
      const cause = error instanceof Error ? error.cause as { code?: unknown } | undefined : undefined;
      throw cause?.code === "AVE_PROXY_AUTH" || cause?.code === "AVE_PROXY_UNUSABLE" ? cause : error;
    }) as unknown as Promise<Response>) as HostFetchTransport;
    send.sendWithHandoff = (input, init, beforeSend) => sendWithDispatcherHandoff(dispatcher, input, init, beforeSend);
    return { dispatcher, send };
  };
  const vendor = build("vendor");
  const configured = build("configured");
  return {
    providerFetch: (endpoint) => (endpoint === "configured" ? configured : vendor).send,
    resolveProviderRoutes: (url) => routesFor(upstream, url),
    invalidateRoutes: () => upstream.invalidate(),
    close: async () => { await Promise.all([vendor.dispatcher.close(), configured.dispatcher.close()]); },
  };
}
